// KetCode V5 — windows, tray, overlay. The overlay is a frameless, always-on-top,
// transparent window top-center on the primary display: alert countdowns, power countdowns,
// guardian sleep cards. Click-through outside the card. The ket icon is used everywhere.
const { app, BrowserWindow, Tray, Menu, nativeImage, screen, powerMonitor } = require("electron");
const path = require("node:path");
const fs = require("node:fs");

const ICON = () => path.join(process.resourcesPath ?? app.getAppPath(), "..", "..", "assets", "ket-icon.ico");
function iconPath() {
  // dev: <app>/assets/ket-icon.ico ; packaged portable: unpacked resources carry the icon
  const dev = path.join(app.getAppPath(), "assets", "ket-icon.ico");
  if (fs.existsSync(dev)) return dev;
  const packed = path.join(process.resourcesPath ?? "", "assets", "ket-icon.ico");
  if (fs.existsSync(packed)) return packed;
  return dev;
}

function createMainWindow({ isSmoke = false } = {}) {
  const win = new BrowserWindow({
    width: 1280, height: 830, minWidth: 940, minHeight: 600,
    backgroundColor: "#1f1f1f", show: false, autoHideMenuBar: true,
    icon: iconPath(),
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#191919", symbolColor: "#ececec", height: 36 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.once("ready-to-show", () => win.show());
  win.webContents.once("did-finish-load", () => { try { if (!win.isVisible()) win.show(); } catch { /* gone */ } });
  win.loadFile(path.join(app.getAppPath(), "dist", "index.html"), isSmoke ? { query: { smoke: "1" } } : undefined);
  return win;
}

/** The always-on-top overlay. Cards are set by main via 'overlay:set'; actions come back via IPC. */
function createOverlayWindow() {
  const display = screen.getPrimaryDisplay();
  const { width } = display.workArea;
  const win = new BrowserWindow({
    width: 460, height: 300,
    x: Math.round(width / 2 - 230), y: display.workArea.y + 8,
    frame: false, transparent: true, resizable: false, movable: false,
    alwaysOnTop: true, skipTaskbar: true, show: false, hasShadow: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, "overlay-preload.cjs"),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.loadFile(path.join(app.getAppPath(), "dist", "overlay.html"));
  return win;
}

/** Hidden renderer used by the self-improvement check and --selftest UI assertions. */
function createOffscreenWindow(htmlPath, { stubBridge = true, size = [1280, 800] } = {}) {
  const win = new BrowserWindow({
    width: size[0], height: size[1], show: false, frame: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, offscreen: true },
  });
  win.loadFile(htmlPath);
  return win;
}

function createTray({ onOpen, onQuit }) {
  let tray;
  try {
    const img = nativeImage.createFromPath(iconPath());
    tray = new Tray(img.resize({ width: 16, height: 16 }));
  } catch { return null; }
  tray.setToolTip("KetCode");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open Ket Code", click: onOpen },
    { type: "separator" },
    { label: "Quit", click: onQuit },
  ]));
  tray.on("double-click", onOpen);
  return tray;
}

module.exports = { createMainWindow, createOverlayWindow, createOffscreenWindow, createTray, iconPath };
