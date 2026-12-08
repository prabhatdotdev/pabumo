import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { copyWebResources, publishSnapshot, stageWebSource, unpackSnapshot } from "../scripts/prepare.mjs";

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "pabumo-prepare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function put(directory, name, content) {
  const file = path.join(directory, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

test("desktop web staging preserves the CLI build and retains only its own incremental build cache", async (t) => {
  const dir = await fixture(t), source = path.join(dir, "web"), workspace = path.join(dir, "desktop-web");
  await put(source, ".next/BUILD_ID", "live");
  await put(source, "app/page.tsx", "current");
  await put(workspace, "app/deleted.tsx", "stale");
  await put(workspace, ".next/cache/receipt", "desktop cache");
  await stageWebSource(source, workspace);
  assert.equal(await readFile(path.join(source, ".next/BUILD_ID"), "utf8"), "live");
  assert.equal(await readFile(path.join(workspace, ".next/cache/receipt"), "utf8"), "desktop cache");
  assert.equal(await readFile(path.join(workspace, "app/page.tsx"), "utf8"), "current");
  await assert.rejects(access(path.join(workspace, ".next/BUILD_ID")), { code: "ENOENT" });
  await assert.rejects(access(path.join(workspace, "app/deleted.tsx")), { code: "ENOENT" });
});

test("packaged standalone, public and static assets all exclude nested environment files", async (t) => {
  const dir = await fixture(t), source = path.join(dir, "desktop-web"), dest = path.join(dir, "output");
  const standalone = path.join(source, ".next/standalone");
  await put(standalone, "apps/desktop-web/server.js", "server");
  await put(standalone, "apps/desktop-web/.env.local", "fixture");
  await put(source, "public/art/logo.png", "logo");
  await put(source, "public/art/.env", "fixture");
  await put(source, ".next/static/chunks/page.js", "chunk");
  await put(source, ".next/static/chunks/.env.production", "fixture");
  await copyWebResources(standalone, source, dest);
  const app = path.join(dest, "apps/web");
  for (const [name, value] of [["server.js", "server"], ["public/art/logo.png", "logo"], [".next/static/chunks/page.js", "chunk"]]) {
    assert.equal(await readFile(path.join(app, name), "utf8"), value);
  }
  for (const file of [".env.local", "public/art/.env", ".next/static/chunks/.env.production"]) {
    await assert.rejects(access(path.join(app, file)), { code: "ENOENT" });
  }
});

test("source launches pin a complete generation across later publications and failed preparation", async (t) => {
  const dir = await fixture(t), archive = path.join(dir, "source.tar");
  const input = path.join(dir, "input"), first = path.join(dir, "first"), second = path.join(dir, "second");
  await mkdir(first);
  await mkdir(second);
  await put(input, "dist/main.js", "old code");
  await put(input, "backend/server.js", "old server");
  await put(input, "package.json", "{}");
  await publishSnapshot(input, archive);
  await unpackSnapshot(first, archive);
  await put(input, "dist/main.js", "new code");
  await put(input, "backend/server.js", "new server");
  await publishSnapshot(input, archive);
  await rm(path.join(input, "package.json"));
  await assert.rejects(publishSnapshot(input, archive));
  await unpackSnapshot(second, archive);
  for (const [runtime, value] of [[first, "old"], [second, "new"]]) {
    assert.equal(await readFile(path.join(runtime, "dist/main.js"), "utf8"), value + " code");
    assert.equal(await readFile(path.join(runtime, "backend/server.js"), "utf8"), value + " server");
  }
});
