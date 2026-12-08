import assert from "node:assert/strict";
import test from "node:test";
import { loadModule, renderHook } from "./hook-harness.mjs";

const { useConsole, CommandError } = loadModule("lib/use-console.ts");
const { useResultsPane } = loadModule("components/request-history.tsx");
const initial = { config: { host: "Local" }, activeProfile: { id: "local", name: "Local", revision: 1 }, status: { running: false }, requests: [], events: [] };
const later = { ...initial, config: { host: "UAT" }, activeProfile: { id: "uat", name: "UAT", revision: 2 } };
function environment(fetch) {
  const previous = { fetch: globalThis.fetch, EventSource: globalThis.EventSource };
  let stream;
  globalThis.fetch = fetch;
  globalThis.EventSource = class extends EventTarget {
    static CLOSED = 2;
    readyState = 1;
    constructor() { super(); stream = this; }
    close() { this.readyState = 2; }
  };
  const h = renderHook(useConsole);
  return { h, emit: (value) => { stream.dispatchEvent(new MessageEvent("snapshot", { data: JSON.stringify(value) })); h.render(); }, close: () => { h.unmount(); Object.assign(globalThis, previous); } };
}

test("authoritative configuration Reload cannot replace a newer SSE snapshot", async () => {
  let resolve, reads = 0;
  const env = environment(async () => {
    if (++reads === 1) return { ok: true, json: async () => initial };
    return new Promise((done) => { resolve = done; });
  });
  const { h } = env; await h.flush();
  assert.equal(h.current.snapshot.activeProfile.id, "local");
  const loading = h.current.refresh();
  env.emit(later);
  resolve({ ok: true, json: async () => initial });
  const result = await loading; h.render();
  assert.deepEqual(result, later); assert.deepEqual(h.current.snapshot, later);
  env.close();
});

test("profile mutations expose revision status while existing commands retain boolean failures", async () => {
  const env = environment(async (_path, options) => options?.method ? { ok: false, status: 409, json: async () => ({ error: "Stale revision" }) } : { ok: true, json: async () => initial });
  const { h } = env; await h.flush();
  await assert.rejects(h.current.execute("/config-profiles/local", { expectedRevision: 1 }, "PUT"), (failure) => failure instanceof CommandError && failure.status === 409 && /Stale/.test(failure.message));
  h.render(); assert.equal(h.current.busy, null); assert.equal(h.current.snapshot.activeProfile.id, "local");
  assert.equal(await h.current.command("/session/start"), false); h.render(); assert.match(h.current.error, /Stale revision/);
  env.close();
});

test("a successful Send resets history only when it reopens the closed results pane", () => {
  let hasHistory;
  const h = renderHook(() => useResultsPane(hasHistory));
  try {
    hasHistory = true; h.render();
    assert.equal(h.current.pane, "history");
    const original = h.current.historyKey;
    h.current.toggle("history"); h.render();
    h.current.toggle("history"); h.render();
    assert.equal(h.current.historyKey, original, "manually reopening history keeps its inspector");

    const completeSend = h.current.onSent;
    h.current.toggle("history"); h.render();
    assert.equal(h.current.pane, null);
    completeSend(); h.render();
    assert.equal(h.current.pane, "history");
    assert.notEqual(h.current.historyKey, original, "auto-open mounts a fresh history list");

    const reopened = h.current.historyKey;
    completeSend(); h.render();
    assert.equal(h.current.historyKey, reopened, "inspection continues when history is already open");
    h.current.toggle("traffic"); h.render();
    completeSend(); h.render();
    assert.equal(h.current.pane, "traffic");
    assert.equal(h.current.historyKey, reopened);
  } finally { h.unmount(); }
});
