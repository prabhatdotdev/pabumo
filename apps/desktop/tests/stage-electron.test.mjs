import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import plist from "plist";
import { stageMacElectron } from "../scripts/stage-electron.mjs";

test("development staging brands the local bundle and preserves the source and framework links", async (t) => {
  const source = await mkdtemp(path.join(tmpdir(), "pabumo source volume "));
  t.after(() => rm(source, { recursive: true, force: true }));
  const contents = path.join(source, "Electron.app/Contents");
  await mkdir(path.join(contents, "MacOS"), { recursive: true });
  const original = plist.build({
    CFBundleName: "Electron", CFBundleDisplayName: "Electron", CFBundleExecutable: "Electron",
    CFBundleIdentifier: "com.github.Electron", CFBundleIconFile: "electron.icns",
    ElectronAsarIntegrity: { "Resources/default_app.asar": { algorithm: "SHA256", hash: "fixture" } },
  });
  await writeFile(path.join(contents, "Info.plist"), original);
  await mkdir(path.join(contents, "Resources"));
  const icon = path.join(source, "pabumo.icns");
  await writeFile(icon, "branded icon");
  const executable = path.join(contents, "MacOS/Electron");
  await writeFile(executable, "fixture executable", { mode: 0o700 });
  const framework = path.join(contents, "Frameworks/Electron Framework.framework");
  await mkdir(path.join(framework, "Versions/A"), { recursive: true });
  await writeFile(path.join(framework, "Versions/A/Electron Framework"), "fixture framework");
  await symlink("A", path.join(framework, "Versions/Current"));
  await symlink("Versions/Current/Electron Framework", path.join(framework, "Electron Framework"));
  const staged = await stageMacElectron(executable, { name: "Pabumo", appBundleId: "com.insytic.pabumo", icon });
  t.after(() => rm(staged, { recursive: true, force: true }));
  assert.equal(await readlink(path.join(staged, "Electron.app")), "Pabumo.app");
  const stagedContents = path.join(staged, "Pabumo.app/Contents");
  const info = plist.parse(await readFile(path.join(stagedContents, "Info.plist"), "utf8"));
  assert.equal(info.CFBundleName, "Pabumo");
  assert.equal(info.CFBundleDisplayName, "Pabumo");
  assert.equal(info.CFBundleIdentifier, "com.insytic.pabumo.dev");
  assert.equal(info.CFBundleIconFile, "pabumo.icns");
  assert.equal(await readFile(path.join(stagedContents, "Resources", info.CFBundleIconFile), "utf8"), "branded icon");
  assert.equal(info.CFBundleExecutable, "Electron");
  assert.deepEqual(info.ElectronAsarIntegrity, plist.parse(original).ElectronAsarIntegrity);
  assert.equal(await readFile(path.join(contents, "Info.plist"), "utf8"), original);
  const stagedFramework = path.join(staged, "Electron.app/Contents/Frameworks/Electron Framework.framework");
  assert.equal(await readlink(path.join(stagedFramework, "Versions/Current")), "A");
  assert.equal(await readlink(path.join(stagedFramework, "Electron Framework")), "Versions/Current/Electron Framework");
  assert((await realpath(path.join(stagedFramework, "Electron Framework"))).startsWith((await realpath(staged)) + path.sep));
  assert.equal(await readFile(path.join(stagedFramework, "Electron Framework"), "utf8"), "fixture framework");
  assert.equal(await readFile(executable, "utf8"), "fixture executable");
  assert.equal(await readlink(path.join(framework, "Versions/Current")), "A");
});

test("development staging rejects non-bundle paths and incomplete installations before copying", async () => {
  await assert.rejects(stageMacElectron(process.execPath), /macOS Electron application executable/);
  await assert.rejects(stageMacElectron(path.join(tmpdir(), "missing-pabumo-runtime.app/Contents/MacOS/Electron")), /ENOENT/);
});
