import assert from "node:assert/strict";
import test from "node:test";
import { elements, loadModule, renderHook } from "./hook-harness.mjs";

const { useConfigDraft, configPayload } = loadModule("lib/use-config-draft.ts");
const { useConfigProfiles } = loadModule("lib/use-config-profiles.ts");
const { CommandError } = loadModule("lib/use-console.ts");
const { ConnectionPanel } = loadModule("components/connection-panel.tsx");
const { SettingsPanel } = loadModule("components/settings-panel.tsx");
const { SessionActions } = loadModule("components/session-panel.tsx");
const initial = {
  host: "127.0.0.1", port: 9876, senderCompId: "PABUMO", targetCompId: "COUNTERPARTY",
  onBehalfOfCompId: "", senderSubId: "", targetSubId: "", username: "", heartbeatInterval: 30,
  tlsEnabled: false, tlsTrustStorePath: "", tlsKeyStorePath: "",
  hasPassword: false, hasTrustStorePassword: false, hasKeyStorePassword: false,
};
const a = { id: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", name: "Default", revision: 1 };
const b = { id: "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb", name: "UAT", revision: 1 };
const snapshot = (config = initial, activeProfile = a, running = false) => ({ config, activeProfile, status: { running }, requests: [], events: [] });
const field = (tree, label) => elements(elements(tree).find((item) => item.props?.label === label)).find((item) => item.type === "input");
const form = (tree) => elements(tree).find((item) => item.type === "form");
const change = (tree, label, value) => field(tree, label).props.onChange({ target: { value } });

function profileHarness(execute = async () => { throw new Error("Not expected"); }) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ profiles: [a, b] }) });
  let live = snapshot();
  const h = renderHook(() => useConfigProfiles(live, true, execute, async () => live));
  return { h, set: (next) => { live = next; h.render(); }, close: () => { h.unmount(); globalThis.fetch = originalFetch; } };
}

test("clean drafts follow live profiles; edited profiles are never merged with another browser", () => {
  let config = initial, profile = a;
  const h = renderHook(() => useConfigDraft(config, profile));
  config = { ...initial, port: 1234 }; profile = { ...a, revision: 2 }; h.render();
  assert.equal(h.current.draft.port, 1234);
  h.current.update("host", "local-host"); h.current.secret("password", "memory-only"); h.render();
  config = { ...initial, host: "other-profile", username: "other-user" }; profile = b; h.render();
  assert.equal(h.current.profile.id, a.id);
  assert.equal(h.current.draft.host, "local-host");
  assert.equal(h.current.draft.port, 1234);
  assert.equal(h.current.draft.username, "", "untouched fields are frozen too");
  assert.equal(h.current.secrets.password, "memory-only");
  assert.equal(h.current.conflict, true);
  h.current.reload(); h.render();
  assert.equal(h.current.profile.id, b.id); assert.equal(h.current.draft.username, "other-user");
  assert.deepEqual(h.current.secrets, {}); assert.equal(h.current.dirty, false); assert.equal(h.current.conflict, false);
  h.unmount();
});

test("same-profile revisions conflict with edits; reverting unchanged drafts clears dirty", () => {
  let config = initial, profile = a;
  const h = renderHook(() => useConfigDraft(config, profile));
  h.current.update("onBehalfOfCompId", "Firm.A_01-Route"); h.render(); assert.equal(h.current.dirty, true);
  h.current.update("onBehalfOfCompId", ""); h.render(); assert.equal(h.current.dirty, false);
  h.current.update("host", "edited"); h.render();
  config = { ...initial, port: 1234 }; profile = { ...a, revision: 2 }; h.render();
  assert.equal(h.current.draft.port, initial.port); assert.equal(h.current.conflict, true);
  h.unmount();
});

test("snapshot-first saves clear submitted secrets and preserve later edits", () => {
  for (const laterEdit of [false, true]) {
    let config = initial, profile = a;
    const h = renderHook(() => useConfigDraft(config, profile));
    h.current.update("host", "saved-host"); h.current.secret("password", "submitted-secret"); h.render();
    const submitted = configPayload(h.current.draft, h.current.secrets), accept = h.current.accept;
    if (laterEdit) { h.current.update("host", "later-edit"); h.current.secret("password", "later-secret"); h.render(); }
    config = { ...initial, host: "saved-host", hasPassword: true }; profile = { ...a, revision: 2 }; h.render();
    accept(config, profile, false, submitted); h.render();
    assert.equal(h.current.draft.host, laterEdit ? "later-edit" : "saved-host");
    assert.deepEqual(h.current.secrets, laterEdit ? { password: "later-secret" } : {});
    assert.equal(h.current.dirty, laterEdit); assert.equal(h.current.conflict, false);
    h.unmount();
  }
});

test("delayed save acknowledgements cannot replace a newer selected profile", () => {
  let config = initial, profile = a;
  const h = renderHook(() => useConfigDraft(config, profile));
  h.current.update("host", "local"); h.render(); const accept = h.current.accept;
  config = { ...initial, host: "UAT" }; profile = b; h.render();
  assert.equal(accept({ ...initial, host: "local" }, { ...a, revision: 2 }), false); h.render();
  assert.equal(h.current.draft.host, "local"); assert.equal(h.current.profile.id, a.id); assert.equal(h.current.conflict, true);
  h.unmount();
});

test("both panels use one full profile draft, including literal OnBehalfOf and typed secrets", async () => {
  let payload;
  const ctx = profileHarness(async (path, body, method) => {
    assert.equal(path, `/config-profiles/${a.id}`); assert.equal(method, "PUT"); payload = body;
    const { password, tlsTrustStorePassword, tlsKeyStorePassword, ...config } = body.config;
    return snapshot({ ...initial, ...config, hasPassword: true }, { ...a, revision: 2 });
  });
  const { h } = ctx;
  let connection = ConnectionPanel({ editor: h.current, running: false, busy: false });
  const label = "OnBehalfOfCompID (115, optional)";
  const routing = field(connection, label);
  assert.equal(routing.props.maxLength, 1024); assert.equal(routing.props.pattern, "[A-Za-z0-9_.\\-]+"); assert.equal(routing.props.required, undefined);
  const labels = elements(connection).filter((item) => item.props?.label).map((item) => item.props.label);
  assert.equal(labels[labels.indexOf("TargetCompID") + 1], label);
  change(connection, "Host", "draft-host"); change(connection, label, "Firm.A_01-Route");
  h.current.update("username", "draft-user"); h.current.update("tlsKeyStorePath", "/exact/key.p12"); h.current.secret("password", "explicit-only"); h.render();
  connection = ConnectionPanel({ editor: h.current, running: false, busy: false });
  await form(connection).props.onSubmit({ preventDefault() {} }); h.render();
  assert.equal(payload.expectedRevision, 1); assert.equal(payload.config.host, "draft-host"); assert.equal(payload.config.username, "draft-user");
  assert.equal(payload.config.onBehalfOfCompId, "Firm.A_01-Route"); assert.equal(payload.config.password, "explicit-only");
  assert.equal(payload.config.tlsKeyStorePath, "/exact/key.p12"); assert(!("hasPassword" in payload.config)); assert(!("hasKeyStorePassword" in payload.config));
  assert(!("password" in h.current.draft), "the shared configuration draft contains only nonsecret values");
  assert.deepEqual(h.current.secrets, {}); assert.equal(h.current.dirty, false); ctx.close();
});

test("failed Save in the switch prompt cancels navigation and retains all edits", async () => {
  const calls = [];
  const ctx = profileHarness(async (...args) => { calls.push(args); throw new Error("Disk full"); });
  const { h } = ctx; await h.flush();
  h.current.update("host", "unfinished"); h.current.secret("password", "memory-only"); h.render();
  h.current.select(b.id); h.render(); assert.equal(h.current.guard.id, b.id);
  await h.current.saveGuard(); h.render();
  assert.equal(calls.length, 1); assert.equal(calls[0][0], `/config-profiles/${a.id}`);
  assert.equal(h.current.guard, null); assert.equal(h.current.draft.host, "unfinished"); assert.equal(h.current.secrets.password, "memory-only");
  assert.equal(h.current.profile.id, a.id); assert.match(h.current.error, /Disk full/); ctx.close();
});

test("switch guard supports Cancel, Discard and Save before activating", async () => {
  const calls = [];
  const ctx = profileHarness(async (path, body, method) => {
    calls.push({ path, body, method });
    return path.endsWith("/activate") ? snapshot({ ...initial, host: "UAT" }, b) : snapshot({ ...initial, host: body.config.host }, { ...a, revision: 2 });
  });
  const { h } = ctx; await h.flush();
  h.current.update("host", "unfinished"); h.render(); h.current.select(b.id); h.render();
  h.current.cancelGuard(); h.render(); assert.equal(calls.length, 0); assert.equal(h.current.draft.host, "unfinished");
  h.current.select(b.id); h.render(); await h.current.saveGuard(); h.render();
  assert.equal(calls.length, 2); assert.equal(calls[0].method, "PUT"); assert.equal(calls[1].path, `/config-profiles/${b.id}/activate`);
  assert.equal(calls[1].body.expectedRevision, b.revision); assert.equal(h.current.profile.id, b.id); assert.equal(h.current.dirty, false);
  ctx.set(snapshot({ ...initial, host: "UAT" }, b)); ctx.set(snapshot(initial, a)); h.current.update("host", "discard-me"); h.render(); h.current.select(b.id); h.render();
  await h.current.discardGuard(); h.render(); assert.equal(calls.length, 3); assert.equal(h.current.draft.host, "UAT"); ctx.close();
});

test("Save As creates separate history and never sends remembered password flags", async () => {
  let body;
  const ctx = profileHarness(async (path, next) => { assert.equal(path, "/config-profiles"); body = next; return snapshot(initial, b); });
  const { h } = ctx; ctx.set(snapshot({ ...initial, hasPassword: true, hasTrustStorePassword: true, hasKeyStorePassword: true }));
  h.current.open("saveAs"); h.render(); await h.current.submit("UAT", ""); h.render();
  assert.equal(body.name, "UAT"); assert(!("password" in body.config)); assert(!("hasPassword" in body.config)); assert(!("tlsTrustStorePassword" in body.config)); assert(!("tlsKeyStorePassword" in body.config));
  assert.equal(h.current.profile.id, b.id); assert.match(h.current.notice, /separate sequence history/); ctx.close();
});

test("revision conflicts retain secrets and block Save and Start until Reload or Save As", async () => {
  const ctx = profileHarness(async () => { throw new CommandError("Stale revision", 409); });
  const { h } = ctx; h.current.update("host", "local"); h.current.secret("password", "secret"); h.render();
  assert.equal(await h.current.save(), false); h.render(); assert.equal(h.current.conflict, true);
  assert.equal(h.current.draft.host, "local"); assert.equal(h.current.secrets.password, "secret");
  const controls = SessionActions({ status: { running: false }, busy: false, command: async () => true, startBlocked: h.current.conflict });
  assert.equal(elements(controls).find((item) => item.type === "button").props.disabled, true);
  h.current.open("saveAs"); h.render(); assert.equal(h.current.dialog, "saveAs");
  await h.current.reload(); h.render(); assert.equal(h.current.conflict, false); assert.equal(h.current.dirty, false); assert.deepEqual(h.current.secrets, {}); ctx.close();
});

test("inactive rename and deletion use revisions; active deletion is refused without sending", async () => {
  const calls = [];
  const ctx = profileHarness(async (...args) => { calls.push(args); return snapshot(); });
  const { h } = ctx; await h.flush();
  h.current.open("rename"); h.render(); await h.current.submit("Renamed", b.id); h.render();
  assert.deepEqual(calls[0], [`/config-profiles/${b.id}`, { expectedRevision: 1, name: "Renamed" }, "PUT"]);
  h.current.open("delete"); h.render(); await h.current.submit("", a.id); h.render(); assert.equal(calls.length, 1); assert.match(h.current.error, /Switch away/);
  await h.current.submit("", b.id); h.render(); assert.deepEqual(calls[1], [`/config-profiles/${b.id}`, { expectedRevision: 1 }, "DELETE"]); ctx.close();
});

test("running sessions lock profile selection, mutation and both editor fieldsets", async () => {
  let calls = 0;
  const ctx = profileHarness(async () => { calls++; return snapshot(); });
  const { h } = ctx; await h.flush(); ctx.set(snapshot(initial, a, true));
  h.current.select(b.id); h.current.open("saveAs"); assert.equal(await h.current.save(), false); h.render();
  assert.equal(h.current.guard, null); assert.equal(h.current.dialog, null); assert.equal(calls, 0);
  const connection = ConnectionPanel({ editor: h.current, running: true, busy: false });
  assert.equal(elements(connection).find((item) => item.type === "fieldset").props.disabled, true);
  const settings = renderHook(() => SettingsPanel({ config: initial, editor: h.current, running: true, busy: false, command: async () => true }));
  assert.equal(elements(settings.current).find((item) => item.type === "fieldset").props.disabled, true);
  const content = JSON.stringify(elements(settings.current).map((item) => item.props?.children).filter((item) => typeof item === "string"));
  assert.match(content, /selected configuration/); settings.unmount(); ctx.close();
});

test("Reload fetches the active profile when the event stream is stale and failed reload retains edits", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ profiles: [a, b] }) });
  let backend = snapshot({ ...initial, host: "authoritative-UAT" }, b), unavailable = true;
  const h = renderHook(() => useConfigProfiles(snapshot(), false, async () => { throw new Error("Unexpected mutation"); }, async () => {
    if (unavailable) throw new Error("Offline");
    return backend;
  }));
  h.current.update("host", "unsaved"); h.current.secret("password", "memory-only"); h.render();
  await h.current.reload(); h.render(); assert.equal(h.current.draft.host, "unsaved"); assert.equal(h.current.secrets.password, "memory-only");
  unavailable = false; await h.current.reload(); h.render();
  assert.equal(h.current.profile.id, b.id); assert.equal(h.current.draft.host, "authoritative-UAT"); assert.equal(h.current.dirty, false); assert.equal(h.current.conflict, false); assert.deepEqual(h.current.secrets, {});
  h.unmount(); globalThis.fetch = original;
});

test("sequence reset pins the confirmed profile and revision even if another browser switches", async () => {
  let config = initial, editor = { draft: initial, profile: a, activeId: a.id, activeName: a.name, activeRevision: a.revision, dirty: false, secrets: {}, working: false, conflict: false }, submitted;
  const h = renderHook(() => SettingsPanel({ config, editor, running: false, busy: false, command: async (path, body) => { assert.equal(path, "/session/reset"); submitted = body; return false; } }));
  const buttons = () => elements(h.current).filter((item) => item.type === "button");
  const reset = buttons().find((item) => Array.isArray(item.props.children) && item.props.children.includes("Reset sequences"));
  reset.props.onClick(); h.render();
  config = { ...initial, senderCompId: "OTHER", targetCompId: "OTHER-PEER" }; editor = { ...editor, draft: config, profile: b, activeId: b.id, activeName: b.name, activeRevision: b.revision }; h.render();
  await buttons().find((item) => item.props.children === "Confirm reset").props.onClick(); h.render();
  assert.deepEqual(submitted, { confirmed: true, expectedProfileId: a.id, expectedRevision: a.revision });
  const description = elements(h.current).find((item) => item.props?.id === "reset-description");
  assert.match(JSON.stringify(description), /Default/); assert.match(JSON.stringify(description), /PABUMO/); assert.doesNotMatch(JSON.stringify(description), /OTHER/);
  assert(elements(h.current).some((item) => item.props?.role === "alert"), "failed reset stays visible with its pinned target");
  editor = { ...editor, conflict: true }; h.render();
  assert.equal(buttons().find((item) => item.props.children === "Confirm reset").props.disabled, true);
  h.unmount();
});
