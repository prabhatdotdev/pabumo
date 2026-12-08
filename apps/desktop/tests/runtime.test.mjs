import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { backendOptions, isAppNavigation } from "../src/runtime.ts";

function fixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "pabumo desktop resources "));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of ["java/bin/java", "node/bin/node", "engine/pabumo-engine-0.1.0.jar", "web/apps/web/server.js"]) {
    const target = path.join(directory, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "fixture", { mode: 0o700 });
  }
  return directory;
}

test("desktop commands use private executables, exact paths with spaces and separate persistent storage without build commands", (t) => {
  const resources = fixture(t), userData = path.join(resources, "user data");
  const options = backendOptions(resources, userData, { port: 18080, url: "http://127.0.0.1:18080" });
  assert.deepEqual(options.builds, []);
  assert.equal(options.engine.command, path.join(resources, "java/bin/java"));
  assert.equal(options.web.command, path.join(resources, "node/bin/node"));
  assert.deepEqual(options.engine.args, ["-jar", path.join(resources, "engine/pabumo-engine-0.1.0.jar"), "--data-dir", path.join(userData, "engine-data"), "--port", "18080"]);
  assert.deepEqual(options.web.args, [path.join(resources, "web/apps/web/server.js")]);
  assert.equal(options.engine.cwd, userData);
  assert.equal(options.web.env.HOSTNAME, "127.0.0.1");
  assert.equal(options.web.env.PORT, "3000");
  assert.equal(options.web.env.PABUMO_ENGINE_URL, "http://127.0.0.1:18080");
  assert.equal(options.web.env.NODE_OPTIONS, "");
  assert.equal(options.engine.env.JAVA_TOOL_OPTIONS, "");
});

test("missing or non-executable packaged runtimes fail before any services are started", (t) => {
  const resources = fixture(t);
  const settings = { port: 8080, url: "http://127.0.0.1:8080" };
  assert.throws(() => backendOptions("relative", resources, settings), /absolute/);
  assert.throws(() => backendOptions(resources, "relative", settings), /absolute/);
  chmodSync(path.join(resources, "java/bin/java"), 0o600);
  assert.throws(() => backendOptions(resources, resources, settings), /EACCES/);
  rmSync(path.join(resources, "node/bin/node"));
  chmodSync(path.join(resources, "java/bin/java"), 0o700);
  assert.throws(() => backendOptions(resources, resources, settings), /ENOENT/);
});

test("desktop navigation permits the exact local web origin and rejects remote, executable and credential URLs", () => {
  for (const value of ["http://127.0.0.1:3000/", "http://127.0.0.1:3000/?view=settings#connection"]) assert.equal(isAppNavigation(value), true);
  for (const value of ["https://example.com", "http://127.0.0.1:8080", "http://localhost:3000", "file:///tmp/page.html", "javascript:alert(1)", "http://user:password@127.0.0.1:3000", "invalid"]) assert.equal(isAppNavigation(value), false);
});

