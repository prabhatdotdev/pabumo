import assert from "node:assert/strict";
import test from "node:test";
import { elements, loadModule, renderHook } from "./hook-harness.mjs";

const { CollectionsPanel } = loadModule("components/collections-panel.tsx");
const { LibraryError } = loadModule("lib/use-library.ts");
const request = (id, name, msgType) => ({ id, name, msgType, collectionId: "quotes", revision: 1, createdAt: "created", updatedAt: "updated" });
const library = () => ({ collections: [
  { id: "quotes", name: "Pricing", revision: 7, variables: [{ name: "symbol", value: " EUR/USD " }, { name: "quantity", value: "1000.000000001" }], requests: [request("eur", "Euro quote", "R"), request("usd", "Dollar quote", "K")] },
  { id: "orders", name: "Orders", revision: 1, variables: [], requests: [request("order", "New order", "D")] },
  { id: "empty", name: "Empty", revision: 1, variables: [], requests: [] },
] });
const document = () => ({ format: "pabumo-collections", version: 2, collections: [{ name: "  Imported  ", variables: [], requests: [{ name: "Draft", message: { msgType: "R", fields: [{ tag: 131, value: "" }], groups: [] } }] }, { name: "Empty", variables: [], requests: [] }] });
const find = (hook, predicate) => elements(hook.current).find(predicate);
const button = (hook, label) => find(hook, (item) => item.type === "button" && (item.props.children === label || item.props["aria-label"] === label));
const rows = (hook) => elements(hook.current).filter((item) => item.props.className === "saved-request-link");
const text = (value) => typeof value === "string" || typeof value === "number" ? String(value) : Array.isArray(value) ? value.map(text).join("") : value?.props ? text(value.props.children) : "";

function setup(overrides = {}) {
  const calls = [], dialogs = [], loads = [];
  const editor = { working: false, draft: { msgType: "R", scope: { id: "open-draft" } }, active: { id: "eur", name: "Open draft" }, openDialog: (dialog) => dialogs.push(dialog) };
  editor.runLibraryAction = async (action) => { if (editor.working) throw new Error("Another editor action is in progress."); editor.working = true; try { return await action(); } finally { editor.working = false; } };
  const client = { library: library(), error: null, async refresh() { calls.push(["refresh"]); return client.library; }, async mutate(...args) { calls.push(args); return { library: client.library, imported: { collections: 2, requests: 1 } }; }, ...overrides };
  const hook = renderHook(() => CollectionsPanel({ client, editor, onLoad: (id) => loads.push(id), onNew: () => calls.push(["new"]) }));
  const native = { opened: 0, closed: 0, showModal() { this.opened++; }, close() { this.closed++; } };
  find(hook, (item) => item.type === "dialog").props.ref.current = native;
  const variablesNative = { ...native, opened: 0, closed: 0 };
  find(hook, (item) => item.props.className === "response-dialog library-dialog collection-variables-dialog").props.ref.current = variablesNative;
  return { hook, client, editor, calls, dialogs, loads, native, variablesNative, search(query) { find(hook, (item) => item.type === "input" && item.props.type === "search").props.onChange({ target: { value: query } }); hook.render(); } };
}

const variablesDialog = (hook) => find(hook, (item) => item.props.className === "response-dialog library-dialog collection-variables-dialog");
const variableElements = (hook) => elements(variablesDialog(hook));
const variableButton = (hook, label) => variableElements(hook).find((item) => item.type === "button" && (item.props.children === label || item.props["aria-label"] === label));
const variableInputs = (hook) => variableElements(hook).filter((item) => item.type === "input");
const submitVariables = (hook) => variableElements(hook).find((item) => item.type === "form").props.onSubmit({ preventDefault() {} });

async function choose(hook, value = document(), size) {
  const contents = typeof value === "string" ? value : JSON.stringify(value);
  const input = { value: "chosen.json", files: [{ size: size ?? Buffer.byteLength(contents), async text() { return contents; } }] };
  await find(hook, (item) => item.type === "input" && item.props.type === "file").props.onChange({ currentTarget: input });
  hook.render(); assert.equal(input.value, "", "the same file can be selected again explicitly");
}

test("Collection search preserves original deletion totals, selection and guarded load callbacks", () => {
  const ctx = setup(); const { hook, client, editor, dialogs, loads, search } = ctx;
  const original = structuredClone(client.library); const draft = editor.draft;
  try {
    assert.equal(rows(hook).length, 3);
    search("  euRO  "); assert.equal(rows(hook).length, 1); assert.equal(rows(hook)[0].props["aria-current"], "true");
    button(hook, "Delete collection Pricing").props.onClick();
    assert.equal(dialogs[0].collection, client.library.collections[0]);
    assert.equal(dialogs[0].collection.requests.length, 2, "deletion includes hidden requests");
    assert(find(hook, (item) => item.props.className === "collection-count" && item.props.children === 2));
    rows(hook)[0].props.onClick(); assert.deepEqual(loads, ["eur"]);
    search("PRICING"); assert.equal(rows(hook).length, 2, "matching a collection shows all its children");
    search("k"); assert.equal(rows(hook).length, 1);
    search("no match"); assert.equal(rows(hook).length, 0); assert(text(hook.current).includes("No saved requests match this search."));
    assert.equal(editor.active.id, "eur"); assert.equal(editor.draft, draft);
    search("EMPTY"); assert(text(hook.current).includes("No saved requests"));
    search(" "); assert.equal(rows(hook).length, 3);
    client.library.collections[1].requests.push(request("later", "Euro order", "D")); search("euro"); assert.equal(rows(hook).length, 2);
    assert.deepEqual(client.library.collections.slice(0, 1), original.collections.slice(0, 1));
  } finally { hook.unmount(); }
});

test("Import previews exact names and totals before one confirmed mutation, preserving the current draft", async () => {
  const { hook, editor, calls, native, loads, dialogs } = setup(); const draft = editor.draft; const active = editor.active;
  try {
    await choose(hook);
    assert.equal(native.opened, 1); assert.deepEqual(calls, []);
    const preview = find(hook, (item) => item.props.className === "import-preview-list");
    assert(text(preview).includes("  Imported  ")); assert(text(preview).includes("1 request")); assert(text(preview).includes("0 requests"));
    assert(text(find(hook, (item) => item.props.className === "form-note import-summary")).includes("2 collections and 1 request"));
    button(hook, "Import").props.onClick(); button(hook, "Import").props.onClick(); await hook.flush();
    assert.deepEqual(calls, [["/collections/import", "POST", document()]], "a double click cannot submit a second import");
    assert.equal(native.closed, 1); assert(text(hook.current).includes("Imported 2 collections and 1 request as new copies."));
    assert.equal(editor.draft, draft); assert.equal(editor.active, active); assert.deepEqual(loads, []); assert.deepEqual(dialogs, []);
  } finally { hook.unmount(); }
});

test("Invalid or oversized files never open previews or reach the mutation API", async () => {
  const { hook, calls, native } = setup();
  try {
    await choose(hook, "{broken}"); assert.equal(native.opened, 0); assert(text(hook.current).includes("could not be read as JSON"));
    const unknown = document(); unknown.collections[0].id = "metadata";
    await choose(hook, unknown); assert.equal(native.opened, 0); assert(text(hook.current).includes("unknown properties"));
    for (const changes of [{ version: 1 }, { format: "other-collections" }]) {
      await choose(hook, { ...document(), ...changes });
      assert.equal(native.opened, 0); assert(text(hook.current).includes("format pabumo-collections and version 2"));
    }
    const missingVariables = document(); delete missingVariables.collections[1].variables;
    await choose(hook, missingVariables); assert.equal(native.opened, 0); assert(text(hook.current).includes("unknown properties"));
    await choose(hook, document(), 64 * 1024 * 1024 + 1); assert.equal(native.opened, 0); assert(text(hook.current).includes("64 MiB"));
    assert.deepEqual(calls, []);
  } finally { hook.unmount(); }
});

test("Rejected imports are not retried; uncertain outcomes refresh and require checking before another attempt", async () => {
  const ctx = setup(); const { hook, client, calls, native } = ctx;
  try {
    client.mutate = async (...args) => { calls.push(args); throw new LibraryError("Library limit exceeded", 409); };
    await choose(hook); button(hook, "Import").props.onClick(); await hook.flush();
    assert.equal(calls.length, 1); assert(text(hook.current).includes("Library limit exceeded")); assert.equal(native.closed, 0);
    assert.equal(button(hook, "Import").props.disabled, false, "a definite rejection allows a new explicit confirmation");
    client.mutate = async (...args) => { calls.push(args); throw new LibraryError("The response was lost", 503); };
    button(hook, "Import").props.onClick(); await hook.flush();
    assert.equal(calls.length, 3); assert.deepEqual(calls[2], ["refresh"]);
    assert(text(hook.current).includes("The import outcome is uncertain. The library was refreshed."));
    assert.equal(button(hook, "Import").props.disabled, true);
    button(hook, "Import").props.onClick(); await hook.flush(); assert.equal(calls.length, 3, "uncertain imports never retry the pending document");
    button(hook, "Close and check collections").props.onClick(); hook.render(); assert.equal(native.closed, 1);
    assert(text(hook.current).includes("another import may create additional copies"));
    client.mutate = async (...args) => { calls.push(args); throw new TypeError("Connection lost"); };
    client.refresh = async () => { calls.push(["failed refresh"]); return undefined; };
    await choose(hook); button(hook, "Import").props.onClick(); await hook.flush();
    assert(text(hook.current).includes("The library could not be refreshed.")); assert.equal(button(hook, "Import").props.disabled, true);
  } finally { hook.unmount(); }
});

test("Variables use the original filtered collection, retain exact strings and stable rows, and cancel without mutation", async () => {
  const { hook, client, editor, calls, variablesNative, search } = setup(); const draft = editor.draft;
  try {
    const original = structuredClone(client.library);
    search("euro"); button(hook, "Variables for collection Pricing").props.onClick(); hook.render();
    assert.equal(variablesNative.opened, 1);
    assert(text(variablesDialog(hook)).includes("saved locally and included in exports"));
    const firstId = variableInputs(hook)[0].props.id;
    assert.equal(variableInputs(hook)[1].props.value, " EUR/USD ");
    variableInputs(hook)[1].props.onChange({ target: { value: " GBP/USD " } }); hook.render();
    assert.equal(variableInputs(hook)[0].props.id, firstId);
    variableButton(hook, "Remove variable 2").props.onClick(); hook.render();
    assert.equal(variableInputs(hook).length, 2);
    variableButton(hook, "Cancel").props.onClick(); hook.render();
    assert.equal(variablesNative.closed, 1); assert.deepEqual(calls, []);
    assert.deepEqual(client.library, original); assert.equal(editor.draft, draft);
    button(hook, "Variables for collection Pricing").props.onClick(); hook.render();
    variableInputs(hook)[1].props.onChange({ target: { value: "" } }); hook.render();
    await submitVariables(hook); hook.render();
    assert.deepEqual(calls, [["/collections/quotes", "PUT", { expectedRevision: 7, variables: [{ name: "symbol", value: "" }, { name: "quantity", value: "1000.000000001" }] }]]);
    assert.equal(variablesNative.closed, 2); assert.equal(editor.draft, draft);
  } finally { hook.unmount(); }
});

test("Variables reject duplicate names, enforce the row limit, and block editor actions during saving", async () => {
  const { hook, client, editor, calls } = setup();
  try {
    client.library.collections[2].variables = Array.from({ length: 100 }, (_, i) => ({ name: `value${i}`, value: "" }));
    button(hook, "Variables for collection Empty").props.onClick(); hook.render();
    assert.equal(variableButton(hook, "Add variable").props.disabled, true);
    variableInputs(hook)[2].props.onChange({ target: { value: "value0" } }); hook.render();
    await submitVariables(hook); hook.render();
    assert.equal(calls.length, 0); assert(text(variablesDialog(hook)).includes("duplicated"));
    variableInputs(hook)[2].props.onChange({ target: { value: "value1" } }); hook.render();
    let release;
    client.mutate = async (...args) => { calls.push(args); return await new Promise((resolve) => { release = resolve; }); };
    const pending = submitVariables(hook); hook.render();
    assert.equal(editor.working, true);
    assert.equal(variableElements(hook).find((item) => item.type === "fieldset").props.disabled, true);
    assert.equal(button(hook, "Variables for collection Pricing").props.disabled, true);
    await submitVariables(hook); assert.equal(calls.length, 1, "a second save cannot duplicate the mutation");
    release({ library: client.library }); await pending; hook.render();
    assert.equal(editor.working, false);
  } finally { hook.unmount(); }
});

test("Variable revision conflicts preserve edits and require explicit reload or cancel before another save", async () => {
  const { hook, client, calls } = setup();
  try {
    button(hook, "Variables for collection Pricing").props.onClick(); hook.render();
    variableInputs(hook)[1].props.onChange({ target: { value: "MY EDIT" } }); hook.render();
    const next = library(); next.collections[0].revision = 9; next.collections[0].variables = [{ name: "symbol", value: "LATEST" }];
    client.refresh = async () => { calls.push(["refresh"]); client.library = next; return next; };
    client.mutate = async (...args) => { calls.push(args); throw new LibraryError("The collection changed", 409); };
    await submitVariables(hook); hook.render();
    assert.equal(variableInputs(hook)[1].props.value, "MY EDIT");
    assert.equal(variableButton(hook, "Save").props.disabled, true);
    await submitVariables(hook); assert.equal(calls.length, 2);
    variableButton(hook, "Reload variables").props.onClick(); await hook.flush();
    assert.equal(variableInputs(hook)[1].props.value, "LATEST");
    assert.equal(variableButton(hook, "Save").props.disabled, false);
    client.mutate = async (...args) => { calls.push(args); return { library: client.library }; };
    await submitVariables(hook); hook.render();
    assert.deepEqual(calls.at(-1), ["/collections/quotes", "PUT", { expectedRevision: 9, variables: [{ name: "symbol", value: "LATEST" }] }]);
  } finally { hook.unmount(); }
});

test("Version 2 import previews variable counts and passes templates unchanged after confirmation", async () => {
  const { hook, calls } = setup();
  try {
    const value = document(); value.collections.forEach((collection) => { collection.variables = [{ name: "symbol", value: "EUR/USD" }]; });
    value.collections[0].requests[0].message.fields[0] = { tag: 131, value: "RFQ-{{symbol}}", template: true };
    await choose(hook, value);
    assert(text(find(hook, (item) => item.props.className === "import-preview-list")).includes("1 variable"));
    button(hook, "Import").props.onClick(); await hook.flush();
    assert.deepEqual(calls, [["/collections/import", "POST", value]]);
  } finally { hook.unmount(); }
});
