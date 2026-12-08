import { constants } from "node:fs";
import { access, copyFile, cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import plist from "plist";

export async function stageMacElectron(executable, branding) {
  const bundle = path.resolve(path.dirname(executable), "../..");
  if (!bundle.endsWith(".app") || path.relative(bundle, executable) !== "Contents/MacOS/Electron") {
    throw new Error("Expected the macOS Electron application executable.");
  }
  await access(executable, constants.X_OK);
  await access(path.join(bundle, "Contents/Info.plist"), constants.R_OK);
  const directory = await mkdtemp(path.join(tmpdir(), "pabumo-electron-"));
  try {
    // macOS helpers can be denied framework access on external volumes. Keep the runtime on local temporary storage.
    if (!branding.name || branding.name !== path.basename(branding.name)) throw new Error("Invalid macOS app name.");
    const bundleName = `${branding.name}.app`;
    const stagedBundle = path.join(directory, bundleName);
    await cp(bundle, stagedBundle, { recursive: true, verbatimSymlinks: true });

    const contents = path.join(stagedBundle, "Contents");
    const plistPath = path.join(contents, "Info.plist");
    const info = plist.parse(await readFile(plistPath, "utf8"));
    info.CFBundleDisplayName = branding.name;
    info.CFBundleName = branding.name;
    info.CFBundleIdentifier = `${branding.appBundleId}.dev`;
    info.CFBundleIconFile = path.basename(branding.icon);
    await copyFile(branding.icon, path.join(contents, "Resources", info.CFBundleIconFile));
    await writeFile(plistPath, plist.build(info));
    // The npm Electron distribution resolves Electron.app/Contents/MacOS/Electron for source launches.
    if (bundleName !== "Electron.app") await symlink(bundleName, path.join(directory, "Electron.app"));
    return directory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
