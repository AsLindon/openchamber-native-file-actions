import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

const launch = promisify(execFile);

export const OPEN_TIMEOUT_MS = 15_000;
export const MAX_REQUEST_BYTES = 16_000;
export const MAX_AUDIT_LOG_BYTES = 1_000_000;
export const SETTINGS_KEY = "allowed-projects";
export const EXTENSIONS_SETTINGS_KEY = "custom-extensions";
export const MAX_CUSTOM_EXTENSIONS = 100;
export const ACTIONS = new Set(["open-default", "import-default", "reveal-finder"]);
const CUSTOM_EXTENSION_PATTERN = /^[a-z0-9][a-z0-9+_-]{0,23}$/;

const SERVICE_HOST_PATH = "/service/call";
const SETTINGS_TIMEOUT_MS = 5_000;
const CHOOSE_FOLDER_TIMEOUT_MS = 5 * 60_000;
const JOB_TTL_MS = 10 * 60_000;
const MAX_PENDING_AUDIT_WRITES = 256;

// These files can add entries to Calendar, Contacts or Mail rather than simply previewing them.
const IMPORT_EXTENSIONS = new Set(["ics", "ifb", "vcf", "vcard", "eml", "msg"]);

// Document packages are directories on macOS, but LaunchServices opens them as documents.
const BUNDLE_EXTENSIONS = new Set(["numbers", "pages", "key"]);

// Packages that can run code or load plugins are never opened, even when their folder is allowed.
const BLOCKED_BUNDLE_EXTENSIONS = new Set([
  "app",
  "appex",
  "bundle",
  "framework",
  "kext",
  "mpkg",
  "osax",
  "pkg",
  "plugin",
  "prefpane",
  "qlgenerator",
  "saver",
  "scptd",
  "service",
  "workflow",
  "xpc",
]);

// These formats can run code, mount volumes, install software or load active
// content when opened, so custom file extensions cannot enable them. SVG and
// XML remain explicit opt-ins; Reveal in Finder still works for everything.
const BLOCKED_CUSTOM_EXTENSIONS = new Set([
  "action",
  "applescript",
  "bash",
  "cjs",
  "command",
  "csh",
  "dmg",
  "fish",
  "htm",
  "html",
  "img",
  "inetloc",
  "iso",
  "jar",
  "jnlp",
  "js",
  "ksh",
  "mht",
  "mhtml",
  "mjs",
  "mobileconfig",
  "scpt",
  "sh",
  "shtml",
  "sparsebundle",
  "sparseimage",
  "swf",
  "tcsh",
  "terminal",
  "tool",
  "url",
  "webloc",
  "xht",
  "xhtml",
  "zsh",
]);

// Active formats such as SVG and XML are deliberately left out; Reveal in Finder still works.
const OPENABLE_EXTENSIONS = new Set(
  (
    "pdf doc docx xls xlsx ppt pptx odt ods odp rtf txt md csv tsv json yaml yml " +
    "jpg jpeg png webp gif heic tiff bmp mp3 m4a wav flac mp4 mov mkv epub " +
    "numbers pages key typ tex mdx log rst org conf ini toml srt vtt xlsb pps ppsx " +
    "wps et dps jpg2 jp2 j2k tif heif avif ico icns dng raf cr2 cr3 nef arw orf rw2 " +
    "psd psb aac aiff aif alac caf ogg opus m4b m4v avi webm mpg mpeg mobi azw azw3 cbz cbr"
  ).split(" ")
);

function isEligibleCustomExtension(extension) {
  return (
    !OPENABLE_EXTENSIONS.has(extension) &&
    !IMPORT_EXTENSIONS.has(extension) &&
    !BLOCKED_BUNDLE_EXTENSIONS.has(extension) &&
    !BLOCKED_CUSTOM_EXTENSIONS.has(extension)
  );
}

export function normalizeExtension(value) {
  if (typeof value !== "string") return null;
  let extension = value.trim().toLowerCase();
  if (extension.startsWith(".")) extension = extension.slice(1);
  return CUSTOM_EXTENSION_PATTERN.test(extension) ? extension : null;
}

export function parseExtensionList(value) {
  if (typeof value !== "string") return [];
  return value
    .split(/[\s,]+/)
    .map(normalizeExtension)
    .filter(Boolean);
}

export function normalizeCustomExtensions(values) {
  const result = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const extension = normalizeExtension(value);
    if (!extension || seen.has(extension) || !isEligibleCustomExtension(extension)) continue;
    seen.add(extension);
    result.push(extension);
  }
  return result;
}

function validateCustomExtension(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) throw new Error("Enter a file extension, for example: fig.");
  const extension = normalizeExtension(trimmed);
  if (!extension) {
    throw new Error(
      `Invalid file extension: ${trimmed.slice(0, 40)}. Use letters, digits, +, _ or - (for example: fig).`
    );
  }
  if (IMPORT_EXTENSIONS.has(extension)) {
    throw new Error("Calendar, contact and email files use Import with Default App.");
  }
  if (BLOCKED_BUNDLE_EXTENSIONS.has(extension)) {
    throw new Error("App bundles and installers cannot be added as custom file extensions.");
  }
  if (BLOCKED_CUSTOM_EXTENSIONS.has(extension)) {
    throw new Error(
      "This file type can run code or change system settings and cannot be added as a custom file extension."
    );
  }
  if (OPENABLE_EXTENSIONS.has(extension)) {
    throw new Error(`.${extension} is already opened by default.`);
  }
  return extension;
}

function extensionTokensFromBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Invalid extension request.");
  }
  const raw = body.extension !== undefined ? body.extension : body.extensions;
  const values = Array.isArray(raw) ? raw : [raw];
  const tokens = [];
  for (const value of values) {
    if (typeof value !== "string") {
      throw new Error("Enter a file extension, for example: fig.");
    }
    for (const part of value.split(/[\s,]+/)) {
      if (part) tokens.push(part);
    }
  }
  if (tokens.length === 0) throw new Error("Enter a file extension, for example: fig.");
  if (tokens.length > MAX_CUSTOM_EXTENSIONS) {
    throw new Error(`Add at most ${MAX_CUSTOM_EXTENSIONS} file extensions at once.`);
  }
  return tokens;
}

function within(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

async function isAppBundle(target, extension) {
  if (BLOCKED_BUNDLE_EXTENSIONS.has(extension)) return true;
  try {
    return (await fs.stat(path.join(target, "Contents", "Info.plist"))).isFile();
  } catch {
    return false;
  }
}

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

export function parseProjectList(value) {
  if (typeof value !== "string") return [];
  return value
    .split(/[\r\n:]+/)
    .map((entry) => expandHome(entry.trim()))
    .filter((entry) => entry !== "" && path.isAbsolute(entry));
}

export async function resolveAllowedProjects(value) {
  const roots = new Set();
  for (const entry of parseProjectList(value)) {
    try {
      const resolved = await fs.realpath(entry);
      if ((await fs.stat(resolved)).isDirectory()) roots.add(resolved);
    } catch {
      // Missing or unreadable folders grant nothing.
    }
  }
  return [...roots];
}

export async function plan(body, { allowedProjects = [], customExtensions = [] } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Invalid request.");
  }
  if (!ACTIONS.has(body.action)) {
    throw new Error("Unsupported action.");
  }
  for (const key of ["directory", "path"]) {
    if (
      typeof body[key] !== "string" ||
      !body[key] ||
      body[key].includes("\0") ||
      body[key].length > 4096
    ) {
      throw new Error("Invalid path.");
    }
  }
  if (!path.isAbsolute(body.directory)) {
    throw new Error("Select a local project first.");
  }
  if (!Array.isArray(allowedProjects) || allowedProjects.length === 0) {
    throw new Error(
      "No allowed project folders are set. Open the Native File Actions panel from the sidebar or add folders in Settings → Extensions → Native File Actions."
    );
  }

  const root = await fs.realpath(body.directory);
  if (!(await fs.stat(root)).isDirectory()) {
    throw new Error("Invalid project folder.");
  }
  const allowedRoots = allowedProjects
    .filter((entry) => typeof entry === "string" && path.isAbsolute(entry))
    .map((entry) => path.resolve(entry));
  if (allowedRoots.length === 0) {
    throw new Error(
      "No allowed project folders are set. Open the Native File Actions panel from the sidebar or add folders in Settings → Extensions → Native File Actions."
    );
  }
  if (!allowedRoots.some((allowed) => within(allowed, root))) {
    throw new Error(
      "This project folder is not in the extension's allowed project folders. Allow it in the Native File Actions panel."
    );
  }

  const candidate = path.resolve(body.directory, body.path);
  if (!within(path.resolve(body.directory), candidate)) {
    throw new Error("Path outside current project.");
  }
  let target;
  try {
    target = await fs.realpath(candidate);
  } catch {
    throw new Error("File no longer exists.");
  }
  if (!within(root, target)) {
    throw new Error("Link points outside current project.");
  }

  const stat = await fs.stat(target);
  if (body.action === "reveal-finder") {
    return { args: ["-R", target], target, category: "reveal" };
  }

  const ext = path.extname(target).slice(1).toLowerCase();
  const customOpenable = new Set(normalizeCustomExtensions(customExtensions));

  if (stat.isDirectory()) {
    if (body.action === "import-default") {
      throw new Error("Only calendar, contact and email files can be imported.");
    }
    if (BUNDLE_EXTENSIONS.has(ext)) {
      return { args: [target], target, category: "bundle" };
    }
    if (await isAppBundle(target, ext)) {
      throw new Error("Opening app bundles is blocked. Use Reveal in Finder.");
    }
    // Ordinary folders with dots in their names, such as "archive.2024", stay safe to open in Finder.
    return { args: ["-a", "Finder", target], target, category: "folder" };
  }

  if (!stat.isFile()) {
    throw new Error("Only regular files can be opened.");
  }
  if (stat.mode & 0o111) {
    throw new Error("Only non-executable files can be opened. Use Reveal in Finder for this file.");
  }

  if (body.action === "import-default") {
    if (!IMPORT_EXTENSIONS.has(ext)) {
      throw new Error(
        "Only calendar, contact and email files can be imported. Use Open in Default App instead."
      );
    }
    return { args: [target], target, category: "import" };
  }

  if (IMPORT_EXTENSIONS.has(ext)) {
    throw new Error(
      "Calendar, contact and email files import into their default app. Use Import with Default App."
    );
  }
  if (!OPENABLE_EXTENSIONS.has(ext) && !customOpenable.has(ext)) {
    throw new Error("This file type is not opened by default. Use Reveal in Finder.");
  }
  return { args: [target], target, category: "open" };
}

function json(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function authorized(header, token) {
  if (typeof header !== "string" || typeof token !== "string" || token.length === 0) return false;
  const actual = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readHostSettings() {
  const base = process.env.OPENCHAMBER_HOST_CALLBACK_URL;
  const token = process.env.OPENCHAMBER_SERVICE_TOKEN;
  if (!base || !token) return {};

  try {
    const response = await fetch(`${base.replace(/\/+$/, "")}${SERVICE_HOST_PATH}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ method: "settings.read", input: {} }),
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.result || typeof body.result.settings !== "object") return {};
    return body.result.settings;
  } catch {
    return {};
  }
}

function defaultDataDir() {
  return (
    process.env.OPENCHAMBER_SERVICE_DATA_DIR ||
    path.join(os.homedir(), ".openchamber-native-file-actions")
  );
}

function defaultAuditLogPath() {
  return path.join(defaultDataDir(), "audit.jsonl");
}

function defaultConfigPath() {
  return path.join(defaultDataDir(), "allowed-projects.json");
}

function launchErrorMessage(error) {
  if (error && (error.killed || error.signal === "SIGTERM" || error.code === "ETIMEDOUT")) {
    return "Opening took longer than 15 seconds. The app may still open; check before retrying.";
  }
  return "Could not open the file with its default app. Use Reveal in Finder to locate it.";
}

function optionalMetadata(value, key, max) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > max) throw new Error(`Invalid project ${key}.`);
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizeStoredEntry(value) {
  if (typeof value === "string") {
    return path.isAbsolute(value) ? { directory: value } : null;
  }
  if (!value || typeof value !== "object" || typeof value.directory !== "string") return null;
  if (!path.isAbsolute(value.directory) || value.directory.length > 4096) return null;
  const entry = { directory: value.directory };
  if (typeof value.projectId === "string" && value.projectId.trim()) {
    entry.projectId = value.projectId.trim().slice(0, 1024);
  }
  if (typeof value.name === "string" && value.name.trim()) {
    entry.name = value.name.trim().slice(0, 200);
  }
  return entry;
}

function parseStoredConfig(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || !Array.isArray(parsed.folders)) return null;
  return {
    folders: parsed.folders.map(normalizeStoredEntry).filter(Boolean),
    extensions: normalizeCustomExtensions(parsed.extensions),
  };
}

async function canonicalFolder(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Invalid folder path.");
  const expanded = expandHome(value.trim());
  if (!path.isAbsolute(expanded) || expanded.includes("\0") || expanded.length > 4096) {
    throw new Error("Choose an absolute folder path.");
  }
  let resolved;
  try {
    resolved = await fs.realpath(expanded);
  } catch {
    throw new Error("That folder does not exist.");
  }
  if (!(await fs.stat(resolved)).isDirectory()) throw new Error("That path is not a folder.");
  return resolved;
}

function launchFolderChooser() {
  const script =
    'POSIX path of (choose folder with prompt "Choose a project folder to allow in Native File Actions")';
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      ["-e", script],
      { timeout: CHOOSE_FOLDER_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const details = `${error.message || ""}\n${stderr || ""}`;
          if (!error.killed && /User canceled|-128/.test(details)) {
            resolve(null);
            return;
          }
          reject(
            new Error(
              error.killed
                ? "The folder chooser timed out."
                : "Could not open the folder chooser on the host Mac."
            )
          );
          return;
        }
        const folder = String(stdout).trim();
        resolve(folder || null);
      }
    );
  });
}

export function createServer({
  token,
  runner = async (args) => {
    await launch("/usr/bin/open", args, { timeout: OPEN_TIMEOUT_MS });
  },
  readSettings = readHostSettings,
  chooseFolder = launchFolderChooser,
  auditLogPath = defaultAuditLogPath(),
  auditMaxBytes = MAX_AUDIT_LOG_BYTES,
  configPath = defaultConfigPath(),
  platform = process.platform,
} = {}) {
  let auditQueue = Promise.resolve();
  let pendingAuditWrites = 0;
  let configQueue = Promise.resolve();
  const folderJobs = new Map();
  let activeFolderJob = null;
  const configBackupPath = configPath ? `${configPath}.bak` : null;
  const auditLimit =
    Number.isFinite(auditMaxBytes) && auditMaxBytes > 0 ? auditMaxBytes : MAX_AUDIT_LOG_BYTES;

  const writeAuditEntry = async (entry) => {
    await fs.mkdir(path.dirname(auditLogPath), { recursive: true, mode: 0o700 });
    try {
      const current = await fs.stat(auditLogPath);
      if (current.size >= auditLimit) {
        const rotated = `${auditLogPath}.1`;
        await fs.rm(rotated, { force: true });
        await fs.rename(auditLogPath, rotated);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await fs.appendFile(auditLogPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  };

  const audit = (entry, { optional = false } = {}) => {
    if (!auditLogPath) return auditQueue;
    // Keep a flood of unauthenticated requests from growing an unbounded queue in memory.
    if (optional && pendingAuditWrites >= MAX_PENDING_AUDIT_WRITES) return auditQueue;
    pendingAuditWrites += 1;
    auditQueue = auditQueue
      .then(() => writeAuditEntry(entry))
      .catch(() => {})
      .finally(() => {
        pendingAuditWrites -= 1;
      });
    return auditQueue;
  };

  const writeConfigFile = async (target, payload) => {
    const dir = path.dirname(target);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmp, payload, { mode: 0o600 });
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  };

  const emptyConfig = () => ({ folders: [], extensions: [] });

  const writeConfig = async ({ folders, extensions }) => {
    if (!configPath) throw new Error("Allowed project storage is unavailable.");
    const payload = `${JSON.stringify({ version: 1, folders, extensions }, null, 2)}\n`;
    await writeConfigFile(configPath, payload);
    await writeConfigFile(configBackupPath, payload).catch(() => {});
  };

  const readConfig = async () => {
    if (!configPath) return emptyConfig();
    let raw;
    try {
      raw = await fs.readFile(configPath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return emptyConfig();
      throw new Error("Could not read the allowed-projects settings file.");
    }
    const parsed = parseStoredConfig(raw);
    if (parsed) return parsed;

    let backupRaw = null;
    try {
      backupRaw = await fs.readFile(configBackupPath, "utf8");
    } catch {
      // A missing backup leaves only the corrupt main file to quarantine.
    }
    const backup = backupRaw === null ? null : parseStoredConfig(backupRaw);
    if (backup) {
      await writeConfig(backup).catch(() => {});
      return backup;
    }
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      await fs.rename(configPath, `${configPath}.corrupt-${stamp}`);
    } catch {
      // If the file cannot be moved, a later save replaces it through the atomic rename.
    }
    return emptyConfig();
  };

  const mutateConfig = (mutator) => {
    const run = configQueue.then(async () => {
      const current = await readConfig();
      const next = await mutator(current);
      await writeConfig(next);
      return next;
    });
    configQueue = run.catch(() => {});
    return run;
  };

  const addFolder = async (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Invalid folder request.");
    }
    const directory = await canonicalFolder(input.directory);
    const projectId = optionalMetadata(input.projectId, "project ID", 1024);
    const suppliedName = optionalMetadata(input.name, "name", 200);
    return mutateConfig((config) => {
      const next = [...config.folders];
      const index = next.findIndex(
        (entry) =>
          entry.directory === directory || (projectId && entry.projectId === projectId)
      );
      if (index >= 0) {
        const merged = { ...next[index], directory };
        if (projectId) merged.projectId = projectId;
        if (suppliedName && (!next[index].name || projectId || !next[index].projectId)) {
          merged.name = suppliedName;
        }
        next[index] = merged;
      } else {
        const entry = { directory };
        if (projectId) entry.projectId = projectId;
        entry.name = suppliedName || path.basename(directory);
        next.push(entry);
      }
      return { ...config, folders: next };
    });
  };

  const removeFolder = async (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Invalid folder request.");
    }
    const projectId = optionalMetadata(input.projectId, "project ID", 1024);
    const rawDirectory =
      typeof input.directory === "string" && input.directory.trim()
        ? expandHome(input.directory.trim())
        : undefined;
    if (!projectId && !rawDirectory) throw new Error("Choose a folder to remove.");
    let directory;
    if (rawDirectory) {
      if (!path.isAbsolute(rawDirectory) || rawDirectory.includes("\0") || rawDirectory.length > 4096) {
        throw new Error("Choose an absolute folder path.");
      }
      directory = await fs.realpath(rawDirectory).catch(() => path.resolve(rawDirectory));
    }
    return mutateConfig((config) => ({
      ...config,
      folders: config.folders.filter(
        (entry) =>
          !(
            (directory && (entry.directory === directory || path.resolve(entry.directory) === directory)) ||
            (projectId && entry.projectId === projectId)
          )
      ),
    }));
  };

  const addExtensions = async (input) => {
    const tokens = extensionTokensFromBody(input);
    const validated = [];
    for (const token of tokens) {
      const extension = validateCustomExtension(token);
      if (!validated.includes(extension)) validated.push(extension);
    }
    let added = [];
    await mutateConfig((config) => {
      added = validated.filter((extension) => !config.extensions.includes(extension));
      const extensions = [...config.extensions, ...added];
      if (extensions.length > MAX_CUSTOM_EXTENSIONS) {
        throw new Error(`Up to ${MAX_CUSTOM_EXTENSIONS} custom file extensions can be allowed.`);
      }
      return { ...config, extensions };
    });
    return { added };
  };

  const removeExtension = async (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Invalid extension request.");
    }
    const extension = normalizeExtension(input.extension);
    if (!extension) throw new Error("Invalid file extension.");
    await mutateConfig((config) => ({
      ...config,
      extensions: config.extensions.filter((item) => item !== extension),
    }));
    return extension;
  };

  const settingsCustomExtensions = (settings) =>
    normalizeCustomExtensions(parseExtensionList(settings?.[EXTENSIONS_SETTINGS_KEY]));

  const effectiveAllowedRoots = async (settings) => {
    const [config, fromSettings] = await Promise.all([
      readConfig(),
      resolveAllowedProjects(settings?.[SETTINGS_KEY]),
    ]);
    const roots = new Set(fromSettings);
    for (const entry of config.folders) {
      try {
        const resolved = await fs.realpath(entry.directory);
        if ((await fs.stat(resolved)).isDirectory()) roots.add(resolved);
      } catch {
        // A folder that is no longer available grants nothing.
      }
    }
    return [...roots];
  };

  const effectiveCustomExtensions = async (settings) => {
    const config = await readConfig();
    return normalizeCustomExtensions([...config.extensions, ...settingsCustomExtensions(settings)]);
  };

  const allowedSnapshot = async (settings) => {
    const config = await readConfig();
    const managed = config.folders.map((entry) => ({ ...entry }));
    const seenLegacy = new Set();
    const legacy = [];
    for (const entry of parseProjectList(settings?.[SETTINGS_KEY])) {
      let directory = path.resolve(entry);
      try {
        directory = await fs.realpath(directory);
      } catch {
        // Keep a missing manual folder visible so it can be corrected in Settings.
      }
      if (seenLegacy.has(directory)) continue;
      seenLegacy.add(directory);
      legacy.push(directory);
    }
    return {
      managed,
      legacy,
      extensions: {
        managed: [...config.extensions],
        legacy: [...new Set(settingsCustomExtensions(settings))],
      },
    };
  };

  const readJsonBody = async (req) => {
    const chunks = [];
    let bytes = 0;
    let tooLarge = false;
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_REQUEST_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          continue;
        }
        chunks.push(chunk);
      }
    } catch {
      return { status: 400, error: "Could not read the request." };
    }
    if (tooLarge) return { status: 413, error: "Request too large." };
    try {
      const raw = Buffer.concat(chunks).toString("utf8");
      return { body: JSON.parse(raw) };
    } catch {
      return { status: 400, error: "Invalid JSON request." };
    }
  };

  const pruneJobs = () => {
    const cutoff = Date.now() - JOB_TTL_MS;
    for (const [id, job] of folderJobs) {
      if (job.finishedAt && job.finishedAt < cutoff) folderJobs.delete(id);
    }
  };

  const startFolderJob = (remote) => {
    pruneJobs();
    if (activeFolderJob && folderJobs.get(activeFolderJob)?.state === "pending") {
      return { jobId: activeFolderJob };
    }
    const jobId = randomUUID();
    const job = { state: "pending", startedAt: Date.now() };
    folderJobs.set(jobId, job);
    activeFolderJob = jobId;

    Promise.resolve()
      .then(() => chooseFolder())
      .then(async (selected) => {
        if (!selected) {
          Object.assign(job, { state: "done", cancelled: true, finishedAt: Date.now() });
          return;
        }
        try {
          const directory = await canonicalFolder(selected);
          await addFolder({ directory });
          Object.assign(job, { state: "done", folder: directory, finishedAt: Date.now() });
          await audit({
            at: new Date().toISOString(),
            action: "allow-folder",
            result: "ok",
            category: "folder",
            directory,
            remote,
          });
        } catch (error) {
          Object.assign(job, {
            state: "error",
            error: error?.message || "Could not save the chosen folder.",
            finishedAt: Date.now(),
          });
        }
      })
      .catch((error) => {
        Object.assign(job, {
          state: "error",
          error: error?.message || "Could not open the folder chooser on the host Mac.",
          finishedAt: Date.now(),
        });
      })
      .finally(() => {
        if (activeFolderJob === jobId) activeFolderJob = null;
      });
    return { jobId };
  };

  return http.createServer(async (req, res) => {
    const remote = req.socket.remoteAddress || "";
    const at = () => new Date().toISOString();
    const pathname = new URL(req.url || "/", "http://localhost").pathname;

    if (!authorized(req.headers.authorization, token)) {
      // Answer immediately; logging must not slow down rejected requests.
      void audit({ at: at(), action: "unauthorized", result: "unauthorized", remote }, { optional: true });
      return json(res, 401, { error: "Unauthorized" });
    }
    if (req.method === "GET" && pathname === "/health") {
      return json(res, 200, { ok: true });
    }

    if (req.method === "GET" && pathname === "/allowed") {
      try {
        const settings = await Promise.resolve(readSettings()).catch(() => ({}));
        return json(res, 200, await allowedSnapshot(settings));
      } catch (error) {
        return json(res, 400, { ok: false, error: error?.message || "Could not read allowed folders." });
      }
    }

    if (req.method === "POST" && pathname === "/allowed/add") {
      const parsed = await readJsonBody(req);
      if (parsed.error) return json(res, parsed.status, { ok: false, error: parsed.error });
      try {
        await addFolder(parsed.body);
        const settings = await Promise.resolve(readSettings()).catch(() => ({}));
        const snapshot = await allowedSnapshot(settings);
        await audit({
          at: at(),
          action: "allow-folder",
          result: "ok",
          directory: typeof parsed.body?.directory === "string" ? parsed.body.directory : null,
          remote,
        });
        return json(res, 200, { ok: true, ...snapshot });
      } catch (error) {
        return json(res, 400, { ok: false, error: error?.message || "Could not add the folder." });
      }
    }

    if (req.method === "POST" && pathname === "/allowed/remove") {
      const parsed = await readJsonBody(req);
      if (parsed.error) return json(res, parsed.status, { ok: false, error: parsed.error });
      try {
        await removeFolder(parsed.body);
        const settings = await Promise.resolve(readSettings()).catch(() => ({}));
        const snapshot = await allowedSnapshot(settings);
        await audit({
          at: at(),
          action: "remove-folder",
          result: "ok",
          directory: typeof parsed.body?.directory === "string" ? parsed.body.directory : null,
          remote,
        });
        return json(res, 200, { ok: true, ...snapshot });
      } catch (error) {
        return json(res, 400, { ok: false, error: error?.message || "Could not remove the folder." });
      }
    }

    if (req.method === "POST" && pathname === "/extensions/add") {
      const parsed = await readJsonBody(req);
      if (parsed.error) return json(res, parsed.status, { ok: false, error: parsed.error });
      try {
        const { added } = await addExtensions(parsed.body);
        const settings = await Promise.resolve(readSettings()).catch(() => ({}));
        const snapshot = await allowedSnapshot(settings);
        if (added.length > 0) {
          await audit({
            at: at(),
            action: "allow-extension",
            result: "ok",
            extensions: added,
            remote,
          });
        }
        return json(res, 200, { ok: true, ...snapshot });
      } catch (error) {
        return json(res, 400, {
          ok: false,
          error: error?.message || "Could not add the file extension.",
        });
      }
    }

    if (req.method === "POST" && pathname === "/extensions/remove") {
      const parsed = await readJsonBody(req);
      if (parsed.error) return json(res, parsed.status, { ok: false, error: parsed.error });
      try {
        const extension = await removeExtension(parsed.body);
        const settings = await Promise.resolve(readSettings()).catch(() => ({}));
        const snapshot = await allowedSnapshot(settings);
        await audit({
          at: at(),
          action: "remove-extension",
          result: "ok",
          extension,
          remote,
        });
        return json(res, 200, { ok: true, ...snapshot });
      } catch (error) {
        return json(res, 400, {
          ok: false,
          error: error?.message || "Could not remove the file extension.",
        });
      }
    }

    if (req.method === "POST" && pathname === "/allowed/resolve") {
      const parsed = await readJsonBody(req);
      if (parsed.error) return json(res, parsed.status, { ok: false, error: parsed.error });
      const directories = parsed.body?.directories;
      if (!Array.isArray(directories) || directories.length > 500) {
        return json(res, 400, {
          ok: false,
          error: "Provide an array of up to 500 project directories.",
        });
      }
      const resolved = await Promise.all(
        directories.map(async (value) => {
          if (
            typeof value !== "string" ||
            !path.isAbsolute(value) ||
            value.includes("\0") ||
            value.length > 4096
          ) {
            return null;
          }
          try {
            const real = await fs.realpath(value);
            return (await fs.stat(real)).isDirectory() ? real : null;
          } catch {
            return null;
          }
        })
      );
      return json(res, 200, { directories: resolved });
    }

    if (req.method === "POST" && pathname === "/choose-folder/start") {
      if (platform !== "darwin") return json(res, 400, { ok: false, error: "macOS only." });
      const parsed = await readJsonBody(req);
      if (parsed.error) return json(res, parsed.status, { ok: false, error: parsed.error });
      return json(res, 200, startFolderJob(remote));
    }

    if (req.method === "POST" && pathname === "/choose-folder/status") {
      const parsed = await readJsonBody(req);
      if (parsed.error) return json(res, parsed.status, { ok: false, error: parsed.error });
      const jobId = typeof parsed.body?.jobId === "string" ? parsed.body.jobId : "";
      const job = folderJobs.get(jobId);
      if (!job) return json(res, 404, { ok: false, error: "Unknown folder chooser job." });
      const answer = { state: job.state };
      if (job.cancelled) answer.cancelled = true;
      if (job.folder) answer.folder = job.folder;
      if (job.error) answer.error = job.error;
      return json(res, 200, answer);
    }

    if (req.method !== "POST" || pathname !== "/action") {
      return json(res, 404, { error: "Not found" });
    }
    if (platform !== "darwin") {
      return json(res, 400, { error: "macOS only." });
    }

    const parsed = await readJsonBody(req);
    if (parsed.error) return json(res, parsed.status, { error: parsed.error });
    const body = parsed.body;

    const logBase = {
      at: at(),
      action: typeof body?.action === "string" ? body.action : null,
      directory: typeof body?.directory === "string" ? body.directory : null,
      path: typeof body?.path === "string" ? body.path : null,
      remote,
    };

    let planned;
    try {
      const settings = await Promise.resolve(readSettings()).catch(() => ({}));
      const [allowedProjects, customExtensions] = await Promise.all([
        effectiveAllowedRoots(settings),
        effectiveCustomExtensions(settings),
      ]);
      planned = await plan(body, { allowedProjects, customExtensions });
    } catch (error) {
      const message = error?.message || "Invalid request.";
      await audit({ ...logBase, result: "rejected", error: message });
      return json(res, 400, { ok: false, error: message });
    }

    try {
      await runner(planned.args);
    } catch (error) {
      await audit({
        ...logBase,
        result: "failed",
        category: planned.category,
        resolvedPath: planned.target,
        error: error?.message || "launch failed",
      });
      return json(res, 400, { ok: false, error: launchErrorMessage(error) });
    }

    await audit({
      ...logBase,
      result: "ok",
      category: planned.category,
      resolvedPath: planned.target,
    });
    return json(res, 200, { ok: true, category: planned.category });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
  const token = process.env.OPENCHAMBER_SERVICE_TOKEN;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) process.exit(1);
  const server = createServer({ token });
  server.listen(port, "127.0.0.1");
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
}
