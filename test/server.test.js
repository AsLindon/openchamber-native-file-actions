import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer, MAX_REQUEST_BYTES, SETTINGS_KEY } from "../service/main.js";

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

async function readAudit(auditLogPath) {
  const raw = await fs.readFile(auditLogPath, "utf8");
  return raw.trim().split("\n").map((line) => JSON.parse(line));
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

  const entries = await readAudit(auditLogPath);
  assert.equal(entries.length, 3);
  assert.ok(entries.every((entry) => entry.action === "unauthorized" && entry.result === "unauthorized"));
  assert.ok(!(await fs.readFile(auditLogPath, "utf8")).includes(TOKEN));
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
