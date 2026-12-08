const path = require("node:path");
const { rmSync } = require("node:fs");
const { cp, mkdir, mkdtemp } = require("node:fs/promises");
const { execFileSync } = require("node:child_process");

let packageSnapshot;

module.exports = {
  packagerConfig: {
    name: require("./package.json").productName,
    icon: path.join(__dirname, "assets/pabumo.icns"),
    appBundleId: "com.insytic.pabumo",
    appCategoryType: "public.app-category.developer-tools",
    asar: true,
    ignore: /^\/(?!(entry\.mjs$|package\.json$))/,
  },
  hooks: {
    preStart: async ({ packagerConfig }) => {
      if (process.platform !== "darwin") return;
      const electronModule = require.resolve("electron");
      const { stageMacElectron } = await import("./scripts/stage-electron.mjs");
      const directory = await stageMacElectron(require(electronModule), packagerConfig);
      process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
      const { unpackSnapshot } = await import("./scripts/prepare.mjs");
      await unpackSnapshot(path.join(directory, `${packagerConfig.name}.app/Contents/Resources`));
      process.env.ELECTRON_OVERRIDE_DIST_PATH = directory;
      // Forge imports this module after preStart; resolve it again with the staged distribution path.
      delete require.cache[electronModule];
    },
    prePackage: async ({ packagerConfig }, platform, arch) => {
      const name = packagerConfig.name;
      const app = path.join(__dirname, "out", `${name}-${platform}-${arch}`, `${name}.app`);
      const executable = path.join(app, "Contents/MacOS", name);
      if (execFileSync("/bin/ps", ["-axww", "-o", "comm="], { encoding: "utf8" }).split("\n").some((line) => line.trim() === executable)) {
        throw new Error(`Quit ${app} before replacing this packaged app.`);
      }
      const parent = path.join(__dirname, ".bundle");
      await mkdir(parent, { recursive: true });
      packageSnapshot = await mkdtemp(path.join(parent, "package-"));
      process.once("exit", () => rmSync(packageSnapshot, { recursive: true, force: true }));
      const { prepare } = await import("./scripts/prepare.mjs");
      await prepare(packageSnapshot);
      packagerConfig.extraResource = [path.join(packageSnapshot, "backend")];
    },
    packageAfterCopy: async (_config, buildPath) => {
      await cp(path.join(packageSnapshot, "dist"), path.join(buildPath, "dist"), { recursive: true });
    },
  },
  makers: [{ name: "@electron-forge/maker-zip", platforms: ["darwin"] }],
};
