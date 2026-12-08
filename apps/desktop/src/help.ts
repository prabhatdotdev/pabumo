import { BrowserWindow, dialog, type MenuItemConstructorOptions } from "electron";
import path from "node:path";

export function createHelpMenu(): MenuItemConstructorOptions {
  const file = path.join(import.meta.dirname, "help", "index.html");
  let window: BrowserWindow | undefined;
  let latestRequest = 0;

  async function open(section: string) {
    if (!window) {
      window = new BrowserWindow({
        title: "Pabumo Help",
        width: 960, height: 760, minWidth: 480, minHeight: 360, show: false,
        webPreferences: { javascript: false, nodeIntegration: false, contextIsolation: true, sandbox: true },
      });
      const opened = window;
      const forget = () => {
        if (window !== opened) return;
        latestRequest++;
        window = undefined;
      };
      // A native close can abort loadFile before Electron emits "closed".
      opened.once("close", forget);
      opened.once("closed", forget);
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      // Fragment links stay inside this document and do not emit will-frame-navigate.
      window.webContents.on("will-frame-navigate", (event) => event.preventDefault());
      window.webContents.on("will-redirect", (event) => event.preventDefault());
      window.webContents.on("will-attach-webview", (event) => event.preventDefault());
    }

    const target = window;
    const request = ++latestRequest;
    try {
      await target.loadFile(file, { hash: section });
    } catch {
      // A newer selection can interrupt a pending load.
      if (request === latestRequest && !target.isDestroyed()) {
        target.destroy();
        dialog.showErrorBox("Pabumo Help", "The bundled help document could not be opened.");
      }
      return;
    }
    if (request !== latestRequest || target.isDestroyed()) return;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  }

  const topics = [
    ["Quick Start", "quick-start"],
    ["Pabumo User Guide", "user-guide"],
    ["What’s New", "whats-new"],
    ["About Us", "about-us"],
  ];
  return {
    role: "help",
    submenu: topics.map(([label, section]) => ({ label, click: () => { void open(section); } })),
  };
}
