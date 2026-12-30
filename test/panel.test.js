import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../panel/main.js", import.meta.url));
const script = await fs.readFile(scriptPath, "utf8");

class FakeElement {
  constructor(tagName, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.children = [];
    this.listeners = {};
    this.className = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.type = "";
    this.title = "";
    this.attributes = {};
    const vars = new Map();
    this.style = {
      colorScheme: "",
      setProperty(name, value) {
        vars.set(name, value);
      },
      getPropertyValue(name) {
        return vars.get(name) || "";
      },
    };
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes) {
    this.children = [...nodes];
  }

  addEventListener(type, handler) {
    (this.listeners[type] ||= []).push(handler);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  click() {
    for (const handler of this.listeners.click || []) handler({});
  }
}

function allElements(root) {
  const found = [];
  const visit = (node) => {
    if (!(node instanceof FakeElement)) return;
    found.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return found;
}

function loadPanel() {
  const ids = [
    "refresh",
    "status",
    "projects",
    "projects-count",
    "allowed",
    "choose-folder",
    "extension-form",
    "extension-input",
    "extension-feedback",
    "add-extension",
    "extensions",
    "extensions-count",
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, new FakeElement("div", id)]));
  const documentElement = new FakeElement("html");
  const posted = [];
  const listeners = {};
  let nextTimer = 1;
  const timers = new Map();

  const host = {
    postMessage(message) {
      posted.push(JSON.parse(JSON.stringify(message)));
    },
  };
  const window = {
    parent: host,
    addEventListener(type, handler) {
      (listeners[type] ||= []).push(handler);
    },
    setTimeout(fn, delay) {
      const id = nextTimer++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  const document = {
    documentElement,
    getElementById(id) {
      return elements[id] || null;
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
  };

  vm.runInNewContext(script, { window, document, console });

  return {
    elements,
    posted,
    timers,
    documentElement,
    sendHost(message) {
      for (const listener of listeners.message || []) {
        listener({ source: host, data: message });
      }
    },
  };
}

const envelope = (message) => ({ channel: "openchamber.sdk", v: 1, ...message });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("panel connects, lists projects, applies the theme and toggles a project", async () => {
  const panel = loadPanel();
  assert.deepEqual(panel.posted[0], { channel: "openchamber.sdk", v: 1, type: "hello" });

  panel.sendHost(
    envelope({
      type: "ready",
      payload: {
        theme: {
          mode: "dark",
          tokens: {
            background: "#0b1220",
            elevated: "#111827",
            foreground: "#f1f5f9",
            muted: "#94a3b8",
            border: "#243044",
            hover: "#1b2638",
            primary: "#60a5fa",
            primaryForeground: "#0b1220",
            error: "#f87171",
            font: "Inter, sans-serif",
            mono: "Menlo, monospace",
            radius: "10px",
          },
        },
      },
    })
  );

  assert.equal(panel.documentElement.style.colorScheme, "dark");
  assert.equal(panel.documentElement.style.getPropertyValue("--bg"), "#0b1220");
  assert.equal(panel.documentElement.style.getPropertyValue("--primary"), "#60a5fa");

  const workspaceRequest = panel.posted.find((message) => message.type === "workspace-read");
  const allowedRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed"
  );
  assert.ok(workspaceRequest);
  assert.deepEqual(workspaceRequest.payload, { kind: "projects" });
  assert.deepEqual(allowedRequest.payload, { method: "GET", path: "/allowed" });

  panel.sendHost(
    envelope({
      type: "result",
      id: workspaceRequest.id,
      ok: true,
      payload: {
        kind: "projects",
        state: "ready",
        projects: [{ id: "project-1", name: "Demo", directory: "/tmp/demo" }],
      },
    })
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: allowedRequest.id,
      ok: true,
      payload: { status: 200, body: JSON.stringify({ managed: [], legacy: [] }) },
    })
  );
  await tick();
  await tick();

  const resolveRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed/resolve"
  );
  assert.ok(resolveRequest);
  assert.deepEqual(resolveRequest.payload, {
    method: "POST",
    path: "/allowed/resolve",
    body: JSON.stringify({ directories: ["/tmp/demo"] }),
  });
  panel.sendHost(
    envelope({
      type: "result",
      id: resolveRequest.id,
      ok: true,
      payload: { status: 200, body: JSON.stringify({ directories: ["/tmp/demo"] }) },
    })
  );
  await tick();
  await tick();

  const projectsEl = panel.elements.projects;
  assert.equal(projectsEl.children.length, 1);
  const input = allElements(projectsEl).find((node) => node.tagName === "INPUT");
  assert.ok(input);
  assert.equal(input.checked, false);
  assert.equal(input.disabled, false);
  assert.equal(panel.elements["projects-count"].textContent, "1");
  assert.equal(panel.elements.status.hidden, true);

  input.checked = true;
  for (const handler of input.listeners.change || []) handler();
  await tick();

  const addRequest = panel.posted.find(
    (message) =>
      message.type === "service-request" &&
      message.payload.path === "/allowed/add"
  );
  assert.ok(addRequest);
  assert.deepEqual(JSON.parse(addRequest.payload.body), {
    directory: "/tmp/demo",
    projectId: "project-1",
    name: "Demo",
  });

  panel.sendHost(
    envelope({
      type: "result",
      id: addRequest.id,
      ok: true,
      payload: {
        status: 200,
        body: JSON.stringify({
          ok: true,
          managed: [{ directory: "/tmp/demo", projectId: "project-1", name: "Demo" }],
          legacy: [],
        }),
      },
    })
  );
  await tick();
  await tick();

  const updatedInput = allElements(panel.elements.projects).find((node) => node.tagName === "INPUT");
  assert.equal(updatedInput.checked, true);
  const removeButton = allElements(panel.elements.allowed).find(
    (node) => node.tagName === "BUTTON" && node.textContent === "Remove"
  );
  assert.ok(removeButton);
  assert.equal(removeButton.getAttribute("aria-label"), "Remove Demo");
  assert.equal(panel.elements.status.hidden, false);
  assert.match(panel.elements.status.textContent, /Demo is now allowed/);
  assert.equal(panel.timers.size, 0);
});

test("panel shows project permission errors and disabled legacy projects", async () => {
  const panel = loadPanel();
  panel.sendHost(envelope({ type: "ready", payload: { theme: {} } }));
  const workspaceRequest = panel.posted.find((message) => message.type === "workspace-read");
  const allowedRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed"
  );

  panel.sendHost(
    envelope({
      type: "result",
      id: workspaceRequest.id,
      ok: false,
      error: "This call needs the sessions capability.",
    })
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: allowedRequest.id,
      ok: true,
      payload: { status: 200, body: JSON.stringify({ managed: [], legacy: ["/tmp/legacy"] }) },
    })
  );
  await tick();
  await tick();

  const projectError = allElements(panel.elements.projects).find((node) =>
    node.className.includes("error-text")
  );
  assert.ok(projectError);
  assert.match(projectError.textContent, /sessions capability/);
  assert.equal(panel.elements["choose-folder"].disabled, false);

  // A granted workspace with a legacy folder shows a read-only checked project.
  const panel2 = loadPanel();
  panel2.sendHost(envelope({ type: "ready", payload: { theme: {} } }));
  const ws2 = panel2.posted.find((message) => message.type === "workspace-read");
  const allowed2 = panel2.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed"
  );
  panel2.sendHost(
    envelope({
      type: "result",
      id: ws2.id,
      ok: true,
      payload: {
        kind: "projects",
        state: "ready",
        projects: [{ id: "p1", name: "Legacy", directory: "/tmp/legacy" }],
      },
    })
  );
  panel2.sendHost(
    envelope({
      type: "result",
      id: allowed2.id,
      ok: true,
      payload: { status: 200, body: JSON.stringify({ managed: [], legacy: ["/tmp/legacy"] }) },
    })
  );
  await tick();
  await tick();
  const resolve2 = panel2.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed/resolve"
  );
  assert.ok(resolve2);
  panel2.sendHost(
    envelope({
      type: "result",
      id: resolve2.id,
      ok: true,
      payload: { status: 200, body: JSON.stringify({ directories: ["/tmp/legacy"] }) },
    })
  );
  await tick();
  await tick();

  const legacyInput = allElements(panel2.elements.projects).find((node) => node.tagName === "INPUT");
  assert.equal(legacyInput.checked, true);
  assert.equal(legacyInput.disabled, true);
  const badge = allElements(panel2.elements.projects).find(
    (node) => node.className === "badge" && node.textContent === "Settings"
  );
  assert.ok(badge);
  assert.equal(panel2.timers.size, 0);
});

test("panel adds and removes custom file extensions and shows Settings entries", async () => {
  const panel = loadPanel();
  panel.sendHost(envelope({ type: "ready", payload: { theme: {} } }));
  const workspaceRequest = panel.posted.find((message) => message.type === "workspace-read");
  const allowedRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed"
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: workspaceRequest.id,
      ok: true,
      payload: { kind: "projects", state: "ready", projects: [] },
    })
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: allowedRequest.id,
      ok: true,
      payload: {
        status: 200,
        body: JSON.stringify({
          managed: [],
          legacy: [],
          extensions: { managed: ["fig"], legacy: ["drawio"] },
        }),
      },
    })
  );
  await tick();
  await tick();

  const rows = () =>
    allElements(panel.elements.extensions).filter((node) => node.className === "row");
  assert.equal(rows().length, 2);
  assert.equal(panel.elements["extensions-count"].textContent, "2");
  assert.equal(panel.elements["extension-feedback"].hidden, true);
  const legacyBadge = allElements(panel.elements.extensions).find(
    (node) => node.className === "badge" && node.textContent === "Settings"
  );
  assert.ok(legacyBadge);
  const removeButtons = allElements(panel.elements.extensions).filter(
    (node) => node.tagName === "BUTTON" && node.textContent === "Remove"
  );
  assert.equal(removeButtons.length, 1);

  panel.elements["extension-input"].value = ".SKETCH";
  panel.elements["add-extension"].click();
  await tick();
  const addRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/extensions/add"
  );
  assert.ok(addRequest);
  assert.deepEqual(JSON.parse(addRequest.payload.body), { extensions: ".SKETCH" });
  assert.equal(panel.elements["extension-input"].disabled, true);
  assert.equal(panel.elements["add-extension"].disabled, true);
  assert.equal(panel.elements["extension-feedback"].hidden, false);
  assert.match(panel.elements["extension-feedback"].textContent, /Saving custom file extensions/);

  panel.sendHost(
    envelope({
      type: "result",
      id: addRequest.id,
      ok: true,
      payload: {
        status: 200,
        body: JSON.stringify({
          ok: true,
          managed: [],
          legacy: [],
          extensions: { managed: ["fig", "sketch"], legacy: ["drawio"] },
        }),
      },
    })
  );
  await tick();
  await tick();

  assert.equal(rows().length, 3);
  assert.equal(panel.elements["extension-input"].value, "");
  assert.match(panel.elements.status.textContent, /\.sketch added/);
  assert.equal(panel.elements["extensions-count"].textContent, "3");
  assert.equal(panel.elements["extension-feedback"].hidden, false);
  assert.equal(
    panel.elements["extension-feedback"].className,
    "status extension-feedback success"
  );
  assert.match(panel.elements["extension-feedback"].textContent, /\.sketch added/);

  const remove = allElements(panel.elements.extensions).find(
    (node) => node.tagName === "BUTTON" && node.textContent === "Remove"
  );
  assert.ok(remove);
  assert.equal(remove.getAttribute("aria-label"), "Remove .fig");
  remove.click();
  await tick();
  const removeRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/extensions/remove"
  );
  assert.ok(removeRequest);
  assert.deepEqual(JSON.parse(removeRequest.payload.body), { extension: "fig" });

  panel.sendHost(
    envelope({
      type: "result",
      id: removeRequest.id,
      ok: true,
      payload: {
        status: 200,
        body: JSON.stringify({
          ok: true,
          managed: [],
          legacy: [],
          extensions: { managed: ["sketch"], legacy: ["drawio"] },
        }),
      },
    })
  );
  await tick();
  await tick();

  assert.equal(rows().length, 2);
  assert.match(panel.elements.status.textContent, /\.fig was removed/);

  // Errors leave the typed value in place for correction; Enter submits directly.
  panel.elements["extension-input"].value = "bad/ext";
  for (const handler of panel.elements["extension-input"].listeners.keydown || []) {
    handler({ key: "Enter", preventDefault() {} });
  }
  await tick();
  const badRequest = panel.posted
    .filter(
      (message) => message.type === "service-request" && message.payload.path === "/extensions/add"
    )
    .at(-1);
  assert.deepEqual(JSON.parse(badRequest.payload.body), { extensions: "bad/ext" });
  assert.equal(
    panel.posted.filter(
      (message) => message.type === "service-request" && message.payload.path === "/extensions/add"
    ).length,
    2
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: badRequest.id,
      ok: true,
      payload: {
        status: 400,
        body: JSON.stringify({ ok: false, error: "Invalid file extension: bad/ext." }),
      },
    })
  );
  await tick();
  await tick();
  assert.match(panel.elements.status.textContent, /Invalid file extension/);
  assert.match(panel.elements["extension-feedback"].textContent, /Invalid file extension/);
  assert.equal(
    panel.elements["extension-feedback"].className,
    "status extension-feedback error"
  );
  assert.equal(panel.elements["extension-feedback"].hidden, false);
  assert.equal(panel.elements["extension-input"].value, "bad/ext");
  assert.equal(panel.timers.size, 0);
});

test("panel matches projects through resolved paths and shows current project names", async () => {
  const panel = loadPanel();
  panel.sendHost(envelope({ type: "ready", payload: { theme: {} } }));
  const workspaceRequest = panel.posted.find((message) => message.type === "workspace-read");
  const allowedRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed"
  );

  panel.sendHost(
    envelope({
      type: "result",
      id: workspaceRequest.id,
      ok: true,
      payload: {
        kind: "projects",
        state: "ready",
        projects: [
          { id: "p1", name: "Demo Project", directory: "/tmp/link-demo" },
          { id: "p2", name: "Legacy Project", directory: "/tmp/link-legacy" },
        ],
      },
    })
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: allowedRequest.id,
      ok: true,
      payload: {
        status: 200,
        body: JSON.stringify({
          managed: [{ directory: "/private/tmp/real-demo", name: "link-demo" }],
          legacy: ["/private/tmp/real-legacy"],
          extensions: { managed: [], legacy: [] },
        }),
      },
    })
  );
  await tick();
  await tick();

  const resolveRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed/resolve"
  );
  assert.ok(resolveRequest);
  assert.deepEqual(JSON.parse(resolveRequest.payload.body), {
    directories: ["/tmp/link-demo", "/tmp/link-legacy"],
  });
  panel.sendHost(
    envelope({
      type: "result",
      id: resolveRequest.id,
      ok: true,
      payload: {
        status: 200,
        body: JSON.stringify({
          directories: ["/private/tmp/real-demo", "/private/tmp/real-legacy"],
        }),
      },
    })
  );
  await tick();
  await tick();

  const inputs = allElements(panel.elements.projects).filter((node) => node.tagName === "INPUT");
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].checked, true);
  assert.equal(inputs[0].disabled, false);
  assert.equal(inputs[1].checked, true);
  assert.equal(inputs[1].disabled, true);

  const allowedTitles = allElements(panel.elements.allowed)
    .filter((node) => node.className === "row-title")
    .map((node) => node.textContent);
  assert.equal(allowedTitles[0], "Demo Project");
  assert.ok(allowedTitles.includes("real-legacy"));
  const badge = allElements(panel.elements.projects).find(
    (node) => node.className === "badge" && node.textContent === "Settings"
  );
  assert.ok(badge);
  assert.equal(panel.timers.size, 0);
});

test("panel falls back to workspace paths when resolving fails", async () => {
  const panel = loadPanel();
  panel.sendHost(envelope({ type: "ready", payload: { theme: {} } }));
  const workspaceRequest = panel.posted.find((message) => message.type === "workspace-read");
  const allowedRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed"
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: workspaceRequest.id,
      ok: true,
      payload: {
        kind: "projects",
        state: "ready",
        projects: [{ id: "p1", name: "Demo", directory: "/tmp/demo" }],
      },
    })
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: allowedRequest.id,
      ok: true,
      payload: {
        status: 200,
        body: JSON.stringify({
          managed: [{ directory: "/tmp/demo", name: "Demo" }],
          legacy: [],
          extensions: { managed: [], legacy: [] },
        }),
      },
    })
  );
  await tick();
  await tick();
  const resolveRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed/resolve"
  );
  assert.ok(resolveRequest);
  panel.sendHost(
    envelope({
      type: "result",
      id: resolveRequest.id,
      ok: false,
      error: "The local service returned an invalid answer.",
    })
  );
  await tick();
  await tick();

  const input = allElements(panel.elements.projects).find((node) => node.tagName === "INPUT");
  assert.equal(input.checked, true);
  assert.equal(panel.elements["choose-folder"].disabled, false);
  assert.equal(panel.elements["refresh"].disabled, false);
  assert.equal(panel.timers.size, 0);
});

test("panel deduplicates extensions listed in both the panel and Settings", async () => {
  const panel = loadPanel();
  panel.sendHost(envelope({ type: "ready", payload: { theme: {} } }));
  const workspaceRequest = panel.posted.find((message) => message.type === "workspace-read");
  const allowedRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/allowed"
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: workspaceRequest.id,
      ok: true,
      payload: { kind: "projects", state: "ready", projects: [] },
    })
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: allowedRequest.id,
      ok: true,
      payload: {
        status: 200,
        body: JSON.stringify({
          managed: [],
          legacy: [],
          extensions: { managed: ["fig"], legacy: ["fig", "drawio"] },
        }),
      },
    })
  );
  await tick();
  await tick();

  const rows = () =>
    allElements(panel.elements.extensions).filter((node) => node.className === "row");
  const badges = () =>
    allElements(panel.elements.extensions).filter(
      (node) => node.className === "badge" && node.textContent === "Settings"
    );
  assert.equal(rows().length, 2);
  assert.equal(badges().length, 1);
  assert.equal(panel.elements["extensions-count"].textContent, "2");

  // Removing the managed copy leaves the Settings entry visible as read-only.
  const remove = allElements(panel.elements.extensions).find(
    (node) => node.tagName === "BUTTON" && node.textContent === "Remove"
  );
  assert.ok(remove);
  remove.click();
  await tick();
  const removeRequest = panel.posted.find(
    (message) => message.type === "service-request" && message.payload.path === "/extensions/remove"
  );
  panel.sendHost(
    envelope({
      type: "result",
      id: removeRequest.id,
      ok: true,
      payload: {
        status: 200,
        body: JSON.stringify({
          ok: true,
          managed: [],
          legacy: [],
          extensions: { managed: [], legacy: ["fig", "drawio"] },
        }),
      },
    })
  );
  await tick();
  await tick();

  assert.equal(rows().length, 2);
  assert.equal(badges().length, 2);
  assert.equal(
    allElements(panel.elements.extensions).filter((node) => node.tagName === "BUTTON").length,
    0
  );
  assert.equal(panel.elements["extensions-count"].textContent, "2");
  assert.equal(panel.timers.size, 0);
});
