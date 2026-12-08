import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

const role = process.env.PABUMO_TEST_ROLE;
const event = (name, extra = {}) => appendFileSync(process.env.PABUMO_TEST_EVENTS, JSON.stringify({ role, name, pid: process.pid, stage: process.env.PABUMO_TEST_STAGE, ...extra }) + "\n");
event("started", { owner: Number(process.env.PABUMO_TEST_OWNER || process.pid) });
if (role === "build") {
  setTimeout(() => { event("finished"); process.exit(Number(process.env.PABUMO_TEST_EXIT || 0)); }, Number(process.env.PABUMO_TEST_DELAY || 0));
} else if (role === "descendant") {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => event("signal", { signal }));
  setInterval(() => {}, 1000);
} else {
  if (process.env.PABUMO_TEST_DESCENDANT === "yes") spawn(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, PABUMO_TEST_ROLE: "descendant", PABUMO_TEST_OWNER: String(process.pid) }, stdio: "ignore" });
  const started = Date.now();
  const server = http.createServer((request, response) => {
    event("request", { url: request.url });
    if (request.url === "/exit") { response.end("exiting"); setTimeout(() => process.exit(17), 10); return; }
    if (Date.now() - started < Number(process.env.PABUMO_TEST_READY_DELAY || 0)) { response.writeHead(503).end("waiting"); return; }
    if (request.url === "/api/session") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(process.env.PABUMO_TEST_INVALID === "yes" ? { invalid: true } : { config: {}, status: { running: false, loggedOn: false }, requests: [], events: [] }));
      event("healthy", { url: request.url });
    } else if (request.url === "/") { response.end("Pabumo fixture"); event("healthy", { url: request.url }); }
    else response.writeHead(404).end();
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {
    event("signal", { signal });
    if (process.env.PABUMO_TEST_IGNORE !== "yes") server.close(() => process.exit(0));
  });
  server.listen(Number(process.env.PABUMO_TEST_PORT), "127.0.0.1", () => event("listening"));
}
