import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const browserCandidates = [
  process.env.CHROME_PATH,
  process.env.BROWSER_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

async function findBrowser() {
  for (const candidate of browserCandidates) {
    try {
      await fs.access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next browser.
    }
  }
  return null;
}

const browserPath = await findBrowser();
const skipReason = browserPath
  ? false
  : process.env.CI
    ? false
    : "No Chromium-based browser found; set CHROME_PATH to run the browser smoke test.";

const harnessScript = String.raw`
(() => {
  const sdk = (message) => window.postMessage({ channel: "openchamber.sdk", v: 1, ...message }, "*");
  const state = {
    managed: [],
    legacy: [],
    extensions: { managed: [], legacy: [] },
    requests: [],
  };
  window.__naf = {
    get requests() {
      return state.requests;
    },
    get extensionFeedback() {
      const el = document.getElementById("extension-feedback");
      return { hidden: el.hidden, text: el.textContent, className: el.className };
    },
    get extensionRows() {
      return [...document.querySelectorAll("#extensions .ext-name")].map((node) => node.textContent);
    },
  };
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const message = event.data;
    if (!message || message.channel !== "openchamber.sdk" || message.v !== 1) return;
    if (message.type === "hello") {
      sdk({ type: "ready", payload: { theme: { mode: "light", tokens: {} } } });
      return;
    }
    if (message.type === "workspace-read") {
      sdk({
        type: "result",
        id: message.id,
        ok: true,
        payload: {
          kind: "projects",
          state: "ready",
          projects: [{ id: "p1", name: "Browser Demo", directory: "/tmp/browser-demo" }],
        },
      });
      return;
    }
    if (message.type !== "service-request") return;
    const { method = "GET", path, body } = message.payload || {};
    const input = body ? JSON.parse(body) : null;
    state.requests.push({ method, path, input });
    const respond = (status, data) =>
      sdk({ type: "result", id: message.id, ok: true, payload: { status, body: JSON.stringify(data) } });
    if (path === "/allowed") {
      respond(200, state);
      return;
    }
    if (path === "/allowed/resolve") {
      respond(200, { directories: (input.directories || []).map(() => null) });
      return;
    }
    if (path === "/extensions/add") {
      const parts = String(input.extensions)
        .split(/[\s,]+/)
        .map((value) => value.replace(/^\./, "").toLowerCase())
        .filter(Boolean);
      if (parts.includes("doc")) {
        respond(400, { ok: false, error: ".doc is already opened by default." });
        return;
      }
      for (const extension of parts) {
        if (!state.extensions.managed.includes(extension)) state.extensions.managed.push(extension);
      }
      respond(200, {
        ok: true,
        managed: state.managed,
        legacy: state.legacy,
        extensions: state.extensions,
      });
      return;
    }
    if (path === "/extensions/remove") {
      const extension = String(input.extension || "").replace(/^\./, "").toLowerCase();
      state.extensions.managed = state.extensions.managed.filter((item) => item !== extension);
      respond(200, {
        ok: true,
        managed: state.managed,
        legacy: state.legacy,
        extensions: state.extensions,
      });
      return;
    }
    respond(404, { ok: false, error: "Not found" });
  });
})();
`;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, message, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  throw new Error(message);
}

async function startHarness() {
  const panelHtml = await fs.readFile(path.join(root, "panel/index.html"), "utf8");
  const panelScript = await fs.readFile(path.join(root, "panel/main.js"), "utf8");
  const marker = '<script src="./main.js"></script>';
  assert.ok(panelHtml.includes(marker), "panel/index.html no longer loads ./main.js");
  const html = panelHtml.replace(
    marker,
    `<script>${harnessScript}</script>\n  <script src="/panel/main.js"></script>`
  );

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (pathname === "/" || pathname === "/panel/index.html") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "sandbox allow-scripts",
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }
    if (pathname === "/panel/main.js") {
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(panelScript);
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return { server, url: `http://127.0.0.1:${port}/` };
}

async function launchBrowser() {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "naf-browser-"));
  const browser = spawn(
    browserPath,
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-background-networking",
      "--disable-component-update",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--window-size=1000,1400",
      "about:blank",
    ],
    { stdio: "ignore" }
  );
  const exited = new Promise((resolve) => browser.once("exit", resolve));
  const cleanup = async () => {
    browser.kill("SIGKILL");
    await Promise.race([exited, delay(2_000)]);
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    const portFile = path.join(userDataDir, "DevToolsActivePort");
    const port = await waitFor(
      async () => {
        if (browser.exitCode !== null) {
          throw new Error("Browser exited before DevTools became available.");
        }
        try {
          const raw = await fs.readFile(portFile, "utf8");
          const firstLine = raw.trim().split("\n")[0];
          return firstLine ? Number(firstLine) : null;
        } catch {
          return null;
        }
      },
      "Browser did not expose a DevTools port.",
      15_000
    );
    const targets = await waitFor(
      async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/json/list`);
          const list = await response.json();
          return list.find((target) => target.type === "page" && target.webSocketDebuggerUrl) || null;
        } catch {
          return null;
        }
      },
      "Browser did not expose a page target.",
      10_000
    );
    const socket = new WebSocket(targets.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("Could not connect to DevTools.")), {
        once: true,
      });
    });
    let nextId = 0;
    const pending = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (!message.id || !pending.has(message.id)) return;
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message || "DevTools command failed."));
      else waiter.resolve(message.result);
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    const close = () => socket.close();
    return { send, close, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test(
  "panel adds extensions through click and Enter in a sandboxed browser",
  { skip: skipReason, timeout: 40_000 },
  async (t) => {
    assert.ok(browserPath, "No Chromium-based browser found; set CHROME_PATH.");
    const { server, url } = await startHarness();
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const browser = await launchBrowser();
    t.after(() => browser.cleanup());

    const evaluate = async (expression) => {
      const result = await browser.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error(
          result.exceptionDetails.exception?.description ||
            result.exceptionDetails.text ||
            "Evaluation failed."
        );
      }
      return result.result?.value;
    };
    const click = async (selector) => {
      const box = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      assert.ok(box, `Missing element ${selector}`);
      await browser.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: box.x,
        y: box.y,
      });
      await browser.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: box.x,
        y: box.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      await browser.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: box.x,
        y: box.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
    };
    const typeInto = async (selector, text) => {
      await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.focus();
        el.select();
      })()`);
      await browser.send("Input.insertText", { text });
    };
    const pressEnter = async () => {
      await browser.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: "\r",
        unmodifiedText: "\r",
      });
      await browser.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    };
    const addRequests = () =>
      evaluate(
        `window.__naf.requests.filter((request) => request.path === "/extensions/add").map((request) => request.input)`
      );

    await browser.send("Page.enable");
    await browser.send("Runtime.enable");
    await browser.send("Page.navigate", { url });
    const ready = await evaluate(`(async () => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (
          window.__naf &&
          document.querySelector("#add-extension") &&
          !document.querySelector("#add-extension").disabled &&
          window.__naf.requests.some((request) => request.path === "/allowed/resolve")
        ) {
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return false;
    })()`);
    assert.equal(ready, true, "Panel did not initialize in the sandboxed browser.");

    // Clicking Add must not depend on native form submission, which the CSP blocks.
    await typeInto("#extension-input", "xdf");
    await click("#add-extension");
    await waitFor(
      async () =>
        evaluate(
          `window.__naf.extensionRows.includes(".xdf") && !window.__naf.extensionFeedback.hidden && document.querySelector("#extension-input").value === ""`
        ),
      "Clicking Add did not add .xdf in the sandboxed panel."
    );
    assert.deepEqual(await addRequests(), [{ extensions: "xdf" }]);
    let feedback = await evaluate("window.__naf.extensionFeedback");
    assert.equal(feedback.hidden, false);
    assert.equal(feedback.className, "status extension-feedback success");
    assert.match(feedback.text, /\.xdf added to custom file extensions/);

    // Pressing Enter in the field sends the same request without a native submit.
    await typeInto("#extension-input", "sketch");
    await pressEnter();
    await waitFor(
      async () =>
        evaluate(
          `window.__naf.extensionRows.includes(".sketch") && !window.__naf.extensionFeedback.hidden && document.querySelector("#extension-input").value === ""`
        ),
      "Pressing Enter did not add .sketch in the sandboxed panel."
    );
    assert.deepEqual(await addRequests(), [{ extensions: "xdf" }, { extensions: "sketch" }]);
    feedback = await evaluate("window.__naf.extensionFeedback");
    assert.match(feedback.text, /\.sketch added to custom file extensions/);

    // Rejections stay visible next to the form and leave the typed value in place.
    await typeInto("#extension-input", "doc");
    await pressEnter();
    await waitFor(
      async () => {
        const current = await evaluate("window.__naf.extensionFeedback");
        return current.className === "status extension-feedback error" && /already opened/.test(current.text);
      },
      "Rejected extension did not show error feedback in the sandboxed panel."
    );
    feedback = await evaluate("window.__naf.extensionFeedback");
    assert.equal(feedback.hidden, false);
    assert.match(feedback.text, /\.doc is already opened by default/);
    assert.equal(await evaluate(`document.querySelector("#extension-input").value`), "doc");
    assert.deepEqual(await addRequests(), [
      { extensions: "xdf" },
      { extensions: "sketch" },
      { extensions: "doc" },
    ]);
    assert.deepEqual(
      await evaluate("window.__naf.extensionRows"),
      [".xdf", ".sketch"]
    );
  }
);
