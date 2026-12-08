import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import React from "react";

const web = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(path.join(web, "package.json"));
const emitted = mkdtempSync(path.join(tmpdir(), "pabumo-hook-tests-"));
const modules = new Map();
process.on("exit", () => rmSync(emitted, { recursive: true, force: true }));

export function loadModule(source) {
  const compiler = path.join(path.dirname(require.resolve("typescript/package.json")), "bin/tsc");
  execFileSync(process.execPath, [compiler, "--ignoreConfig", "--target", "ES2022", "--module", "commonjs", "--jsx", "react-jsx", "--lib", "ES2022,DOM", "--strict", "--skipLibCheck", "--esModuleInterop", "--rootDir", web, "--outDir", emitted, path.join(web, source)], { stdio: "pipe" });
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    const localRequire = (id) => id.startsWith(".") ? load(path.resolve(path.dirname(filename), `${id}.js`)) : require(id);
    runInThisContext(`(function(exports, require, module) {\n${readFileSync(filename, "utf8")}\n})`, { filename })(module.exports, localRequire, module);
    return module.exports;
  }
  return load(path.join(emitted, source.replace(/\.tsx?$/, ".js")));
}

// Execute the real hook/component with React's dispatcher, without a browser dependency.
export function renderHook(callback) {
  const cells = [];
  let cursor, changed, effects, current;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const dispatcher = {
    useState(initial) {
      const i = cursor++;
      if (!(i in cells)) cells[i] = typeof initial === "function" ? initial() : initial;
      return [cells[i], (value) => { const next = typeof value === "function" ? value(cells[i]) : value; if (!Object.is(next, cells[i])) { cells[i] = next; changed = true; } }];
    },
    useRef(initial) { const i = cursor++; return cells[i] ||= { current: initial }; },
    useEffect(callback, deps) {
      const i = cursor++;
      if (!same(cells[i]?.deps, deps)) effects.push(() => { cells[i]?.cleanup?.(); cells[i] = { deps, cleanup: callback() }; });
    },
    useCallback(callback, deps) { const i = cursor++; if (!same(cells[i]?.deps, deps)) cells[i] = { deps, callback }; return cells[i].callback; },
    useMemo(callback, deps) { const i = cursor++; if (!same(cells[i]?.deps, deps)) cells[i] = { deps, value: callback() }; return cells[i].value; },
  };
  globalThis.window ||= new EventTarget();
  function render() {
    do {
      changed = false; cursor = 0; effects = [];
      const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
      const previous = internals.H;
      internals.H = dispatcher;
      try { current = callback(); } finally { internals.H = previous; }
      for (const effect of effects) effect();
    } while (changed);
    return current;
  }
  render();
  return { get current() { return current; }, render, async flush() { await new Promise(setImmediate); return render(); }, unmount() { for (const cell of cells) cell?.cleanup?.(); } };
}

export function elements(tree) {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(elements);
  return [tree, ...elements(tree.props?.children)];
}
