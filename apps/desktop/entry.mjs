import { app } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Forge extracts the prepared source app into its own temporary Electron runtime.
const main = app.isPackaged ? new URL("./dist/main.js", import.meta.url) : pathToFileURL(path.join(process.resourcesPath, "dist/main.js"));
await import(main.href);
