import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { engineAddress } from "./pabumo.mjs";

const fixture = fileURLToPath(new URL("./test-fixtures/worker.mjs", import.meta.url));
const wrapper = fileURLToPath(new URL("./test-fixtures/launcher.mjs", import.meta.url));
const launcher = fileURLToPath(new URL("./pabumo.mjs", import.meta.url));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("engine origins remain loopback-only and invalid settings never echo credentials", () => {
  assert.deepEqual(engineAddress(), { port: 8080, url: "http://127.0.0.1:8080" });
  assert.deepEqual(engineAddress("http://localhost:8081/"), { port: 8081, url: "http://127.0.0.1:8081" });
  for (const value of ["top-secret", "http://user:top-secret@localhost:8080", "https://localhost:8080", "http://example.com:8080", "http://127.0.0.1:3000", "http://localhost:8080/path", "http://localhost:8080/?secret=top-secret", "http://localhost:8080/#top-secret", "http://localhost:65536"]) {
    assert.throws(() => engineAddress(value), (error) => /loopback HTTP origin/.test(error.message) && !error.message.includes("top-secret"));
  }
});

test("manual engine startup selects JAVA_HOME and preserves cwd, arguments, environment and failures", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pabumo-manual-engine-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const engineDir = path.join(directory, "services/fix-engine"), pathBin = path.join(directory, "path-bin"), jdkDir = path.join(directory, "JDK with spaces");
  mkdirSync(engineDir, { recursive: true }); mkdirSync(pathBin); mkdirSync(path.join(jdkDir, "bin"), { recursive: true });
  const executable = (name, exitVariable) => `#!/bin/sh\nprintf '%s\\n' '${name}' "$PWD" "$PABUMO_TEST_MARKER" "$@"\nexit "$${exitVariable}"\n`;
  writeFileSync(path.join(engineDir, "mvnw"), executable("maven", "PABUMO_TEST_MAVEN_EXIT"), { mode: 0o755 });
  writeFileSync(path.join(pathBin, "java"), executable("path-java", "PABUMO_TEST_JAVA_EXIT"), { mode: 0o755 });
  writeFileSync(path.join(jdkDir, "bin/java"), executable("home-java", "PABUMO_TEST_JAVA_EXIT"), { mode: 0o755 });
  const script = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.engine;
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "pabumo-manual-engine-test", private: true, scripts: { engine: script } }));
  const environment = { ...process.env, PATH: `${pathBin}${path.delimiter}${process.env.PATH}`, npm_config_script_shell: "/bin/sh", PABUMO_TEST_MARKER: "preserved", PABUMO_TEST_MAVEN_EXIT: "0", PABUMO_TEST_JAVA_EXIT: "0" };
  delete environment.JAVA_HOME;
  const cases = [
    ["unset", {}, "path-java", 0],
    ["empty", { JAVA_HOME: "" }, "path-java", 0],
    ["spaces", { JAVA_HOME: jdkDir }, "home-java", 0],
    ["trailing slash", { JAVA_HOME: `${jdkDir}/` }, "home-java", 0],
    ["runtime failure", { JAVA_HOME: jdkDir, PABUMO_TEST_JAVA_EXIT: "37" }, "home-java", 37],
    ["build failure", { JAVA_HOME: jdkDir, PABUMO_TEST_MAVEN_EXIT: "7" }, null, 7],
  ];
  for (const [name, changes, java, code] of cases) {
    const result = spawnSync("npm", ["run", "--silent", "engine"], { cwd: directory, env: { ...environment, ...changes }, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, code, `${name}: ${result.stdout}${result.stderr}`);
    const expected = ["maven", realpathSync(engineDir), "preserved", "-q", "-DskipTests", "package"];
    if (java) expected.push(java, realpathSync(engineDir), "preserved", "-jar", "target/pabumo-engine-0.1.0.jar");
    assert.deepEqual(result.stdout.trim().split("\n"), expected, name);
  }
});

test("CLI invocation through a symbolic link loads production env precedence and redacts inherited credentials", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pabumo-cli-test-"));
  const project = path.join(directory, "project"), alias = path.join(directory, "alias");
  mkdirSync(path.join(project, "scripts"), { recursive: true });
  mkdirSync(path.join(project, "apps/web"), { recursive: true });
  copyFileSync(launcher, path.join(project, "scripts/pabumo.mjs"));
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(project, "node_modules"), "dir");
  symlinkSync(project, alias, "dir");
  const occupied = await listen();
  const port = occupied.address().port;
  writeFileSync(path.join(project, "apps/web/.env.production"), "PABUMO_ENGINE_URL=https://example.com:8080\n");
  writeFileSync(path.join(project, "apps/web/.env.local"), `PABUMO_ENGINE_URL=http://localhost:${port}\n`);
  t.after(async () => { await new Promise((resolve) => occupied.close(resolve)); rmSync(directory, { recursive: true, force: true }); });
  const environment = { ...process.env };
  delete environment.PABUMO_ENGINE_URL;
  delete environment.__NEXT_PROCESSED_ENV;
  async function cli(env) {
    const child = spawn(process.execPath, [path.join(alias, "scripts/pabumo.mjs")], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", result;
    child.stdout.on("data", (data) => { output += data; }); child.stderr.on("data", (data) => { output += data; });
    child.once("close", (code, signal) => { result = { code, signal }; });
    t.after(() => { if (!result) { try { process.kill(child.pid, "SIGKILL"); } catch {} } });
    await waitFor(() => result, `CLI did not exit:\n${output}`);
    return { ...result, output };
  }
  const fromFiles = await cli(environment);
  assert.equal(fromFiles.code, 1, fromFiles.output);
  assert(fromFiles.output.includes(`Cannot reserve 127.0.0.1:${port}`), ".env.local must override invalid .env.production and the linked CLI must execute main");
  assert(!fromFiles.output.includes("Building Java engine"), "port checks must precede builds");
  const inherited = await cli({ ...environment, PABUMO_ENGINE_URL: "http://top-user:cli-password-secret@localhost:8080" });
  assert.equal(inherited.code, 1, inherited.output);
  assert.match(inherited.output, /loopback HTTP origin/);
  assert(!inherited.output.includes("cli-password-secret") && !inherited.output.includes("top-user"));
  assert(!inherited.output.includes("Building Java engine") && !inherited.output.includes("Cannot reserve"), "invalid inherited settings must override file settings and fail before port checks or builds");
  const inheritedServer = await listen();
  t.after(() => new Promise((resolve) => inheritedServer.close(resolve)));
  const inheritedPort = inheritedServer.address().port;
  const configured = await cli({ ...environment, PABUMO_ENGINE_URL: `http://localhost:${inheritedPort}` });
  assert.equal(configured.code, 1, configured.output);
  assert(configured.output.includes(`Cannot reserve 127.0.0.1:${inheritedPort}`), "the inherited variable must override .env.local");
  for (const value of ["", "http://top-user:canonical-password-secret@localhost:8080"]) {
    const invalid = await cli({ ...environment, PABUMO_ENGINE_URL: value });
    assert.equal(invalid.code, 1, invalid.output);
    assert.match(invalid.output, /PABUMO_ENGINE_URL.*loopback HTTP origin/);
    assert(!invalid.output.includes("canonical-password-secret") && !invalid.output.includes("top-user"));
    assert(!invalid.output.includes("Cannot reserve") && !invalid.output.includes("Building Java engine"), "an invalid or empty inherited value must fail before port checks or builds");
  }
});

async function listen(port = 0) {
  const server = http.createServer((_, response) => response.end("existing process"));
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  return server;
}
async function ports() {
  const first = await listen(), second = await listen();
  const result = [first.address().port, second.address().port];
  await Promise.all([new Promise((resolve) => first.close(resolve)), new Promise((resolve) => second.close(resolve))]);
  return result;
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux" && readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.startsWith("Z")) return false;
    return true;
  } catch (error) { return error.code === "EPERM"; }
}
async function waitFor(predicate, message, timeout = 4000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { if (await predicate()) return; await delay(20); }
  assert.fail(message);
}

async function launch(t, change = (options) => options, pair) {
  const directory = mkdtempSync(path.join(tmpdir(), "pabumo-launcher-test-"));
  const eventFile = path.join(directory, "events.jsonl"); writeFileSync(eventFile, "");
  const [enginePort, webPort] = pair || await ports();
  const command = (role, port, extras = {}) => ({ name: role, command: process.execPath, args: [fixture], cwd: directory, env: { PABUMO_TEST_ROLE: role, PABUMO_TEST_EVENTS: eventFile, PABUMO_TEST_PORT: String(port || 0), ...extras } });
  const options = change({ builds: [command("build")], engine: command("engine", enginePort), web: command("web", webPort), enginePort, webPort, engineReadyMs: 500, webReadyMs: 500, shutdownMs: 200, eventFile });
  const optionsFile = path.join(directory, "options.json"); writeFileSync(optionsFile, JSON.stringify(options));
  const child = spawn(process.execPath, [wrapper, optionsFile], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", exit;
  child.stdout.on("data", (data) => { output += data; }); child.stderr.on("data", (data) => { output += data; });
  const finished = new Promise((resolve) => child.once("exit", (code, signal) => { exit = { code, signal }; resolve(exit); }));
  const events = () => readFileSync(eventFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const signal = (name) => { try { process.kill(child.pid, name); } catch (error) { if (error.code !== "ESRCH") throw error; } };
  t.after(async () => {
    if (!exit) signal("SIGTERM");
    await Promise.race([finished, delay(2000)]);
    if (!exit) signal("SIGKILL");
    for (const worker of events().filter((item) => item.name === "started" && item.role !== "launcher")) {
      if (!alive(worker.pid)) continue;
      try { process.kill(worker.role === "descendant" ? worker.pid : -worker.pid, "SIGKILL"); } catch {}
    }
    await Promise.race([finished, delay(1000)]);
    rmSync(directory, { recursive: true, force: true });
  });
  return { child, options, events, signal, get output() { return output; }, async finish() { await waitFor(() => exit, `Launcher failed to exit:\n${output}`); return finished; }, async ready() { await waitFor(() => events().some((item) => item.role === "web" && item.name === "healthy" && item.url === "/api/session"), `Services did not become ready:\n${output}`); }, async clean() { await waitFor(() => events().filter((item) => item.name === "started" && item.role !== "launcher").every((item) => !alive(item.pid)), `Owned processes survived shutdown:\n${JSON.stringify(events())}`); } };
}

test("build failures stop before services and missing executables fail cleanly", async (t) => {
  const build = await launch(t, (options) => { options.builds[0].env.PABUMO_TEST_EXIT = "7"; return options; });
  assert.equal((await build.finish()).code, 1); await build.clean();
  assert(!build.events().some((item) => ["engine", "web"].includes(item.role)));
  const missing = await launch(t, (options) => { options.engine.command = path.join(tmpdir(), "pabumo-command-that-does-not-exist"); return options; });
  assert.equal((await missing.finish()).code, 1); await missing.clean();
  assert(!missing.events().some((item) => item.role === "web"));
});

test("invalid engine readiness and unavailable web readiness time out and clean up", async (t) => {
  const engine = await launch(t, (options) => { options.engine.env.PABUMO_TEST_INVALID = "yes"; return options; });
  assert.equal((await engine.finish()).code, 1); await engine.clean();
  assert(!engine.events().some((item) => item.role === "web"), "a 200 response with invalid session data is not readiness");
  for (const invalid of [{ PABUMO_TEST_READY_DELAY: "99999" }, { PABUMO_TEST_INVALID: "yes" }]) {
    const web = await launch(t, (options) => { Object.assign(options.web.env, invalid); return options; });
    assert.equal((await web.finish()).code, 1); await web.clean();
    assert(web.events().some((item) => item.role === "engine" && item.name === "healthy"));
  }
});

test("occupied ports reject launch before builds and leave the existing server alone", async (t) => {
  const occupied = await listen(); t.after(() => new Promise((resolve) => occupied.close(resolve)));
  const pair = await ports(); pair[1] = occupied.address().port;
  const run = await launch(t, undefined, pair);
  assert.equal((await run.finish()).code, 1);
  assert(!run.events().some((item) => item.role === "build"));
  assert.equal(await (await fetch(`http://127.0.0.1:${pair[1]}/`)).text(), "existing process");
});

test("concurrent launch refuses held ports while the first launcher is building", async (t) => {
  const pair = await ports();
  const first = await launch(t, (options) => { options.builds[0].env.PABUMO_TEST_DELAY = "1200"; return options; }, pair);
  await waitFor(() => first.events().some((item) => item.role === "build" && item.name === "started"), "First build did not start");
  const second = await launch(t, undefined, pair);
  assert.equal((await second.finish()).code, 1);
  assert(!second.events().some((item) => item.role === "build"));
  first.signal("SIGINT");
  assert.equal((await first.finish()).code, 130); await first.clean();
  assert(!first.events().some((item) => ["engine", "web"].includes(item.role)), "interrupted builds must not start services");
});

test("holding connections to reserved ports cannot block readiness or shutdown", async (t) => {
  const run = await launch(t, (options) => { options.builds[0].env.PABUMO_TEST_DELAY = "250"; return options; });
  await waitFor(() => run.events().some((item) => item.role === "build" && item.name === "started"), "Build did not start");
  for (const port of [run.options.enginePort, run.options.webPort]) {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.on("error", () => {}); t.after(() => socket.destroy());
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  }
  await run.ready(); run.signal("SIGTERM");
  assert.equal((await run.finish()).code, 143, run.output); await run.clean();
});

test("SIGINT during a build terminates the builder and releases both reserved ports", async (t) => {
  const run = await launch(t, (options) => { options.builds[0].env.PABUMO_TEST_DELAY = "99999"; return options; });
  await waitFor(() => run.events().some((item) => item.role === "build" && item.name === "started"), "Build did not start");
  run.signal("SIGINT");
  assert.equal((await run.finish()).code, 130, run.output); await run.clean();
  assert(!run.events().some((item) => ["engine", "web"].includes(item.role)));
  for (const port of [run.options.enginePort, run.options.webPort]) {
    const rebound = await listen(port); t.after(() => new Promise((resolve) => rebound.close(resolve)));
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "existing process");
  }
});

test("services start after builds and engine readiness; an unexpected service exit stops its peer", async (t) => {
  const run = await launch(t, (options) => {
    options.builds[0].env.PABUMO_TEST_STAGE = "engine";
    options.builds.push({ ...options.builds[0], env: { ...options.builds[0].env, PABUMO_TEST_STAGE: "web" } });
    options.engine.env.PABUMO_TEST_READY_DELAY = "100";
    return options;
  });
  await run.ready();
  const events = run.events();
  assert(events.findIndex((item) => item.role === "build" && item.stage === "engine" && item.name === "finished") < events.findIndex((item) => item.role === "build" && item.stage === "web" && item.name === "started"));
  assert(events.findIndex((item) => item.role === "build" && item.name === "finished") < events.findIndex((item) => item.role === "engine" && item.name === "started"));
  assert(events.findIndex((item) => item.role === "engine" && item.name === "healthy") < events.findIndex((item) => item.role === "web" && item.name === "started"));
  await fetch(`http://127.0.0.1:${run.options.webPort}/exit`);
  assert.equal((await run.finish()).code, 1); await run.clean();
  assert(run.events().some((item) => item.role === "engine" && item.name === "signal"));
});

test("SIGINT and repeated signals clean up ignored-signal descendants with a forced fallback", async (t) => {
  const run = await launch(t, (options) => { options.engine.env.PABUMO_TEST_DESCENDANT = "yes"; options.web.env.PABUMO_TEST_IGNORE = "yes"; return options; });
  await run.ready();
  await waitFor(() => run.events().some((item) => item.role === "descendant" && item.name === "started"), "Descendant did not start");
  run.signal("SIGINT"); await delay(30); run.signal("SIGINT");
  assert.equal((await run.finish()).code, 130, `${run.output}\n${JSON.stringify(run.events())}`); await run.clean();
  assert(run.events().some((item) => item.role === "descendant" && item.name === "signal"), "descendants must receive shutdown before forced termination");
  assert(run.events().some((item) => item.role === "web" && item.name === "signal"));
  assert.match(run.output, /Forcing engine to stop/);
  assert.match(run.output, /Forcing web to stop/);
});

test("SIGTERM and SIGHUP retain their conventional exit codes and stop both services", async (t) => {
  for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129]]) {
    const run = await launch(t); await run.ready(); run.signal(signal);
    assert.equal((await run.finish()).code, code); await run.clean();
    assert(run.events().some((item) => item.role === "engine" && item.name === "signal"));
    assert(run.events().some((item) => item.role === "web" && item.name === "signal"));
  }
});

test("desktop readiness runs after valid services and callback failures stop both owned services", async (t) => {
  const run = await launch(t, (options) => ({ ...options, builds: [], readyFailure: true }));
  assert.equal((await run.finish()).code, 1, run.output);
  await run.clean();
  const events = run.events();
  const ready = events.findIndex((item) => item.role === "launcher" && item.name === "ready");
  assert(ready > events.findIndex((item) => item.role === "web" && item.name === "healthy" && item.url === "/api/session"));
  assert(!events.some((item) => item.role === "build"), "packaged startup must not build");
  assert.match(run.output, /Desktop window failed to open/);
});

test("shutdown stops owned services while the desktop window is still loading", async (t) => {
  for (const trigger of ["quit", "web-exit"]) {
    const run = await launch(t, (options) => ({ ...options, builds: [], holdWindowLoad: true }));
    await waitFor(() => run.events().some((item) => item.name === "ready"), "Window load did not start");
    if (trigger === "quit") run.signal("SIGTERM");
    else await fetch(`http://127.0.0.1:${run.options.webPort}/exit`);
    assert.equal((await run.finish()).code, trigger === "quit" ? 143 : 1, run.output);
    await run.clean();
    assert(run.events().some((item) => item.name === "window-load-aborted"));
  }
});
