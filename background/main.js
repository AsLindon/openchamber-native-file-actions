// Minimal OpenChamber SDK v1 background-action transport.
(() => {
  const channel = "openchamber.sdk";
  const version = 1;
  // Leave headroom over the service's 15-second open timeout (plus local request overhead).
  const timeoutMs = 25_000;
  const actions = new Set(["open-default", "import-default", "reveal-finder"]);

  const post = (message) => parent.postMessage({ channel, v: version, ...message }, "*");

  let active = null;
  let requestCounter = 0;

  function finish(ok, error) {
    if (!active) return;
    const finished = active;
    active = null;
    clearTimeout(finished.timer);
    post({
      type: "action-result",
      id: finished.actionId,
      payload: ok
        ? { ok: true }
        : { ok: false, error: String(error || "File action failed.").slice(0, 500) },
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (!message || message.channel !== channel || message.v !== version) return;

    if (message.type === "action") {
      if (typeof message.id !== "string" || !message.id) return;
      if (active) {
        // Never swallow a second invocation: answer the newcomer at once.
        post({
          type: "action-result",
          id: message.id,
          payload: { ok: false, error: "Another file action is still running. Try again." },
        });
        return;
      }
      const item = message.payload;
      if (
        !item ||
        item.kind !== "file" ||
        !actions.has(item.action) ||
        typeof item.directory !== "string" ||
        typeof item.path !== "string"
      ) {
        post({
          type: "action-result",
          id: message.id,
          payload: { ok: false, error: "No valid project file selected." },
        });
        return;
      }

      const requestId = `native-file-request-${++requestCounter}`;
      active = {
        actionId: message.id,
        requestId,
        timer: setTimeout(
          () => finish(false, "Opening is taking longer than expected. The app may still open; try again in a moment."),
          timeoutMs
        ),
      };
      post({
        type: "service-request",
        id: requestId,
        payload: {
          method: "POST",
          path: "/action",
          body: JSON.stringify({
            action: item.action,
            directory: item.directory,
            path: item.path,
          }),
        },
      });
      return;
    }

    if (message.type === "result" && active && message.id === active.requestId) {
      if (!message.ok) {
        finish(false, message.error || "Local service failed.");
        return;
      }
      let response;
      try {
        response = JSON.parse(message.payload?.body ?? "");
      } catch {
        finish(false, "Invalid service response.");
        return;
      }
      const status = message.payload?.status;
      const ok = status === 200 && response?.ok === true;
      const error =
        response?.error ||
        (status === 200 ? "The service returned an invalid answer." : `Local service answered HTTP ${status}.`);
      finish(ok, error);
    }
  });

  post({ type: "hello" });
})();
