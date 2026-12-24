// Browser stand-in for electron/preload.cjs, generated wiring for the UI preview server.
// It is loaded BEFORE src/app.js so `window.ketcode` exists at mount, exactly like the real
// preload. The method list is NOT hard-coded here: ui-preview.cjs parses electron/preload.cjs
// and writes dist/preview-manifest.js, so the preview can never drift from the real bridge —
// a channel added to preload shows up here automatically (and an unimplemented one answers
// { ok: true } with a console warning instead of crashing the renderer).
//
// Everything goes to the SAME origin the page was served from, so the preview works behind
// the sandbox proxy host with no localhost references in the app code.
(function previewBridge() {
  const manifest = window.__BRIDGE_MANIFEST__ || { calls: [], subscribes: [] };
  const root = window.location.origin;
  const sources = new Map(); // topic -> { es, handlers:Set }

  function api(call, args) {
    return fetch(`${root}/__api`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ call, args }),
    })
      .then((r) => r.json().catch(() => ({})))
      .then((res) => {
        if (res && res.__error) throw new Error(String(res.__error));
        return res && Object.prototype.hasOwnProperty.call(res, "result") ? res.result : res;
      });
  }

  function subscribe(topic, cb) {
    let entry = sources.get(topic);
    if (!entry) {
      const es = new EventSource(`${root}/__sse?topic=${encodeURIComponent(topic)}`);
      entry = { es, handlers: new Set() };
      es.onmessage = (ev) => {
        let payload = null;
        try { payload = JSON.parse(ev.data); } catch { payload = ev.data; }
        for (const fn of entry.handlers) { try { fn(payload); } catch { /* a UI listener must not kill the stream */ } }
      };
      es.onerror = () => { /* EventSource reconnects by itself */ };
      sources.set(topic, entry);
    }
    entry.handlers.add(cb);
    return () => {
      entry.handlers.delete(cb);
      if (!entry.handlers.size) { try { entry.es.close(); } catch { /* already closed */ } sources.delete(topic); }
    };
  }

  // A subscription whose topic depends on an argument (chat events are per session).
  function topicFor(spec, args) {
    if (!spec.arg) return spec.topic;
    return `${spec.topic}:${String(args[spec.arg - 1] ?? "default")}`;
  }

  const bridge = {};
  for (const c of manifest.calls) {
    const ns = (bridge[c.ns] = bridge[c.ns] || {});
    ns[c.name] = (...args) => api(c.call, args);
  }
  for (const s of manifest.subscribes) {
    const ns = (bridge[s.ns] = bridge[s.ns] || {});
    const spec = { topic: s.topic, arg: s.arg };
    ns[s.name] = (...args) => {
      // The callback is the first function argument; a leading id (chat.onEvent) picks the topic.
      const cb = args.find((a) => typeof a === "function") || (() => {});
      const rest = args.filter((a) => typeof a !== "function");
      return subscribe(topicFor(spec, rest), cb);
    };
  }
  window.ketcode = bridge;
  window.__PREVIEW__ = true;
})();
