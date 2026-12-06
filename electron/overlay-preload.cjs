// KetCode V5 — overlay preload: the only bridge for the alert/countdown overlay window.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("overlay", {
  onCard: (cb) => ipcRenderer.on("overlay:set", (_e, card) => cb(card)),
  onTick: (cb) => ipcRenderer.on("overlay:tick", (_e, now) => cb(now)),
  onCollapsed: (cb) => ipcRenderer.on("overlay:collapsed", (_e, c) => cb(c)),
  action: (payload) => ipcRenderer.send("overlay:action", payload),
  setClickThrough: (on) => ipcRenderer.send("overlay:click-through", on),
});
