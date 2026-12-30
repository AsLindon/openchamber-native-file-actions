(() => {
  "use strict";

  const CHANNEL = "openchamber.sdk";
  const VERSION = 1;
  const POLL_MS = 700;
  const POLL_LIMIT_MS = 5 * 60_000;
  const host = window.parent;

  const els = {
    refresh: document.getElementById("refresh"),
    status: document.getElementById("status"),
    projects: document.getElementById("projects"),
    projectsCount: document.getElementById("projects-count"),
    allowed: document.getElementById("allowed"),
    chooseFolder: document.getElementById("choose-folder"),
    extensionInput: document.getElementById("extension-input"),
    extensionFeedback: document.getElementById("extension-feedback"),
    addExtension: document.getElementById("add-extension"),
    extensions: document.getElementById("extensions"),
    extensionsCount: document.getElementById("extensions-count"),
  };

  const pending = new Map();
  let nextRequestId = 0;
  let initialized = false;
  let loading = false;
  let chooseBusy = false;
  let busyProjectId = null;
  let busyFolder = null;
  let busyExtension = null;
  let addingExtension = false;
  let statusMessage = null;
  let extensionFeedbackMessage = null;
  let projects = [];
  let canonicalDirectories = new Map();
  let projectsState = "loading";
  let projectsError = "";
  let allowed = { managed: [], legacy: [] };
  let extensions = { managed: [], legacy: [] };
  let allowedError = "";
  let loadSeq = 0;

  function isBusy() {
    return (
      loading ||
      chooseBusy ||
      busyProjectId !== null ||
      busyFolder !== null ||
      busyExtension !== null ||
      addingExtension
    );
  }

  function applyAllowedData(data) {
    allowed = {
      managed: Array.isArray(data?.managed) ? data.managed : [],
      legacy: Array.isArray(data?.legacy) ? data.legacy : [],
    };
    const ext = data && typeof data.extensions === "object" && data.extensions ? data.extensions : {};
    extensions = {
      managed: Array.isArray(ext.managed) ? ext.managed : [],
      legacy: Array.isArray(ext.legacy) ? ext.legacy : [],
    };
    allowedError = "";
  }

  function post(message) {
    host.postMessage({ channel: CHANNEL, v: VERSION, ...message }, "*");
  }

  function request(type, payload, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      const id = `naf-${++nextRequestId}`;
      const timer = window.setTimeout(() => {
        pending.delete(id);
        reject(new Error("OpenChamber did not answer in time."));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      post({ type, id, payload });
    });
  }

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") return;
    if (theme.mode === "dark" || theme.mode === "light") {
      document.documentElement.style.colorScheme = theme.mode;
    }
    const tokens = theme.tokens || {};
    const map = {
      background: "--bg",
      elevated: "--surface",
      foreground: "--text",
      muted: "--muted",
      border: "--border",
      hover: "--hover",
      primary: "--primary",
      primaryForeground: "--primary-fg",
      success: "--success",
      warning: "--warning",
      error: "--danger",
      radius: "--radius",
      font: "--font",
      mono: "--mono",
    };
    for (const [key, variable] of Object.entries(map)) {
      const value = tokens[key];
      if (typeof value === "string" && value) {
        document.documentElement.style.setProperty(variable, value);
      }
    }
  }

  function errorMessage(error) {
    if (error instanceof Error && error.message) return error.message;
    if (typeof error === "string" && error) return error;
    return "Something went wrong.";
  }

  function samePath(a, b) {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const normalize = (value) => (value.length > 1 ? value.replace(/\/+$/, "") : value);
    return normalize(a) === normalize(b);
  }

  // OpenChamber may report a project through a symlink or another alias, while
  // the service stores the canonical realpath. Match against the resolved path.
  function projectDirectory(project) {
    return canonicalDirectories.get(project.id) || project.directory;
  }

  function managedForProject(project) {
    return allowed.managed.find(
      (entry) =>
        (entry.projectId && entry.projectId === project.id) ||
        samePath(entry.directory, projectDirectory(project))
    );
  }

  function legacyForProject(project) {
    return allowed.legacy.find((directory) => samePath(directory, projectDirectory(project)));
  }

  function projectNameForFolder(entry) {
    const match =
      projects.find(
        (project) =>
          (entry.projectId && project.id === entry.projectId) ||
          samePath(projectDirectory(project), entry.directory)
      ) || null;
    return match?.name || entry.name || entry.directory.split("/").filter(Boolean).pop() || entry.directory;
  }

  async function listProjects() {
    const snapshot = await request("workspace-read", { kind: "projects" });
    if (!snapshot || snapshot.kind !== "projects" || !Array.isArray(snapshot.projects)) {
      throw new Error("OpenChamber did not return a project list.");
    }
    return snapshot;
  }

  async function service(path, options = {}) {
    const payload = { method: options.method || "GET", path };
    if (options.body !== undefined) payload.body = JSON.stringify(options.body);
    const result = await request("service-request", payload, 25_000);
    if (
      !result ||
      typeof result.status !== "number" ||
      typeof result.body !== "string"
    ) {
      throw new Error("The local service returned an invalid answer.");
    }
    let data = null;
    try {
      data = JSON.parse(result.body);
    } catch {
      data = null;
    }
    if (result.status < 200 || result.status >= 300) {
      throw new Error((data && data.error) || `Local service answered HTTP ${result.status}.`);
    }
    if (!data || typeof data !== "object") {
      throw new Error("The local service returned an invalid answer.");
    }
    return data;
  }

  function setStatus(kind, text) {
    statusMessage = { kind, text };
    renderStatus();
  }

  function renderStatus() {
    if (!statusMessage) {
      els.status.hidden = true;
      els.status.textContent = "";
      els.status.className = "status";
      return;
    }
    els.status.hidden = false;
    els.status.className = `status ${statusMessage.kind}`;
    els.status.textContent = statusMessage.text;
  }

  // The shared status banner sits at the top of the panel, out of view when
  // the custom-extensions card is scrolled into sight; mirror extension
  // feedback next to the form so adding a built-in type is not a silent no-op.
  function renderExtensionFeedback() {
    if (!els.extensionFeedback) return;
    if (!extensionFeedbackMessage) {
      els.extensionFeedback.hidden = true;
      els.extensionFeedback.textContent = "";
      els.extensionFeedback.className = "extension-feedback";
      return;
    }
    els.extensionFeedback.hidden = false;
    els.extensionFeedback.className = `status extension-feedback ${extensionFeedbackMessage.kind}`;
    els.extensionFeedback.textContent = extensionFeedbackMessage.text;
  }

  function setExtensionFeedback(kind, text) {
    extensionFeedbackMessage = { kind, text };
    renderExtensionFeedback();
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function renderProjects() {
    els.projects.replaceChildren();
    els.projectsCount.textContent = projects.length ? String(projects.length) : "";

    if (projectsError) {
      els.projects.append(element("p", "error-text", projectsError));
      return;
    }
    if (projectsState === "loading" && projects.length === 0) {
      els.projects.append(element("p", "loading", "Loading projects…"));
      return;
    }
    if (projects.length === 0) {
      els.projects.append(element("p", "empty", "No registered projects were returned by OpenChamber."));
      return;
    }

    for (const project of projects) {
      const managed = managedForProject(project);
      const legacy = legacyForProject(project);
      const checked = Boolean(managed || legacy);
      const busy = busyProjectId === project.id;

      const row = element("label", "row project-row");
      if (legacy) row.title = "This folder is allowed by the manual setting in Settings → Extensions.";

      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = checked;
      input.disabled = isBusy() || Boolean(legacy);
      input.addEventListener("change", () => {
        toggleProject(project, input.checked);
      });
      row.append(input);

      const text = element("span", "row-text");
      text.append(element("span", "row-title", project.name || project.id));
      text.append(element("span", "row-path mono", project.directory));
      row.append(text);

      if (legacy) {
        row.append(element("span", "badge", "Settings"));
      }
      if (busy) {
        row.append(element("span", "badge busy", "Saving…"));
      }
      els.projects.append(row);
    }
  }

  function renderAllowed() {
    els.allowed.replaceChildren();

    if (allowedError) {
      els.allowed.append(element("p", "error-text", allowedError));
    }

    const managedDirs = new Set(allowed.managed.map((entry) => entry.directory));
    const legacyOnly = allowed.legacy.filter(
      (directory) => ![...managedDirs].some((managed) => samePath(managed, directory))
    );

    if (allowed.managed.length === 0 && legacyOnly.length === 0) {
      if (!allowedError) {
        els.allowed.append(
          element("p", "empty", "No folders allowed yet. Tick a project above or choose a folder.")
        );
      }
      return;
    }

    for (const entry of allowed.managed) {
      const busy = busyFolder === entry.directory;
      const row = element("div", "row");
      const text = element("span", "row-text");
      text.append(element("span", "row-title", projectNameForFolder(entry)));
      text.append(element("span", "row-path mono", entry.directory));
      row.append(text);

      const actions = element("span", "row-actions");
      if (busy) {
        actions.append(element("span", "badge busy", "Removing…"));
      } else {
        const remove = element("button", "btn danger", "Remove");
        remove.type = "button";
        remove.setAttribute("aria-label", `Remove ${projectNameForFolder(entry)}`);
        remove.disabled = isBusy();
        remove.addEventListener("click", () => removeFolder(entry));
        actions.append(remove);
      }
      row.append(actions);
      els.allowed.append(row);
    }

    for (const directory of legacyOnly) {
      const row = element("div", "row");
      const text = element("span", "row-text");
      const name = directory.split("/").filter(Boolean).pop() || directory;
      text.append(element("span", "row-title", name));
      text.append(element("span", "row-path mono", directory));
      row.append(text);
      const actions = element("span", "row-actions");
      actions.append(element("span", "badge", "Settings"));
      row.append(actions);
      els.allowed.append(row);
    }
  }

  function renderExtensions() {
    els.extensions.replaceChildren();
    const managed = extensions.managed;
    const legacy = extensions.legacy.filter((extension) => !managed.includes(extension));
    const total = managed.length + legacy.length;
    els.extensionsCount.textContent = total ? String(total) : "";

    if (allowedError) {
      els.extensions.append(element("p", "error-text", allowedError));
      return;
    }
    if (total === 0) {
      els.extensions.append(element("p", "empty", "No custom file extensions yet."));
      return;
    }

    for (const extension of managed) {
      const busy = busyExtension === extension;
      const row = element("div", "row");
      const text = element("span", "row-text");
      text.append(element("span", "ext-name", `.${extension}`));
      row.append(text);

      const actions = element("span", "row-actions");
      if (busy) {
        actions.append(element("span", "badge busy", "Removing…"));
      } else {
        const remove = element("button", "btn danger", "Remove");
        remove.type = "button";
        remove.setAttribute("aria-label", `Remove .${extension}`);
        remove.disabled = isBusy();
        remove.addEventListener("click", () => removeExtension(extension));
        actions.append(remove);
      }
      row.append(actions);
      els.extensions.append(row);
    }

    for (const extension of legacy) {
      const row = element("div", "row");
      const text = element("span", "row-text");
      text.append(element("span", "ext-name", `.${extension}`));
      row.append(text);
      const actions = element("span", "row-actions");
      actions.append(element("span", "badge", "Settings"));
      row.append(actions);
      els.extensions.append(row);
    }
  }

  function render() {
    renderStatus();
    renderExtensionFeedback();
    renderProjects();
    renderAllowed();
    renderExtensions();
    const busy = isBusy();
    els.refresh.disabled = !initialized || busy;
    els.chooseFolder.disabled = !initialized || busy;
    els.chooseFolder.textContent = chooseBusy ? "Waiting for chooser…" : "Choose Folder…";
    els.extensionInput.disabled = !initialized || busy;
    els.addExtension.disabled = !initialized || busy;
  }

  async function loadAllowedOnly() {
    applyAllowedData(await service("/allowed"));
  }

  async function refreshAll() {
    if (loading) return;
    loading = true;
    const seq = ++loadSeq;
    render();

    const [projectsResult, allowedResult] = await Promise.allSettled([
      listProjects(),
      service("/allowed"),
    ]);
    if (seq !== loadSeq) {
      loading = false;
      return;
    }

    if (projectsResult.status === "fulfilled") {
      projects = projectsResult.value.projects;
      projectsState = projectsResult.value.state || "ready";
      projectsError = "";
      canonicalDirectories = new Map(projects.map((project) => [project.id, project.directory]));
      if (projects.length > 0) {
        try {
          const resolved = await service("/allowed/resolve", {
            method: "POST",
            body: { directories: projects.map((project) => project.directory) },
          });
          if (seq !== loadSeq) {
            loading = false;
            return;
          }
          const directories = Array.isArray(resolved?.directories) ? resolved.directories : [];
          canonicalDirectories = new Map(
            projects.map((project, index) => [
              project.id,
              typeof directories[index] === "string" && directories[index]
                ? directories[index]
                : project.directory,
            ])
          );
        } catch {
          // Keep the workspace paths; matching falls back to lexical comparison.
        }
      }
    } else {
      projectsError = errorMessage(projectsResult.reason);
      projectsState = "error";
      canonicalDirectories = new Map();
    }

    if (allowedResult.status === "fulfilled") {
      applyAllowedData(allowedResult.value);
    } else {
      allowedError = errorMessage(allowedResult.reason);
    }

    loading = false;
    render();
  }

  async function toggleProject(project, add) {
    if (isBusy()) return;
    busyProjectId = project.id;
    setStatus("info", add ? `Allowing ${project.name}…` : `Removing ${project.name}…`);
    render();
    try {
      const data = await service(add ? "/allowed/add" : "/allowed/remove", {
        method: "POST",
        body: {
          directory: project.directory,
          projectId: project.id,
          name: project.name,
        },
      });
      applyAllowedData(data);
      setStatus(
        "success",
        add ? `${project.name} is now allowed.` : `${project.name} was removed from allowed folders.`
      );
    } catch (error) {
      setStatus("error", errorMessage(error));
    } finally {
      busyProjectId = null;
      render();
    }
  }

  async function removeFolder(entry) {
    if (isBusy()) return;
    busyFolder = entry.directory;
    setStatus("info", `Removing ${projectNameForFolder(entry)}…`);
    render();
    try {
      const data = await service("/allowed/remove", {
        method: "POST",
        body: { directory: entry.directory, projectId: entry.projectId },
      });
      applyAllowedData(data);
      setStatus("success", `${projectNameForFolder(entry)} was removed from allowed folders.`);
    } catch (error) {
      setStatus("error", errorMessage(error));
    } finally {
      busyFolder = null;
      render();
    }
  }

  async function addExtensions() {
    if (isBusy()) return;
    const raw = els.extensionInput.value.trim();
    if (!raw) {
      setStatus("error", "Enter a file extension, for example: fig.");
      setExtensionFeedback("error", "Enter a file extension, for example: fig.");
      return;
    }
    addingExtension = true;
    setStatus("info", "Saving custom file extensions…");
    setExtensionFeedback("info", "Saving custom file extensions…");
    render();
    try {
      const before = extensions.managed;
      const data = await service("/extensions/add", {
        method: "POST",
        body: { extensions: raw },
      });
      applyAllowedData(data);
      const added = extensions.managed.filter((extension) => !before.includes(extension));
      els.extensionInput.value = "";
      const message = added.length
        ? `${added.map((extension) => `.${extension}`).join(", ")} added to custom file extensions.`
        : "Those file extensions are already allowed.";
      setStatus("success", message);
      setExtensionFeedback("success", message);
    } catch (error) {
      setStatus("error", errorMessage(error));
      setExtensionFeedback("error", errorMessage(error));
    } finally {
      addingExtension = false;
      render();
    }
  }

  async function removeExtension(extension) {
    if (isBusy()) return;
    busyExtension = extension;
    setStatus("info", `Removing .${extension}…`);
    setExtensionFeedback("info", `Removing .${extension}…`);
    render();
    try {
      const data = await service("/extensions/remove", {
        method: "POST",
        body: { extension },
      });
      applyAllowedData(data);
      setStatus("success", `.${extension} was removed from custom file extensions.`);
      setExtensionFeedback("success", `.${extension} was removed from custom file extensions.`);
    } catch (error) {
      setStatus("error", errorMessage(error));
      setExtensionFeedback("error", errorMessage(error));
    } finally {
      busyExtension = null;
      render();
    }
  }

  function delay(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  async function chooseFolder() {
    if (isBusy()) return;
    chooseBusy = true;
    setStatus("info", "Choose a folder in the dialog on the Mac hosting OpenChamber…");
    render();

    let jobId;
    try {
      const started = await service("/choose-folder/start", { method: "POST", body: {} });
      jobId = started && typeof started.jobId === "string" ? started.jobId : "";
      if (!jobId) throw new Error("The local service did not start a folder chooser.");
    } catch (error) {
      chooseBusy = false;
      setStatus("error", errorMessage(error));
      render();
      return;
    }

    const deadline = Date.now() + POLL_LIMIT_MS;
    while (Date.now() < deadline) {
      await delay(POLL_MS);
      try {
        const job = await service("/choose-folder/status", {
          method: "POST",
          body: { jobId },
        });
        if (job.state === "pending") continue;
        if (job.state === "error") {
          throw new Error(job.error || "Could not choose a folder.");
        }
        if (job.cancelled) {
          setStatus("info", "Folder selection was cancelled.");
        } else {
          await loadAllowedOnly();
          setStatus("success", `${job.folder} is now allowed.`);
        }
        chooseBusy = false;
        render();
        return;
      } catch (error) {
        chooseBusy = false;
        setStatus("error", errorMessage(error));
        render();
        return;
      }
    }

    chooseBusy = false;
    setStatus(
      "error",
      "The folder chooser is still open. Choose or cancel it on the host Mac; the selection is saved when it closes."
    );
    render();
  }

  window.addEventListener("message", (event) => {
    if (event.source !== host) return;
    const message = event.data;
    if (!message || message.channel !== CHANNEL || message.v !== VERSION) return;

    if (message.type === "ready") {
      applyTheme(message.payload?.theme);
      if (!initialized) {
        initialized = true;
        refreshAll();
      }
      return;
    }

    if (message.type === "result" && typeof message.id === "string" && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      window.clearTimeout(waiter.timer);
      if (message.ok) waiter.resolve(message.payload);
      else waiter.reject(new Error(message.error || "OpenChamber refused the request."));
    }
  });

  els.refresh.addEventListener("click", () => refreshAll());
  els.chooseFolder.addEventListener("click", () => chooseFolder());
  // OpenChamber sandboxes panel frames with `sandbox allow-scripts` only, so
  // native form submission is blocked and never fires `submit`. Handle the
  // button click and Enter key directly instead of relying on the form.
  els.addExtension.addEventListener("click", () => addExtensions());
  els.extensionInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    addExtensions();
  });

  render();
  post({ type: "hello" });
})();
