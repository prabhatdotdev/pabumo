import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

const windows = [];
const errors = [];
export const app = { getAppPath: () => "/Pabumo" };
export const dialog = { showErrorBox: (...args) => errors.push(args) };

export class BrowserWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
  loads = [];
  destroyed = false;
  visible = false;

  constructor() {
    super();
    windows.push(this);
  }
  loadFile(_file, { hash }) {
    const load = Promise.withResolvers();
    this.loads.push({ hash, ...load });
    return load.promise;
  }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return false; }
  show() { this.visible = true; }
  focus() {}
  destroy() {
    this.destroyed = true;
    this.emit("closed");
  }
}

test("closing and reopening Help suppresses interrupted loads and reports a current file error", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "electron") return { url: import.meta.url, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { createHelpMenu } = await import("../src/help.ts");
  const menu = createHelpMenu();
  const open = (label) => menu.submenu.find((item) => item.label === label).click();
  const aborted = Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED", errno: -3 });

  open("Quick Start");
  open("Pabumo User Guide");
  const first = windows[0];
  // Electron can reject loadFile between the close and closed events.
  first.emit("close");
  first.loads[1].reject(aborted);
  await setImmediate();
  assert.deepEqual(errors, []);
  assert.equal(first.isDestroyed(), false);

  open("About Us");
  const second = windows[1];
  assert.equal(second.loads[0].hash, "about-us");
  first.destroy();
  first.loads[0].reject(aborted);
  second.loads[0].resolve();
  await setImmediate();
  assert.equal(second.visible, true);
  assert.deepEqual(errors, []);

  open("What’s New");
  const missingFile = Object.assign(new Error("ERR_FILE_NOT_FOUND (-6)"), { code: "ERR_FILE_NOT_FOUND", errno: -6 });
  second.loads[1].reject(missingFile);
  await setImmediate();
  assert.equal(windows.length, 2);
  assert.equal(second.isDestroyed(), true);
  assert.equal(errors.length, 1);
  assert.match(errors[0][1], /help document/i);
});
