import { appendFileSync, readFileSync } from "node:fs";
import { runLauncher } from "../pabumo.mjs";

const options = JSON.parse(readFileSync(process.argv[2], "utf8"));
const event = (name, extra = {}) => appendFileSync(options.eventFile, JSON.stringify({ role: "launcher", name, pid: process.pid, ...extra }) + "\n");
event("started");
const code = await runLauncher({ ...options, log: (message) => console.log(message), onReady: async (signal) => {
  event("ready");
  if (options.readyFailure) throw new Error("Desktop window failed to open");
  if (options.holdWindowLoad) {
    signal.addEventListener("abort", () => event("window-load-aborted"), { once: true });
    await new Promise(() => {});
  }
} });
event("finished", { code });
process.exit(code);
