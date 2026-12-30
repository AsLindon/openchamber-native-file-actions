import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  createServer,
  EXTENSIONS_SETTINGS_KEY,
  MAX_CUSTOM_EXTENSIONS,
  MAX_REQUEST_BYTES,
  SETTINGS_KEY,
} from "../service/main.js";

const TOKEN = "test-service-token";

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "actions-server-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const directory = path.join(tmp, "project");
  await fs.mkdir(directory);
  const allowed = await fs.realpath(directory);
  const auditLogPath = path.join(tmp, "service-data", "audit.jsonl");
  return { tmp, directory, allowed, auditLogPath };
}

async function startServer(t, options = {}) {
  const server = createServer({
    token: TOKEN,
    auditLogPath: null,
    configPath: null,
    readSettings: async () => ({}),
    runner: async () => {},
    platform: "darwin",
    ...options,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

function postAction(base, body, headers = {}) {
  return fetch(`${base}/action`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function postService(base, pathname, body) {
  return fetch(`${base}${pathname}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function getService(base, pathname) {
  return fetch(`${base}${pathname}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
}

async function waitForJob(base, jobId) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await postService(base, "/choose-folder/status", { jobId });
    assert.equal(response.status, 200);
    const job = await response.json();
    if (job.state !== "pending") return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Folder chooser job did not finish.");
}

async function readAudit(auditLogPath) {
  const raw = await fs.readFile(auditLogPath, "utf8");
  return raw.trim().split("\n").map((line) => JSON.parse(line));
}

async function waitForAudit(auditLogPath, count) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const entries = await readAudit(auditLogPath);
      if (entries.length >= count) return entries;
    } catch {
      // The log is created by the queued background write.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Audit log did not receive the expected entries.");
}

test("service health and routes require the bearer token", async (t) => {
  const auditDir = await fs.mkdtemp(path.join(os.tmpdir(), "actions-auth-"));
  t.after(() => fs.rm(auditDir, { recursive: true, force: true }));
  const auditLogPath = path.join(auditDir, "audit.jsonl");
  const base = await startServer(t, { auditLogPath });

  const unauth = await fetch(`${base}/health`);
  assert.equal(unauth.status, 401);
  assert.deepEqual(await unauth.json(), { error: "Unauthorized" });

  const wrong = await fetch(`${base}/health`, { headers: { Authorization: "Bearer wrong" } });
  assert.equal(wrong.status, 401);

  const health = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const denied = await postAction(base, { action: "open-default" }, { Authorization: "" });
  assert.equal(denied.status, 401);

  const wrongMethod = await fetch(`${base}/action`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(wrongMethod.status, 404);

  const wrongRoute = await fetch(`${base}/unknown`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(wrongRoute.status, 404);

  const entries = await waitForAudit(auditLogPath, 3);
  assert.equal(entries.length, 3);
  assert.ok(entries.every((entry) => entry.action === "unauthorized" && entry.result === "unauthorized"));
  assert.ok(!(await fs.readFile(auditLogPath, "utf8")).includes(TOKEN));
});

test("rotates the audit log once it reaches the size limit", async (t) => {
  const { directory, auditLogPath } = await fixture(t);
  await fs.writeFile(path.join(directory, "note.pdf"), "");
  const base = await startServer(t, {
    auditLogPath,
    auditMaxBytes: 300,
    readSettings: async () => ({ [SETTINGS_KEY]: directory }),
  });

  for (let index = 0; index < 4; index += 1) {
    const response = await postAction(base, {
      action: "open-default",
      directory,
      path: "note.pdf",
    });
    assert.equal(response.status, 200);
  }

  const current = await readAudit(auditLogPath);
  const previous = await readAudit(`${auditLogPath}.1`);
  assert.ok(current.length >= 1 && current.length < 4);
  assert.ok(previous.length >= 1 && previous.length < 4);
  assert.ok(current.some((entry) => entry.action === "open-default" && entry.result === "ok"));
  assert.ok(previous.some((entry) => entry.action === "open-default" && entry.result === "ok"));
});

test("opens, imports and reveals files and writes an audit trail", async (t) => {
  const { directory, allowed, auditLogPath } = await fixture(t);
  await fs.writeFile(path.join(directory, "note.pdf"), "");
  await fs.writeFile(path.join(directory, "event.ics"), "");
  await fs.writeFile(path.join(directory, "script.command"), "", { mode: 0o755 });

  const calls = [];
  const base = await startServer(t, {
    runner: async (args) => calls.push(args),
    readSettings: async () => ({ [SETTINGS_KEY]: directory }),
    auditLogPath,
  });

  const open = await postAction(base, {
    action: "open-default",
    directory,
    path: "note.pdf",
  });
  assert.equal(open.status, 200);
  assert.deepEqual(await open.json(), { ok: true, category: "open" });
  assert.deepEqual(calls.at(-1), [path.join(allowed, "note.pdf")]);

  const openCalendar = await postAction(base, {
    action: "open-default",
    directory,
    path: "event.ics",
  });
  assert.equal(openCalendar.status, 400);
  assert.match((await openCalendar.json()).error, /Use Import with Default App/);
  assert.equal(calls.length, 1);

  const imported = await postAction(base, {
    action: "import-default",
    directory,
    path: "event.ics",
  });
  assert.equal(imported.status, 200);
  assert.deepEqual(await imported.json(), { ok: true, category: "import" });
  assert.deepEqual(calls.at(-1), [path.join(allowed, "event.ics")]);

  const revealed = await postAction(base, {
    action: "reveal-finder",
    directory,
    path: "script.command",
  });
  assert.equal(revealed.status, 200);
  assert.deepEqual(calls.at(-1), ["-R", path.join(allowed, "script.command")]);

  const entries = await readAudit(auditLogPath);
  assert.equal(entries.length, 4);
  assert.deepEqual(
    entries.map((entry) => entry.result),
    ["ok", "rejected", "ok", "ok"]
  );
  assert.equal(entries[0].action, "open-default");
  assert.equal(entries[0].category, "open");
  assert.equal(entries[0].resolvedPath, path.join(allowed, "note.pdf"));
  assert.equal(entries[1].error, "Calendar, contact and email files import into their default app. Use Import with Default App.");
  assert.equal(entries[3].category, "reveal");
  assert.ok(entries.every((entry) => entry.remote === "127.0.0.1"));
  assert.ok(!(await fs.readFile(auditLogPath, "utf8")).includes(TOKEN));
});

test("enforces the allowed project folder list on every action", async (t) => {
  const { tmp, directory, auditLogPath } = await fixture(t);
  const other = path.join(tmp, "other");
  await fs.mkdir(other);
  await fs.writeFile(path.join(directory, "note.pdf"), "");

  let settings = { [SETTINGS_KEY]: other };
  let failSettings = false;
  let launchCalls = 0;
  const base = await startServer(t, {
    runner: async () => {
      launchCalls += 1;
    },
    readSettings: async () => {
      if (failSettings) throw new Error("settings unavailable");
      return settings;
    },
    auditLogPath,
  });

  const blocked = await postAction(base, {
    action: "open-default",
    directory,
    path: "note.pdf",
  });
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /not in the extension's allowed project folders/);
  assert.equal(launchCalls, 0);

  settings = { [SETTINGS_KEY]: directory };
  const allowed = await postAction(base, {
    action: "open-default",
    directory,
    path: "note.pdf",
  });
  assert.equal(allowed.status, 200);
  assert.equal(launchCalls, 1);

  const traversal = await postAction(base, {
    action: "open-default",
    directory,
    path: "../outside.txt",
  });
  assert.equal(traversal.status, 400);
  assert.match((await traversal.json()).error, /outside current project/);
  assert.equal(launchCalls, 1);

  settings = {};
  const unset = await postAction(base, {
    action: "open-default",
    directory,
    path: "note.pdf",
  });
  assert.equal(unset.status, 400);
  assert.match((await unset.json()).error, /No allowed project folders are set/);

  failSettings = true;
  const failed = await postAction(base, {
    action: "open-default",
    directory,
    path: "note.pdf",
  });
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /No allowed project folders are set/);
  assert.equal(launchCalls, 1);
});

test("reads allowed project folders from the host settings callback", async (t) => {
  const { directory, allowed } = await fixture(t);
  await fs.writeFile(path.join(directory, "note.pdf"), "");

  let received = null;
  const host = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = {
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ result: { settings: { [SETTINGS_KEY]: directory } } }));
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => host.close(resolve)));
  const { port } = host.address();

  const previous = {
    base: process.env.OPENCHAMBER_HOST_CALLBACK_URL,
    token: process.env.OPENCHAMBER_SERVICE_TOKEN,
  };
  process.env.OPENCHAMBER_HOST_CALLBACK_URL = `http://127.0.0.1:${port}`;
  process.env.OPENCHAMBER_SERVICE_TOKEN = TOKEN;
  t.after(() => {
    if (previous.base === undefined) delete process.env.OPENCHAMBER_HOST_CALLBACK_URL;
    else process.env.OPENCHAMBER_HOST_CALLBACK_URL = previous.base;
    if (previous.token === undefined) delete process.env.OPENCHAMBER_SERVICE_TOKEN;
    else process.env.OPENCHAMBER_SERVICE_TOKEN = previous.token;
  });

  const calls = [];
  const base = await startServer(t, {
    runner: async (args) => calls.push(args),
    readSettings: undefined,
    auditLogPath: null,
  });

  const response = await postAction(base, {
    action: "open-default",
    directory,
    path: "note.pdf",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, category: "open" });
  assert.deepEqual(calls, [[path.join(allowed, "note.pdf")]]);
  assert.deepEqual(received, {
    method: "POST",
    url: "/service/call",
    authorization: `Bearer ${TOKEN}`,
    body: { method: "settings.read", input: {} },
  });
});

test("manages allowed project folders through the panel endpoints", async (t) => {
  const { tmp, directory, allowed, auditLogPath } = await fixture(t);
  const configPath = path.join(tmp, "service-data", "allowed-projects.json");
  await fs.writeFile(path.join(directory, "note.pdf"), "");
  const calls = [];
  let settings = {};
  const options = {
    configPath,
    auditLogPath,
    readSettings: async () => settings,
    runner: async (args) => calls.push(args),
  };
  const base = await startServer(t, options);

  const initial = await getService(base, "/allowed");
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), {
    managed: [],
    legacy: [],
    extensions: { managed: [], legacy: [] },
  });

  const denied = await postAction(base, { action: "open-default", directory, path: "note.pdf" });
  assert.equal(denied.status, 400);
  assert.match((await denied.json()).error, /No allowed project folders/);
  assert.equal(calls.length, 0);

  const relative = await postService(base, "/allowed/add", { directory: "relative/path" });
  assert.equal(relative.status, 400);
  assert.match((await relative.json()).error, /absolute folder path/);

  const missing = await postService(base, "/allowed/add", {
    directory: path.join(tmp, "missing"),
  });
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /does not exist/);

  const added = await postService(base, "/allowed/add", {
    directory,
    projectId: "project-1",
    name: "Demo project",
  });
  assert.equal(added.status, 200);
  assert.deepEqual(await added.json(), {
    ok: true,
    managed: [{ directory: allowed, projectId: "project-1", name: "Demo project" }],
    legacy: [],
    extensions: { managed: [], legacy: [] },
  });
  const configStat = await fs.stat(configPath);
  assert.equal(configStat.mode & 0o777, 0o600);
  const expectedConfig = {
    version: 1,
    folders: [{ directory: allowed, projectId: "project-1", name: "Demo project" }],
    extensions: [],
  };
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), expectedConfig);
  assert.deepEqual(JSON.parse(await fs.readFile(`${configPath}.bak`, "utf8")), expectedConfig);

  const reopened = await startServer(t, { ...options, auditLogPath: null });
  const persisted = await getService(reopened, "/allowed");
  assert.deepEqual(await persisted.json(), {
    managed: [{ directory: allowed, projectId: "project-1", name: "Demo project" }],
    legacy: [],
    extensions: { managed: [], legacy: [] },
  });

  settings = { [SETTINGS_KEY]: directory };
  const withLegacy = await getService(base, "/allowed");
  assert.deepEqual(await withLegacy.json(), {
    managed: [{ directory: allowed, projectId: "project-1", name: "Demo project" }],
    legacy: [allowed],
    extensions: { managed: [], legacy: [] },
  });

  const opened = await postAction(base, { action: "open-default", directory, path: "note.pdf" });
  assert.equal(opened.status, 200);
  assert.equal(calls.length, 1);

  settings = {};
  const removed = await postService(base, "/allowed/remove", {
    directory: allowed,
    projectId: "project-1",
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), {
    ok: true,
    managed: [],
    legacy: [],
    extensions: { managed: [], legacy: [] },
  });

  const deniedAgain = await postAction(base, { action: "open-default", directory, path: "note.pdf" });
  assert.equal(deniedAgain.status, 400);
  assert.equal(calls.length, 1);

  const entries = await readAudit(auditLogPath);
  assert.ok(entries.some((entry) => entry.action === "allow-folder" && entry.result === "ok"));
  assert.ok(entries.some((entry) => entry.action === "remove-folder" && entry.result === "ok"));
});

test("resolves project directories for panel matching", async (t) => {
  const { tmp, directory, allowed } = await fixture(t);
  const link = path.join(tmp, "link");
  await fs.symlink(directory, link);
  const base = await startServer(t);

  const resolved = await postService(base, "/allowed/resolve", {
    directories: [directory, link, path.join(tmp, "missing"), "relative/path", 42],
  });
  assert.equal(resolved.status, 200);
  assert.deepEqual(await resolved.json(), {
    directories: [allowed, allowed, null, null, null],
  });

  const invalid = await postService(base, "/allowed/resolve", { directories: "nope" });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /up to 500 project directories/);

  const tooMany = await postService(base, "/allowed/resolve", {
    directories: Array.from({ length: 501 }, () => "/"),
  });
  assert.equal(tooMany.status, 400);

  const badJson = await fetch(`${base}/allowed/resolve`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: "{",
  });
  assert.equal(badJson.status, 400);
  assert.deepEqual(await badJson.json(), { ok: false, error: "Invalid JSON request." });
});

test("manages custom file extensions and applies them to open-default", async (t) => {
  const { tmp, directory, allowed, auditLogPath } = await fixture(t);
  const configPath = path.join(tmp, "service-data", "allowed-projects.json");
  await fs.writeFile(path.join(directory, "design.fig"), "");
  await fs.writeFile(path.join(directory, "diagram.svg"), "");
  await fs.writeFile(path.join(directory, "tool.svg"), "", { mode: 0o755 });
  await fs.writeFile(path.join(directory, "installer.pkg"), "");
  await fs.writeFile(path.join(directory, "archive.jar"), "");
  await fs.writeFile(path.join(directory, "event.ics"), "");
  const calls = [];
  const base = await startServer(t, {
    configPath,
    auditLogPath,
    runner: async (args) => calls.push(args),
    readSettings: async () => ({ [SETTINGS_KEY]: directory }),
  });

  const before = await postAction(base, { action: "open-default", directory, path: "design.fig" });
  assert.equal(before.status, 400);
  assert.match((await before.json()).error, /not opened by default/);
  assert.equal(calls.length, 0);

  const added = await postService(base, "/extensions/add", { extensions: ".FIG, svg" });
  assert.equal(added.status, 200);
  assert.deepEqual(await added.json(), {
    ok: true,
    managed: [],
    legacy: [allowed],
    extensions: { managed: ["fig", "svg"], legacy: [] },
  });
  const stored = { version: 1, folders: [], extensions: ["fig", "svg"] };
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), stored);
  assert.deepEqual(JSON.parse(await fs.readFile(`${configPath}.bak`, "utf8")), stored);

  const duplicate = await postService(base, "/extensions/add", { extension: "fig" });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), stored);

  const folder = await postService(base, "/allowed/add", { directory });
  assert.equal(folder.status, 200);
  const storedWithFolder = {
    version: 1,
    folders: [{ directory: allowed, name: path.basename(allowed) }],
    extensions: ["fig", "svg"],
  };
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), storedWithFolder);

  for (const name of ["design.fig", "diagram.svg"]) {
    const opened = await postAction(base, { action: "open-default", directory, path: name });
    assert.equal(opened.status, 200);
    assert.deepEqual(await opened.json(), { ok: true, category: "open" });
    assert.deepEqual(calls.at(-1), [path.join(allowed, name)]);
  }

  const executable = await postAction(base, { action: "open-default", directory, path: "tool.svg" });
  assert.equal(executable.status, 400);
  assert.match((await executable.json()).error, /non-executable/);

  for (const [extensions, pattern] of [
    ["../evil", /Invalid file extension/],
    ["tar.gz", /Invalid file extension/],
    [".pdf", /already opened by default/],
    ["ics", /Import with Default App/],
    ["pkg", /App bundles and installers/],
    ["mpkg", /App bundles and installers/],
    ["jar", /run code or change system settings/],
    ["terminal", /run code or change system settings/],
    ["html", /run code or change system settings/],
    ["js", /run code or change system settings/],
    ["scpt", /run code or change system settings/],
    ["applescript", /run code or change system settings/],
    ["sh", /run code or change system settings/],
    ["iso", /run code or change system settings/],
  ]) {
    const bad = await postService(base, "/extensions/add", { extensions });
    assert.equal(bad.status, 400, `expected rejection for ${extensions}`);
    const body = await bad.json();
    assert.equal(body.ok, false);
    assert.match(body.error, pattern);
  }
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), storedWithFolder);

  const removed = await postService(base, "/extensions/remove", { extension: ".FIG" });
  assert.equal(removed.status, 200);
  const afterRemove = await removed.json();
  assert.deepEqual(afterRemove.extensions, { managed: ["svg"], legacy: [] });
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), {
    version: 1,
    folders: [{ directory: allowed, name: path.basename(allowed) }],
    extensions: ["svg"],
  });
  const closed = await postAction(base, { action: "open-default", directory, path: "design.fig" });
  assert.equal(closed.status, 400);

  // Hand-edited config entries for reserved, launch-capable or import formats are ignored.
  await fs.writeFile(
    configPath,
    `${JSON.stringify(
      { version: 1, folders: [], extensions: ["fig", "pkg", "ics", "jar", "html", "mpkg"] },
      null,
      2
    )}\n`
  );
  const sanitized = await getService(base, "/allowed");
  assert.deepEqual((await sanitized.json()).extensions, { managed: ["fig"], legacy: [] });
  const pkg = await postAction(base, { action: "open-default", directory, path: "installer.pkg" });
  assert.equal(pkg.status, 400);
  assert.match((await pkg.json()).error, /not opened by default/);
  const jar = await postAction(base, { action: "open-default", directory, path: "archive.jar" });
  assert.equal(jar.status, 400);
  assert.match((await jar.json()).error, /not opened by default/);
  const calendar = await postAction(base, { action: "open-default", directory, path: "event.ics" });
  assert.equal(calendar.status, 400);
  assert.match((await calendar.json()).error, /Use Import with Default App/);

  const entries = await readAudit(auditLogPath);
  assert.ok(entries.some((entry) => entry.action === "allow-extension" && entry.result === "ok"));
  assert.ok(entries.some((entry) => entry.action === "remove-extension" && entry.result === "ok"));
});

test("limits custom file extensions and skips audit entries for duplicates", async (t) => {
  const { tmp, directory, auditLogPath } = await fixture(t);
  const configPath = path.join(tmp, "service-data", "allowed-projects.json");
  const base = await startServer(t, {
    configPath,
    auditLogPath,
    readSettings: async () => ({ [SETTINGS_KEY]: directory }),
  });

  const names = Array.from({ length: MAX_CUSTOM_EXTENSIONS }, (_, index) => `x${index}`);
  const added = await postService(base, "/extensions/add", { extensions: names.join(", ") });
  assert.equal(added.status, 200);
  assert.equal((await added.json()).extensions.managed.length, MAX_CUSTOM_EXTENSIONS);

  const overflow = await postService(base, "/extensions/add", { extensions: "overflow" });
  assert.equal(overflow.status, 400);
  assert.match((await overflow.json()).error, /Up to 100 custom file extensions/);
  assert.equal(
    JSON.parse(await fs.readFile(configPath, "utf8")).extensions.length,
    MAX_CUSTOM_EXTENSIONS
  );

  const duplicate = await postService(base, "/extensions/add", { extensions: " X0 " });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).extensions.managed.length, MAX_CUSTOM_EXTENSIONS);

  let allowEntries = (await readAudit(auditLogPath)).filter(
    (entry) => entry.action === "allow-extension"
  );
  assert.equal(allowEntries.length, 1);
  assert.deepEqual(allowEntries[0].extensions, names);

  const removed = await postService(base, "/extensions/remove", { extension: "x0" });
  assert.equal(removed.status, 200);
  const freed = await postService(base, "/extensions/add", { extensions: "overflow" });
  assert.equal(freed.status, 200);
  allowEntries = (await readAudit(auditLogPath)).filter(
    (entry) => entry.action === "allow-extension"
  );
  assert.equal(allowEntries.length, 2);
  assert.deepEqual(allowEntries[1].extensions, ["overflow"]);
});

test("keeps custom extensions when folders change and deduplicates Settings overlap", async (t) => {
  const { tmp, directory, allowed } = await fixture(t);
  const configPath = path.join(tmp, "service-data", "allowed-projects.json");
  await fs.writeFile(path.join(directory, "design.fig"), "");
  const calls = [];
  const settings = {
    [SETTINGS_KEY]: directory,
    [EXTENSIONS_SETTINGS_KEY]: "fig, drawio",
  };
  const base = await startServer(t, {
    configPath,
    auditLogPath: null,
    runner: async (args) => calls.push(args),
    readSettings: async () => settings,
  });

  const addedExtension = await postService(base, "/extensions/add", { extensions: "fig" });
  assert.equal(addedExtension.status, 200);
  assert.deepEqual((await addedExtension.json()).extensions, {
    managed: ["fig"],
    legacy: ["fig", "drawio"],
  });

  const addedFolder = await postService(base, "/allowed/add", { directory });
  assert.equal(addedFolder.status, 200);

  const removedFolder = await postService(base, "/allowed/remove", { directory });
  assert.equal(removedFolder.status, 200);
  const afterFolderRemoval = await removedFolder.json();
  assert.deepEqual(afterFolderRemoval.managed, []);
  assert.deepEqual(afterFolderRemoval.extensions, {
    managed: ["fig"],
    legacy: ["fig", "drawio"],
  });
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), {
    version: 1,
    folders: [],
    extensions: ["fig"],
  });

  // The extension and folder still work through Settings after the managed folder is removed.
  const opened = await postAction(base, { action: "open-default", directory, path: "design.fig" });
  assert.equal(opened.status, 200);
  assert.deepEqual(calls, [[path.join(allowed, "design.fig")]]);

  // Removing the managed copy leaves Settings in effect.
  const removedExtension = await postService(base, "/extensions/remove", { extension: "fig" });
  assert.equal(removedExtension.status, 200);
  assert.deepEqual((await removedExtension.json()).extensions, {
    managed: [],
    legacy: ["fig", "drawio"],
  });
  const stillOpened = await postAction(base, { action: "open-default", directory, path: "design.fig" });
  assert.equal(stillOpened.status, 200);
});

test("merges custom file extensions from Settings and ignores reserved values", async (t) => {
  const { directory, allowed, auditLogPath } = await fixture(t);
  await fs.writeFile(path.join(directory, "design.fig"), "");
  await fs.writeFile(path.join(directory, "diagram.svg"), "");
  await fs.writeFile(path.join(directory, "report.pdf"), "");
  await fs.writeFile(path.join(directory, "archive.jar"), "");
  let settings = {
    [SETTINGS_KEY]: directory,
    [EXTENSIONS_SETTINGS_KEY]: "fig, .SVG bad/token report.pdf ics app jar",
  };
  const calls = [];
  const base = await startServer(t, {
    auditLogPath,
    runner: async (args) => calls.push(args),
    readSettings: async () => settings,
  });

  const allowedResponse = await getService(base, "/allowed");
  assert.deepEqual(await allowedResponse.json(), {
    managed: [],
    legacy: [allowed],
    extensions: { managed: [], legacy: ["fig", "svg"] },
  });

  for (const name of ["design.fig", "diagram.svg", "report.pdf"]) {
    const opened = await postAction(base, { action: "open-default", directory, path: name });
    assert.equal(opened.status, 200);
  }
  assert.equal(calls.length, 3);

  const jar = await postAction(base, { action: "open-default", directory, path: "archive.jar" });
  assert.equal(jar.status, 400);
  assert.match((await jar.json()).error, /not opened by default/);

  settings = { [SETTINGS_KEY]: directory, [EXTENSIONS_SETTINGS_KEY]: "" };
  const closed = await postAction(base, { action: "open-default", directory, path: "design.fig" });
  assert.equal(closed.status, 400);
  assert.match((await closed.json()).error, /not opened by default/);
});

test("recovers a corrupt allowed-project file from its backup or quarantines it", async (t) => {
  const { tmp, directory, allowed } = await fixture(t);
  const dataDir = path.join(tmp, "service-data");
  const configPath = path.join(dataDir, "allowed-projects.json");
  const backupPath = `${configPath}.bak`;
  await fs.mkdir(dataDir, { recursive: true });
  const validConfig = {
    version: 1,
    folders: [{ directory: allowed, projectId: "project-1", name: "Demo project" }],
    extensions: ["fig"],
  };
  await fs.writeFile(backupPath, `${JSON.stringify(validConfig, null, 2)}\n`);
  await fs.writeFile(configPath, "{ broken json");

  const base = await startServer(t, { configPath, auditLogPath: null });
  const recovered = await getService(base, "/allowed");
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), {
    managed: [{ directory: allowed, projectId: "project-1", name: "Demo project" }],
    legacy: [],
    extensions: { managed: ["fig"], legacy: [] },
  });
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), validConfig);

  await fs.writeFile(configPath, "not json");
  await fs.writeFile(backupPath, "also not json");
  const empty = await getService(base, "/allowed");
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), {
    managed: [],
    legacy: [],
    extensions: { managed: [], legacy: [] },
  });
  const files = await fs.readdir(dataDir);
  assert.ok(files.some((name) => name.startsWith("allowed-projects.json.corrupt-")));

  const added = await postService(base, "/allowed/add", { directory });
  assert.equal(added.status, 200);
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), {
    version: 1,
    folders: [{ directory: allowed, name: path.basename(allowed) }],
    extensions: [],
  });
});

test("chooses folders asynchronously and persists the selection", async (t) => {
  const { tmp, allowed, auditLogPath } = await fixture(t);
  const configPath = path.join(tmp, "service-data", "allowed-projects.json");
  let resolveChoice = null;
  let chooserCalls = 0;
  const chooseFolder = () => {
    chooserCalls += 1;
    return new Promise((resolve) => {
      resolveChoice = resolve;
    });
  };
  const base = await startServer(t, {
    configPath,
    auditLogPath,
    chooseFolder,
    readSettings: async () => ({}),
  });

  const started = await postService(base, "/choose-folder/start", {});
  assert.equal(started.status, 200);
  const { jobId } = await started.json();
  assert.equal(typeof jobId, "string");

  const duplicate = await postService(base, "/choose-folder/start", {});
  assert.deepEqual(await duplicate.json(), { jobId });
  assert.equal(chooserCalls, 1);

  const pending = await postService(base, "/choose-folder/status", { jobId });
  assert.deepEqual(await pending.json(), { state: "pending" });

  resolveChoice(allowed);
  assert.deepEqual(await waitForJob(base, jobId), { state: "done", folder: allowed });

  const snapshot = await getService(base, "/allowed");
  assert.deepEqual(await snapshot.json(), {
    managed: [{ directory: allowed, name: path.basename(allowed) }],
    legacy: [],
    extensions: { managed: [], legacy: [] },
  });
  const entries = await readAudit(auditLogPath);
  assert.ok(
    entries.some(
      (entry) => entry.action === "allow-folder" && entry.category === "folder" && entry.directory === allowed
    )
  );

  const secondStart = await postService(base, "/choose-folder/start", {});
  assert.equal(secondStart.status, 200);
  const { jobId: secondJobId } = await secondStart.json();
  assert.notEqual(secondJobId, jobId);
  for (let attempt = 0; attempt < 50 && chooserCalls < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(chooserCalls, 2);
  resolveChoice(null);
  assert.deepEqual(await waitForJob(base, secondJobId), { state: "done", cancelled: true });
});

test("reports folder chooser errors and refuses non-macOS", async (t) => {
  const base = await startServer(t, {
    chooseFolder: async () => {
      throw new Error("Could not open the folder chooser on the host Mac.");
    },
    readSettings: async () => ({}),
  });
  const started = await postService(base, "/choose-folder/start", {});
  const { jobId } = await started.json();
  assert.deepEqual(await waitForJob(base, jobId), {
    state: "error",
    error: "Could not open the folder chooser on the host Mac.",
  });

  const linux = await startServer(t, {
    platform: "linux",
    chooseFolder: async () => "/tmp/never-used",
  });
  const refused = await postService(linux, "/choose-folder/start", {});
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { ok: false, error: "macOS only." });
});

test("validates requests, refuses other platforms and reports launch failures", async (t) => {
  const { directory, auditLogPath } = await fixture(t);
  await fs.writeFile(path.join(directory, "note.pdf"), "");

  let launchMode = "ok";
  let calls = 0;
  const runner = async () => {
    calls += 1;
    if (launchMode === "timeout") {
      const error = new Error("spawn timed out");
      error.killed = true;
      throw error;
    }
    if (launchMode === "fail") throw new Error("launch failed");
  };
  const options = {
    runner,
    readSettings: async () => ({ [SETTINGS_KEY]: directory }),
    auditLogPath,
  };
  const base = await startServer(t, options);

  const invalidJson = await postAction(base, "{");
  assert.equal(invalidJson.status, 400);
  assert.deepEqual(await invalidJson.json(), { error: "Invalid JSON request." });

  const nullBody = await postAction(base, "null");
  assert.equal(nullBody.status, 400);
  assert.deepEqual(await nullBody.json(), { ok: false, error: "Invalid request." });

  const oversized = await postAction(base, {
    action: "open-default",
    directory,
    path: "x".repeat(MAX_REQUEST_BYTES + 1),
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "Request too large." });

  const invalidPath = await postAction(base, {
    action: "open-default",
    directory,
    path: "bad\0name",
  });
  assert.equal(invalidPath.status, 400);
  assert.match((await invalidPath.json()).error, /Invalid path/);

  launchMode = "timeout";
  const timeout = await postAction(base, {
    action: "open-default",
    directory,
    path: "note.pdf",
  });
  assert.equal(timeout.status, 400);
  assert.match((await timeout.json()).error, /longer than 15 seconds/);

  launchMode = "fail";
  const failure = await postAction(base, {
    action: "open-default",
    directory,
    path: "note.pdf",
  });
  assert.equal(failure.status, 400);
  assert.match((await failure.json()).error, /Could not open the file/);
  assert.equal(calls, 2);

  const entries = await readAudit(auditLogPath);
  assert.deepEqual(
    entries.slice(-2).map((entry) => entry.result),
    ["failed", "failed"]
  );

  const linux = await startServer(t, {
    ...options,
    auditLogPath: null,
    platform: "linux",
  });
  const unsupported = await postAction(linux, {
    action: "open-default",
    directory,
    path: "note.pdf",
  });
  assert.equal(unsupported.status, 400);
  assert.deepEqual(await unsupported.json(), { error: "macOS only." });
  assert.equal(calls, 2);
});
