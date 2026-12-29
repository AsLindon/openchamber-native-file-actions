import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

const launch = promisify(execFile);

export const OPEN_TIMEOUT_MS = 15_000;
export const MAX_REQUEST_BYTES = 16_000;
export const SETTINGS_KEY = "allowed-projects";

const SERVICE_HOST_PATH = "/service/call";
const SETTINGS_TIMEOUT_MS = 5_000;
const ACTIONS = new Set(["open-default", "import-default", "reveal-finder"]);

// These files can add entries to Calendar, Contacts or Mail rather than simply previewing them.
const IMPORT_EXTENSIONS = new Set(["ics", "ifb", "vcf", "vcard", "eml", "msg"]);

// Document packages are directories on macOS, but LaunchServices opens them as documents.
const BUNDLE_EXTENSIONS = new Set(["numbers", "pages", "key"]);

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

function within(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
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

export async function plan(body, { allowedProjects = [] } = {}) {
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
      "No allowed project folders are set. Add them in Settings → Extensions → Native File Actions, separated by colons (:)."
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
      "No allowed project folders are set. Add them in Settings → Extensions → Native File Actions, separated by colons (:)."
    );
  }
  if (!allowedRoots.some((allowed) => within(allowed, root))) {
    throw new Error(
      "This project folder is not in the extension's allowed project folders. Update them in Settings → Extensions → Native File Actions."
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

  if (stat.isDirectory()) {
    if (body.action === "import-default") {
      throw new Error("Only calendar, contact and email files can be imported.");
    }
    if (BUNDLE_EXTENSIONS.has(ext)) {
      return { args: [target], target, category: "bundle" };
    }
    if (path.extname(target)) {
      throw new Error("Opening app bundles or packaged folders is blocked. Use Reveal in Finder.");
    }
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
  if (!OPENABLE_EXTENSIONS.has(ext)) {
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

function defaultAuditLogPath() {
  const dataDir =
    process.env.OPENCHAMBER_SERVICE_DATA_DIR ||
    path.join(os.homedir(), ".openchamber-native-file-actions");
  return path.join(dataDir, "audit.jsonl");
}

function launchErrorMessage(error) {
  if (error && (error.killed || error.signal === "SIGTERM" || error.code === "ETIMEDOUT")) {
    return "Opening took longer than 15 seconds. The app may still open; check before retrying.";
  }
  return "Could not open the file with its default app. Use Reveal in Finder to locate it.";
}

export function createServer({
  token,
  runner = async (args) => {
    await launch("/usr/bin/open", args, { timeout: OPEN_TIMEOUT_MS });
  },
  readSettings = readHostSettings,
  auditLogPath = defaultAuditLogPath(),
  platform = process.platform,
} = {}) {
  let auditQueue = Promise.resolve();

  const audit = (entry) => {
    if (!auditLogPath) return auditQueue;
    auditQueue = auditQueue
      .then(async () => {
        await fs.mkdir(path.dirname(auditLogPath), { recursive: true, mode: 0o700 });
        await fs.appendFile(auditLogPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      })
      .catch(() => {});
    return auditQueue;
  };

  return http.createServer(async (req, res) => {
    const remote = req.socket.remoteAddress || "";
    const at = () => new Date().toISOString();

    if (!authorized(req.headers.authorization, token)) {
      await audit({ at: at(), action: "unauthorized", result: "unauthorized", remote });
      return json(res, 401, { error: "Unauthorized" });
    }
    if (req.method === "GET" && req.url === "/health") {
      return json(res, 200, { ok: true });
    }
    if (req.method !== "POST" || req.url !== "/action") {
      return json(res, 404, { error: "Not found" });
    }
    if (platform !== "darwin") {
      return json(res, 400, { error: "macOS only." });
    }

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
      return json(res, 400, { error: "Could not read the request." });
    }
    if (tooLarge) {
      return json(res, 413, { error: "Request too large." });
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return json(res, 400, { error: "Invalid JSON request." });
    }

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
      const allowedProjects = await resolveAllowedProjects(settings?.[SETTINGS_KEY]);
      planned = await plan(body, { allowedProjects });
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
