import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export function engineAddress(value = "http://127.0.0.1:8080") {
  let url;
  try { url = new URL(value); } catch { /* Report without echoing possible credentials. */ }
  const port = url ? Number(url.port || 80) : 0;
  if (!url || url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash
    || port < 1 || port > 65535 || port === 3000) {
    throw new Error("PABUMO_ENGINE_URL must be a loopback HTTP origin with a valid engine port distinct from 3000, without credentials, paths, queries or fragments.");
  }
  return { port, url: `http://127.0.0.1:${port}` };
}

function validSnapshot(value) {
  return value && typeof value.config === "object" && value.config !== null
    && typeof value.status?.running === "boolean" && typeof value.status?.loggedOn === "boolean"
    && Array.isArray(value.requests) && Array.isArray(value.events);
}

export async function runLauncher({ builds, engine, web, enginePort, webPort,
  engineReadyMs = 30_000, webReadyMs = 60_000, shutdownMs = 15_000, log = console.log, onReady = async () => {} }) {
  const reservations = new Set();
  const children = new Set();
  const abort = new AbortController();
  let stopped;
  const stopping = new Promise((resolveStop) => { stopped = resolveStop; });
  let exitCode;
  const report = (message) => log(`[pabumo] ${message}`);

  function stop(code, message) {
    if (exitCode !== undefined) return;
    exitCode = code;
    if (message) report(message);
    abort.abort(new Error("Startup cancelled"));
    stopped();
  }
  const handlers = Object.fromEntries(Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })
    .map(([signal, code]) => [signal, () => stop(code, "Stopping services…")]));
  for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);

  function checkStopping() { abort.signal.throwIfAborted(); }

  async function reserve(port) {
    checkStopping();
    const server = createServer((socket) => socket.destroy());
    reservations.add(server);
    await new Promise((accept, reject) => {
      server.once("error", (error) => reject(new Error(`Cannot reserve 127.0.0.1:${port} (${error.code}). Stop the existing service before launching Pabumo.`)));
      server.listen({ host: "127.0.0.1", port, exclusive: true }, accept);
    });
    checkStopping();
    return server;
  }

  async function release(server) {
    if (server.listening) await new Promise((done) => server.close(done));
    reservations.delete(server);
  }

  function start(command, service = false) {
    checkStopping();
    report(command.name);
    const child = spawn(command.command, command.args || [], {
      cwd: command.cwd, env: { ...process.env, ...command.env }, stdio: "inherit", detached: true,
    });
    const record = { child, name: command.name, exited: false };
    children.add(record);
    record.exit = new Promise((done) => {
      function finish(result) {
        if (record.exited) return;
        record.exited = true;
        done(result);
        if (service && exitCode === undefined) stop(1, `${command.name} exited unexpectedly${result.error ? `: ${result.error.message}` : ` (${result.signal || result.code})`}.`);
      }
      child.once("error", (error) => finish({ error }));
      child.once("exit", (code, signal) => finish({ code, signal }));
    });
    return record;
  }

  function groupAlive(record) {
    if (!record.child.pid) return false;
    try { process.kill(-record.child.pid, 0); return true; }
    catch (error) {
      if (error.code === "ESRCH") return false;
      if (error.code === "EPERM") return true;
      throw error;
    }
  }

  function signalGroup(record, signal) {
    if (!record.child.pid) return;
    try { process.kill(-record.child.pid, signal); }
    catch (error) { if (error.code !== "ESRCH") report(`Unable to signal ${record.name}: ${error.message}`); }
  }

  async function closeChildren(records) {
    // Signal both servers before waiting: SSE closes when the Java HTTP server stops.
    for (const record of [...records].reverse()) signalGroup(record, "SIGTERM");
    const deadline = Date.now() + shutdownMs;
    const remaining = () => [...records].filter((record) => !record.exited || groupAlive(record));
    while (remaining().length && Date.now() < deadline) await delay(50);
    const forced = remaining();
    for (const record of forced) {
      report(`Forcing ${record.name} to stop after ${shutdownMs} ms; graceful shutdown did not finish.`);
      signalGroup(record, "SIGKILL");
    }
    const forceDeadline = Date.now() + 2_000;
    while (remaining().length && Date.now() < forceDeadline) await delay(50);
    if (remaining().length) {
      report("Unable to confirm that all owned processes stopped. Check their processes before restarting.");
      stop(1);
      exitCode = 1;
    }
    for (const record of records) children.delete(record);
  }

  async function snapshotAt(url, signal) {
    const response = await fetch(`${url}/api/session`, { signal });
    return response.ok && validSnapshot(await response.json());
  }

  async function ready(name, url, timeout, includePage = false) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      checkStopping();
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(Math.min(1_000, Math.max(1, deadline - Date.now())))]);
      try {
        let pageReady = true;
        if (includePage) {
          const response = await fetch(url, { signal });
          pageReady = response.ok;
          await response.body?.cancel();
        }
        if (pageReady && await snapshotAt(url, signal)) return;
      } catch { checkStopping(); }
      await delay(100, undefined, { signal: abort.signal });
    }
    throw new Error(`${name} did not become ready within ${timeout} ms.`);
  }

  try {
    const engineReservation = await reserve(enginePort);
    const webReservation = await reserve(webPort);
    for (const build of builds) {
      const record = start(build);
      const result = await Promise.race([record.exit, stopping.then(() => { checkStopping(); })]);
      if (result.error || result.code !== 0) throw new Error(`${build.name} failed${result.error ? `: ${result.error.message}` : ` (${result.signal || result.code})`}.`);
      // Retire finished build groups now so their PIDs are never reused at later shutdown.
      await closeChildren([record]);
      checkStopping();
    }
    const engineUrl = `http://127.0.0.1:${enginePort}`;
    const webUrl = `http://127.0.0.1:${webPort}`;
    await release(engineReservation);
    start(engine, true);
    await ready("Java engine", engineUrl, engineReadyMs);
    await release(webReservation);
    start(web, true);
    await ready("Web UI", webUrl, webReadyMs, true);
    checkStopping();
    report(`Ready: ${webUrl} — Ctrl+C stops both services. Start the FIX session in the UI.`);
    await Promise.race([onReady(abort.signal), stopping]);
    await stopping;
  } catch (error) {
    if (exitCode === undefined) stop(1, error.message);
  } finally {
    await Promise.all([...reservations].map(release));
    await closeChildren(children);
    for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler);
  }
  return exitCode ?? 1;
}

async function main() {
  if (!["darwin", "linux"].includes(process.platform)) throw new Error("Pabumo launcher requires macOS or Linux with POSIX process groups and file permissions.");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const webDir = join(root, "apps/web");
  const engineDir = join(root, "services/fix-engine");
  const require = createRequire(import.meta.url);
  let nextDir, loadEnvConfig;
  try {
    nextDir = dirname(require.resolve("next/package.json"));
    ({ loadEnvConfig } = require(require.resolve("@next/env", { paths: [nextDir] })));
  } catch { throw new Error("Next.js dependencies are missing. Run npm install before npm run pabumo."); }
  process.env.NODE_ENV = "production";
  loadEnvConfig(webDir, false);
  const address = engineAddress(process.env.PABUMO_ENGINE_URL);
  const env = { ...process.env, PABUMO_ENGINE_URL: address.url };
  const next = join(nextDir, "dist/bin/next");
  return runLauncher({
    builds: [
      { name: "Building Java engine", command: join(engineDir, "mvnw"), args: ["-q", "-DskipTests", "package"], cwd: engineDir, env },
      { name: "Building production UI", command: process.execPath, args: [next, "build"], cwd: webDir, env },
    ],
    engine: { name: "Starting Java engine", command: process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin/java") : "java",
      args: ["-jar", "target/pabumo-engine-0.1.0.jar", "--port", String(address.port)], cwd: engineDir, env },
    // SSE sockets become idle after shutdown starts; expire them before browser reconnect retries.
    web: { name: "Starting production UI", command: process.execPath, args: [next, "start", "--hostname", "127.0.0.1", "--port", "3000", "--keepAliveTimeout", "1000"], cwd: webDir, env },
    enginePort: address.port, webPort: 3000,
  });
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(`[pabumo] ${error.message}`); process.exitCode = 1; }
}
