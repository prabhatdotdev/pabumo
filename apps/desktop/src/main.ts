import { app, BrowserWindow, dialog, Menu } from "electron";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createHelpMenu } from "./help.js";
import { engineAddress, runLauncher } from "./launcher.mjs";
import { backendOptions, isAppNavigation, webOrigin } from "./runtime.js";

app.setName("Pabumo");
const override = process.env.PABUMO_DESKTOP_USER_DATA;
if (override !== undefined) {
  if (!path.isAbsolute(override)) throw new Error("PABUMO_DESKTOP_USER_DATA must be an absolute directory.");
  mkdirSync(override, { recursive: true, mode: 0o700 });
  app.setPath("userData", override);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let window: BrowserWindow | undefined;
  let confirming = false;
  let finished = false;
  let lastMessage = "The desktop services could not start.";

  // Closing Help while the console is starting may temporarily leave no windows.
  app.on("window-all-closed", () => {});

  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });

  app.on("before-quit", (event) => {
    if (finished) return;
    event.preventDefault();
    if (confirming) return;
    confirming = true;
    void dialog.showMessageBox({
      type: "question", title: "Quit Pabumo?", message: "Quit Pabumo?",
      detail: "Unsaved edits will be lost and any active FIX session will stop. Cancel to return and save your work.",
      buttons: ["Cancel", "Quit"], defaultId: 0, cancelId: 0, noLink: true,
    }).then(({ response }) => {
      if (response === 1) {
        process.emit("SIGTERM");
      } else confirming = false;
    });
  });

  // Let Electron finish loading its entry module before waiting for application readiness.
  void app.whenReady().then(async () => {
    app.setAboutPanelOptions({ applicationName: app.name, applicationVersion: app.getVersion() });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: app.name, submenu: [{ role: "about" }, { type: "separator" }, { role: "quit" }] },
      { role: "fileMenu" }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" },
      createHelpMenu(),
    ]));

    try {
      const userData = app.getPath("userData");
      mkdirSync(userData, { recursive: true, mode: 0o700 });
      const resources = path.join(process.resourcesPath, "backend");
      const options = backendOptions(resources, userData, engineAddress(process.env.PABUMO_ENGINE_URL));
      const code = await runLauncher({
        ...options,
        log: (message) => { lastMessage = message; console.log(message); },
        onReady: async (signal) => {
          window = new BrowserWindow({
            title: app.name,
            width: 1440, height: 900, minWidth: 900, minHeight: 600, show: false,
            backgroundColor: "#f7f9f5",
            webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
          });
          window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          window.webContents.on("will-navigate", (event, url) => { if (!isAppNavigation(url)) event.preventDefault(); });
          window.webContents.on("will-redirect", (event, url) => { if (!isAppNavigation(url)) event.preventDefault(); });
          window.webContents.on("will-attach-webview", (event) => event.preventDefault());
          window.on("close", (event) => { if (!finished) { event.preventDefault(); app.quit(); } });
          signal.addEventListener("abort", () => {
            // Cancel any pending navigation and stop polling before the HTTP services exit.
            window?.destroy();
            window = undefined;
          }, { once: true });
          await window.loadURL(webOrigin);
          if (signal.aborted) return;
          if (BrowserWindow.getFocusedWindow()) window.showInactive();
          else window.show();
        },
      });
      finished = true;
      if (code === 1) dialog.showErrorBox("Pabumo could not continue", lastMessage);
      app.exit(code === 1 ? 1 : 0);
    } catch (error) {
      finished = true;
      dialog.showErrorBox("Pabumo could not start", error instanceof Error ? error.message : "Desktop startup failed.");
      app.exit(1);
    }
  });
}
