import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createReadStream, createWriteStream } from "node:fs";
import { access, cp, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve, basename, relative } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { buildHelp } from "./build-help.mjs";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(desktop, "../..");
const sourceArchive = join(desktop, ".bundle", "source.tar");
const webBuild = join(root, "apps/.pabumo-desktop-web");
const cache = join(root, ".cache/desktop-runtimes");

async function run(command, args, cwd = root, environment = {}) {
  await new Promise((accept, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...environment } });
    child.once("error", reject);
    child.once("exit", (code, signal) => code === 0 ? accept() : reject(new Error(`${basename(command)} failed (${signal || code}).`)));
  });
}

export async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function runtimeArchive(runtime, staging) {
  await mkdir(cache, { recursive: true });
  const archive = join(cache, runtime.file);
  try { await access(archive); }
  catch {
    console.log(`Downloading pinned runtime: ${runtime.file}`);
    const response = await fetch(runtime.url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body) throw new Error(`Runtime download failed: HTTP ${response.status}.`);
    const temporary = join(staging, runtime.file);
    try {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: "wx" }));
      if (await sha256(temporary) !== runtime.sha256) throw new Error(`Runtime checksum mismatch: ${runtime.file}.`);
      await rename(temporary, archive);
    } finally { await rm(temporary, { force: true }); }
  }
  if (await sha256(archive) !== runtime.sha256) throw new Error(`Cached runtime checksum mismatch: ${runtime.file}. Remove that cache file and retry.`);
  return archive;
}

export function includeWebResource(source) {
  return !basename(source).startsWith(".env");
}

async function copyWebLicenses(directory, standalone) {
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.some((entry) => entry.name === "package.json")) {
    const original = join(root, relative(standalone, directory));
    for (const entry of await readdir(original, { withFileTypes: true })) {
      if (/^(licen[cs]e|notice|copying|copyright)/i.test(entry.name)) {
        await cp(join(original, entry.name), join(directory, entry.name), { recursive: true, dereference: true });
      }
    }
  }
  for (const entry of entries) if (entry.isDirectory()) await copyWebLicenses(join(directory, entry.name), standalone);
}

// Preserve the isolated Next build cache across retries without retaining deleted source files.
export async function stageWebSource(source, workspace) {
  await mkdir(workspace, { recursive: true });
  for (const name of await readdir(workspace)) {
    if (name !== ".next") await rm(join(workspace, name), { recursive: true, force: true });
  }
  await cp(source, workspace, {
    recursive: true,
    filter: (source) => ![".next", "node_modules", "tsconfig.tsbuildinfo"].includes(basename(source)) && includeWebResource(source),
  });
}

export async function copyWebResources(standalone, source, destination) {
  const copy = (from, to) => cp(from, to, { recursive: true, dereference: true, filter: includeWebResource });
  await copy(standalone, destination);
  const app = join(destination, "apps/web");
  await rename(join(destination, "apps", basename(source)), app);
  await copy(join(source, "public"), join(app, "public"));
  await copy(join(source, ".next/static"), join(app, ".next/static"));
}

async function assemble(snapshot) {
  const bundle = join(snapshot, "backend");
  const runtimes = JSON.parse(await readFile(join(desktop, "runtimes.json"), "utf8"));
  if (process.platform !== runtimes.platform || process.arch !== runtimes.arch) throw new Error("The desktop pilot currently packages only macOS arm64 on a matching build host.");
  // Do not overwrite a JAR currently used by a local engine; assemble the same source in a disposable build directory.
  await mkdir(cache, { recursive: true });
  const staging = await mkdtemp(join(cache, "build-"));
  try {
    await cp(join(root, "services/fix-engine"), join(staging, "engine"), {
      recursive: true,
      filter: (source) => !["target", "engine-data"].includes(basename(source)) && includeWebResource(source),
    });
    await run(join(staging, "engine/mvnw"), ["-q", "-DskipTests", "package"], join(staging, "engine"));
    await stageWebSource(join(root, "apps/web"), webBuild);
    await run(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "build"], webBuild, { PABUMO_DESKTOP_BUILD: "1" });
    const dist = join(snapshot, "dist");
    await run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(desktop, "tsconfig.json"), "--outDir", dist]);
    await buildHelp(root, join(dist, "help"));
    await copyFile(join(root, "scripts/pabumo.mjs"), join(dist, "launcher.mjs"));
    await copyFile(join(desktop, "package.json"), join(snapshot, "package.json"));
    await mkdir(join(bundle, "engine"), { recursive: true });
    await copyFile(join(staging, "engine/target/pabumo-engine-0.1.0.jar"), join(bundle, "engine/pabumo-engine-0.1.0.jar"));
    const standalone = join(webBuild, ".next/standalone");
    await copyWebLicenses(standalone, standalone);
    await copyWebResources(standalone, webBuild, join(bundle, "web"));
    for (const name of ["node", "java"]) {
      const archive = await runtimeArchive(runtimes[name], staging);
      const extracted = join(staging, name);
      await mkdir(extracted);
      await run("/usr/bin/tar", ["-xzf", archive, "-C", extracted]);
      await cp(join(extracted, runtimes[name].home), join(bundle, name), { recursive: true, dereference: true });
    }
    await mkdir(join(bundle, "licenses"));
    for (const name of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) await copyFile(join(root, name), join(bundle, "licenses", name));
    await cp(join(root, "licenses"), join(bundle, "licenses/upstream"), { recursive: true });
    const electron = createRequire(import.meta.url)("electron");
    const electronDistribution = resolve(dirname(electron), "../../..");
    for (const name of ["LICENSE", "LICENSES.chromium.html"]) {
      await copyFile(join(electronDistribution, name), join(bundle, "licenses", `electron-${name}`));
    }
    await copyFile(join(desktop, "runtimes.json"), join(bundle, "runtimes.json"));
    console.log(`Desktop resources prepared: ${bundle}`);
  } finally { await rm(staging, { recursive: true, force: true }); }
}

// lockf releases ownership on exit, including after a failed or interrupted build.
export async function prepare(snapshot) {
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Desktop builds require macOS arm64.");
  await mkdir(cache, { recursive: true });
  await run("/usr/bin/lockf", ["-k", join(cache, "build.lock"), process.execPath, fileURLToPath(import.meta.url), "--assemble", snapshot]);
}

export async function publishSnapshot(snapshot, archive) {
  await mkdir(dirname(archive), { recursive: true });
  const scratch = await mkdtemp(join(dirname(archive), ".publish-"));
  try {
    const temporary = join(scratch, "source.tar");
    await run("/usr/bin/tar", ["-cf", temporary, "-C", snapshot, "backend", "dist", "package.json"]);
    await rename(temporary, archive);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export function unpackSnapshot(destination, archive = sourceArchive) {
  return run("/usr/bin/tar", ["-xf", archive, "-C", destination]);
}

async function prepareSource() {
  await mkdir(cache, { recursive: true });
  const snapshot = await mkdtemp(join(cache, "source-"));
  try {
    await prepare(snapshot);
    await publishSnapshot(snapshot, sourceArchive);
    console.log(`Source runtime prepared: ${sourceArchive}`);
  } finally { await rm(snapshot, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--assemble") await assemble(process.argv[3]);
  else await prepareSource();
}
