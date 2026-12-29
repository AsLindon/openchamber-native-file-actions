import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../background/main.js", import.meta.url));
const script = await fs.readFile(scriptPath, "utf8");

function loadBackground() {
  const posted = [];
  const listeners = {};
  const timers = new Map();
  let nextTimer = 1;

  const parent = {
    postMessage(message) {
      posted.push(JSON.parse(JSON.stringify(message)));
    },
  };
  const window = {
    addEventListener(type, handler) {
      listeners[type] = handler;
    },
  };

  vm.runInNewContext(script, {
    window,
    parent,
    setTimeout(fn, delay) {
      const id = nextTimer++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });

  return {
    posted,
    timers,
    send(message) {
      listeners.message({ source: parent, data: message });
    },
    envelope(message) {
      return { channel: "openchamber.sdk", v: 1, ...message };
    },
  };
}

function fileAction(id, action = "open-default", path = "note.pdf") {
  return {
    type: "action",
    id,
    payload: { kind: "file", action, directory: "/project", path },
  };
}

test("sends a service request and completes the matching action", () => {
  const { posted, timers, send, envelope } = loadBackground();
  assert.deepEqual(posted[0], { channel: "openchamber.sdk", v: 1, type: "hello" });

  send(envelope(fileAction("a1")));
  const request = posted.find((message) => message.type === "service-request");
  assert.ok(request);
  assert.equal(request.id, "native-file-request-1");
  assert.equal(request.payload.method, "POST");
  assert.equal(request.payload.path, "/action");
  assert.deepEqual(JSON.parse(request.payload.body), {
    action: "open-default",
    directory: "/project",
    path: "note.pdf",
  });
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 18_000);

  send(
    envelope({
      type: "result",
      id: request.id,
      ok: true,
      payload: { status: 200, body: JSON.stringify({ ok: true, category: "open" }) },
    })
  );
  const result = posted.find((message) => message.type === "action-result");
  assert.deepEqual(result, {
    channel: "openchamber.sdk",
    v: 1,
    type: "action-result",
    id: "a1",
    payload: { ok: true },
  });
  assert.equal(timers.size, 0);
});

test("answers a second action immediately instead of dropping it", () => {
  const { posted, send, envelope } = loadBackground();
  send(envelope(fileAction("a1")));
  send(envelope(fileAction("a2", "reveal-finder", "other.pdf")));

  const busy = posted.find((message) => message.type === "action-result" && message.id === "a2");
  assert.ok(busy);
  assert.equal(busy.payload.ok, false);
  assert.match(busy.payload.error, /still running/);
  assert.equal(posted.filter((message) => message.type === "service-request").length, 1);

  send(
    envelope({
      type: "result",
      id: "native-file-request-1",
      ok: true,
      payload: { status: 200, body: JSON.stringify({ ok: true }) },
    })
  );
  assert.equal(posted.find((message) => message.type === "action-result" && message.id === "a1").payload.ok, true);

  send(envelope(fileAction("a3")));
  const requests = posted.filter((message) => message.type === "service-request");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].id, "native-file-request-2");
});

test("reports malformed items and service failures", () => {
  const { posted, send, envelope } = loadBackground();

  send(
    envelope({
      type: "action",
      id: "bad",
      payload: { kind: "message", action: "open-default", directory: "/project", path: "note.pdf" },
    })
  );
  let result = posted.find((message) => message.type === "action-result" && message.id === "bad");
  assert.equal(result.payload.ok, false);
  assert.match(result.payload.error, /No valid project file/);
  assert.equal(posted.filter((message) => message.type === "service-request").length, 0);

  send(envelope(fileAction("a1")));
  send(envelope({ type: "result", id: "native-file-request-1", ok: false, error: "Service stopped." }));
  result = posted.find((message) => message.type === "action-result" && message.id === "a1");
  assert.match(result.payload.error, /Service stopped/);

  send(envelope(fileAction("a2")));
  send(
    envelope({
      type: "result",
      id: "native-file-request-2",
      ok: true,
      payload: { status: 200, body: JSON.stringify({ ok: false, error: "Not allowed." }) },
    })
  );
  result = posted.find((message) => message.type === "action-result" && message.id === "a2");
  assert.match(result.payload.error, /Not allowed/);

  send(envelope(fileAction("a3")));
  send(
    envelope({
      type: "result",
      id: "native-file-request-3",
      ok: true,
      payload: { status: 200, body: "not json" },
    })
  );
  result = posted.find((message) => message.type === "action-result" && message.id === "a3");
  assert.match(result.payload.error, /Invalid service response/);

  send(envelope(fileAction("a4")));
  send(
    envelope({
      type: "result",
      id: "native-file-request-4",
      ok: true,
      payload: { status: 500, body: "{}" },
    })
  );
  result = posted.find((message) => message.type === "action-result" && message.id === "a4");
  assert.match(result.payload.error, /HTTP 500/);
});

test("times out a stuck request and accepts later actions", () => {
  const { posted, timers, send, envelope } = loadBackground();
  send(envelope(fileAction("a1")));
  const [timerId] = timers.keys();
  timers.get(timerId).fn();

  const result = posted.find((message) => message.type === "action-result" && message.id === "a1");
  assert.equal(result.payload.ok, false);
  assert.match(result.payload.error, /taking longer than expected/);
  assert.equal(timers.size, 0);

  send(envelope(fileAction("a2")));
  assert.equal(posted.filter((message) => message.type === "service-request").length, 2);
});
