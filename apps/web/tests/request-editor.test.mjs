import assert from "node:assert/strict";
import test from "node:test";
import { elements, loadModule, renderHook } from "./hook-harness.mjs";

const { useRequestEditor } = loadModule("lib/use-request-editor.ts");
const { LibraryError, useLibrary } = loadModule("lib/use-library.ts");
const { LibraryDialogs } = loadModule("components/library-dialogs.tsx");
const { MessagePanel, focusValidationIssue } = loadModule("components/message-panel.tsx");
const { CollectionsPanel } = loadModule("components/collections-panel.tsx");
const originalFetch = globalThis.fetch;
test.beforeEach(() => { globalThis.fetch = async () => Response.json({ valid: true }); });
test.afterEach(() => { globalThis.fetch = originalFetch; });
const field = (tag, name, type = "STRING") => ({ tag, name, type, values: [], editable: true, sensitive: false });
const dictionary = {
  version: "FIX.4.4", components: {},
  fields: Object.fromEntries([field(131, "QuoteReqID"), field(146, "NoRelatedSym", "NUMINGROUP"), field(55, "Symbol"), field(537, "QuoteType", "INT")].map((item) => [item.tag, item])),
  messages: [{ msgType: "R", name: "QuoteRequest", members: [
    { kind: "field", tag: 131, required: true },
    { kind: "group", tag: 146, required: true, delimiterTag: 55, members: [{ kind: "field", tag: 55, required: true }, { kind: "field", tag: 537, required: false }] },
  ] }],
};
const saved = (id, revision = 1) => ({ id, collectionId: "c", name: id, msgType: "R", revision, createdAt: "created", updatedAt: "updated", message: { msgType: "R", fields: [{ tag: 131, value: "" }], groups: [{ tag: 146, entries: [{ fields: [{ tag: 55, value: id }], groups: [] }] }] } });
const library = (requests, revision = 1) => ({ collections: [{ id: "c", name: "Collection", revision, createdAt: "created", updatedAt: "updated", requests }] });
const values = { name: "Typed name", collectionId: "c", newCollectionName: "" };

function templateSymbol(draft, value = "{{symbol}}") {
  return { ...draft.scope, groups: draft.scope.groups.map((group) => ({ ...group, entries: group.entries.map((entry) => ({ ...entry, fields: entry.fields.map((field) => field.tag === 55 ? { ...field, value, template: true } : field) })) })) };
}

async function loadMovedRequest(summaryRevision = 1, destinationPresent = true) {
  const request = { ...saved("A", 2), collectionId: "destination" };
  request.message.groups[0].entries[0].fields[0] = { tag: 55, value: "  {{symbol}}  ", template: true };
  const { message, ...summary } = saved("A", summaryRevision);
  let published = { collections: [
    { ...library([summary]).collections[0], variables: [{ name: "symbol", value: "GBP/USD" }] },
    ...(destinationPresent ? [{ ...library([]).collections[0], id: "destination", name: "Destination", variables: [{ name: "symbol", value: "EUR/USD" }] }] : []),
  ] };
  const reads = [], validated = [], sent = [], saves = [];
  let acknowledgedSends = 0;
  let validationResponse = async () => Response.json({ valid: true });
  globalThis.fetch = async (path, options = {}) => {
    if (path === "/api/collections") return Response.json(published);
    if (path === "/api/saved-requests/A" && !options.method) { reads.push(path); return Response.json(request); }
    if (path === "/api/saved-requests/A" && options.method === "PUT") { saves.push(JSON.parse(options.body)); return Response.json({ error: "This request changed. Reload before saving." }, { status: 409 }); }
    if (path === "/api/messages/validate") { validated.push(JSON.parse(options.body)); return validationResponse(); }
    assert.fail(`Unexpected request ${path}`);
  };
  const command = async (path, payload) => { assert.equal(path, "/messages"); sent.push(payload); return true; };
  const hook = renderHook(() => {
    const client = useLibrary(true), editor = useRequestEditor(dictionary, client, "A:loggedOn");
    return { client, editor, rail: CollectionsPanel({ client, editor, onLoad: (id) => editor.requestLoad(id), onNew: editor.requestNew }), panel: MessagePanel({ dictionary, enabled: true, busy: false, command, editor, onSent: () => { acknowledgedSends++; } }) };
  });
  await hook.flush();
  elements(hook.current.rail).find((node) => node.props?.className === "saved-request-link").props.onClick();
  await hook.flush();
  return { hook, request, reads, validated, sent, saves, getAcknowledgedSends: () => acknowledgedSends, async refresh(next) { published = next; await hook.current.client.refresh(); hook.render(); }, respondWith(handler) { validationResponse = handler; } };
}

test("fresh request reads use loaded collection context until membership catches up to their revision", async () => {
  for (const summaryRevision of [1, 2, 3]) {
    const { hook, request, reads, validated, sent, saves, getAcknowledgedSends } = await loadMovedRequest(summaryRevision);
    try {
      const editor = hook.current.editor;
      const expectedCollection = summaryRevision < request.revision ? "destination" : "c";
      const expectedValue = expectedCollection === "destination" ? "  EUR/USD  " : "  GBP/USD  ";
      assert.deepEqual(reads, ["/api/saved-requests/A"]);
      assert.equal(editor.active.collectionId, "destination"); assert.equal(editor.active.revision, 2);
      assert.equal(editor.variableCollectionId, expectedCollection);
      const draft = editor.draft;
      assert.equal(editor.dirty, false);
      await editor.validate(); hook.render();
      await elements(hook.current.panel).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} }); hook.render();
      assert.equal(getAcknowledgedSends(), 1);
      assert.equal(validated.length, 2); assert.deepEqual(sent, [validated[1]]);
      assert.equal(validated[0].groups[0].entries[0].fields[0].value, expectedValue);
      assert.deepEqual(validated[0], validated[1]);
      assert.equal(hook.current.editor.draft, draft); assert.equal(hook.current.editor.dirty, false);
      assert.equal(draft.scope.groups[0].entries[0].fields[0].value, "  {{symbol}}  ");
      hook.current.editor.changeScope(templateSymbol(draft, "EDITED-{{symbol}}")); hook.render();
      const edited = hook.current.editor.draft;
      hook.current.editor.save(); await hook.flush();
      assert.equal(saves[0].expectedRevision, 2); assert.equal(saves[0].message.groups[0].entries[0].fields[0].template, true);
      assert.equal(hook.current.editor.conflict, "content"); assert.equal(hook.current.editor.draft, edited);
      assert.equal(hook.current.editor.active.revision, 2); assert.equal(hook.current.editor.dirty, true);
      hook.current.editor.requestReset(); hook.render();
      assert.equal(hook.current.editor.guard.label, "Reset this draft");
      hook.current.editor.cancelGuard(); hook.render(); assert.equal(hook.current.editor.draft, edited);
    } finally { hook.unmount(); }
  }
});

test("unavailable fresh-read destinations never fall back to older source variables", async () => {
  const { hook, request, validated, sent, refresh } = await loadMovedRequest(1, false);
  try {
    const draft = hook.current.editor.draft;
    assert.equal(hook.current.editor.active.revision, 2); assert.equal(hook.current.editor.variableCollectionId, "");
    assert.deepEqual(hook.current.editor.variables, []);
    await hook.current.editor.validate(); hook.render();
    assert.equal(hook.current.editor.validation.issue.tag, 55);
    assert.deepEqual(hook.current.editor.validation.issue.scope, [{ groupTag: 146, entryIndex: 0 }]);
    assert.match(hook.current.editor.validation.issue.message, /not defined/); assert.deepEqual(validated, []); assert.deepEqual(sent, []);
    await refresh({ collections: [{ ...library([request], 2).collections[0], id: "destination", variables: [{ name: "symbol", value: "EUR/USD" }] }] });
    assert.equal(hook.current.editor.variableCollectionId, "destination"); assert.equal(hook.current.editor.validation, null);
    assert.equal(hook.current.editor.draft, draft); assert.equal(hook.current.editor.dirty, false);
    await hook.current.editor.validate(); hook.render(); assert.equal(hook.current.editor.validation.valid, true);
    assert.equal(validated[0].groups[0].entries[0].fields[0].value, "  EUR/USD  ");
  } finally { hook.unmount(); }
});

test("deleting a fresh-read request preserves its loaded parent context until that collection disappears", async () => {
  for (const deleteParent of [false, true]) {
    const { hook, refresh } = await loadMovedRequest();
    try {
      const draft = hook.current.editor.draft;
      const collections = hook.current.client.library.collections.map((collection) => ({ ...collection, revision: 2, requests: [] }));
      await refresh({ collections: deleteParent ? collections.filter((collection) => collection.id !== "destination") : collections });
      assert.equal(hook.current.editor.active, null); assert.equal(hook.current.editor.draft, draft); assert.equal(hook.current.editor.dirty, true);
      assert.equal(hook.current.editor.variableCollectionId, deleteParent ? "" : "destination");
      assert.deepEqual(hook.current.editor.variables, deleteParent ? [] : [{ name: "symbol", value: "EUR/USD" }]);
    } finally { hook.unmount(); }
  }
});

test("later fresh-read membership and collection changes discard in-flight preflight", async () => {
  for (const movedAgain of [false, true]) {
    const { hook, request, validated, sent, refresh, respondWith } = await loadMovedRequest();
    try {
      let finish;
      respondWith(() => new Promise((resolve) => { finish = resolve; }));
      const draft = hook.current.editor.draft;
      const pending = elements(hook.current.panel).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} }); hook.render();
      assert.equal(validated[0].groups[0].entries[0].fields[0].value, "  EUR/USD  ");
      await refresh({ collections: hook.current.client.library.collections.map((collection) => ({ ...collection, revision: 2, requests: collection.id === (movedAgain ? "c" : "destination") ? [{ ...request, revision: movedAgain ? 3 : 2, collectionId: collection.id }] : [] })) });
      finish(Response.json({ valid: true })); await pending; hook.render();
      assert.deepEqual(sent, []); assert.equal(hook.current.editor.validation, null); assert.equal(hook.current.editor.working, false);
      assert.equal(hook.current.editor.variableCollectionId, movedAgain ? "c" : "destination");
      assert.equal(hook.current.editor.active.revision, 2); assert.equal(hook.current.editor.draft, draft); assert.equal(hook.current.editor.dirty, false);
    } finally { hook.unmount(); }
  }
});

test("template Send validates and sends the identical literal payload without modifying the draft", async () => {
  const { hook, client } = await setup();
  client.library = { collections: [{ ...client.library.collections[0], variables: [{ name: "symbol", value: "EUR/USD" }], revision: 2 }] }; hook.render();
  hook.current.changeScope(templateSymbol(hook.current.draft)); hook.render();
  const submitted = hook.current.draft, bodies = [];
  globalThis.fetch = async (path, options) => { bodies.push(JSON.parse(options.body)); return Response.json({ valid: true }); };
  await hook.current.send(async (path, payload) => { assert.equal(path, "/messages"); bodies.push(payload); return true; }); hook.render();
  assert.deepEqual(bodies[0], bodies[1]);
  assert.deepEqual(bodies[0].groups[0].entries[0].fields.find((field) => field.tag === 55), { tag: 55, value: "EUR/USD" });
  assert.equal(hook.current.draft, submitted);
  assert.equal(submitted.scope.groups[0].entries[0].fields.find((field) => field.tag === 55).value, "{{symbol}}");
  assert.equal(hook.current.sent, true);
  client.library = { collections: [{ ...client.library.collections[0], revision: 3 }] }; hook.render();
  assert.equal(hook.current.validation, null); assert.equal(hook.current.sent, false);
  hook.unmount();
});

test("missing and malformed variables are located inline before any engine call", async () => {
  const { hook } = await setup();
  globalThis.fetch = async () => { assert.fail("resolution failures must not reach the engine"); };
  for (const value of ["{{missing}}", "{{unfinished"]) {
    hook.current.changeScope(templateSymbol(hook.current.draft, value)); hook.render();
    await hook.current.send(async () => { assert.fail("invalid templates must not send"); }); hook.render();
    assert.equal(hook.current.validation.valid, false);
    assert.equal(hook.current.validation.issue.tag, 55);
    assert.deepEqual(hook.current.validation.issue.scope, [{ groupTag: 146, entryIndex: 0 }]);
    assert.equal(hook.current.working, false);
  }
  hook.unmount();
});

test("observed collection edits and moves discard delayed variable validation and sends", async () => {
  for (const moved of [false, true]) {
    const { hook, client } = await setup();
    client.library = { collections: [{ ...client.library.collections[0], variables: [{ name: "symbol", value: "EUR/USD" }] }] }; hook.render();
    hook.current.changeScope(templateSymbol(hook.current.draft)); hook.render();
    let finish;
    globalThis.fetch = () => new Promise((resolve) => { finish = resolve; });
    const pending = hook.current.send(async () => { assert.fail("changed collection context must not send"); }); hook.render();
    client.library = { collections: [{ ...client.library.collections[0], id: moved ? "other" : "c", revision: 2, variables: [{ name: "symbol", value: "GBP/USD" }] }] }; hook.render();
    finish(Response.json({ valid: true })); await pending; hook.render();
    assert.equal(hook.current.validation, null); assert.equal(hook.current.sent, false); assert.equal(hook.current.working, false);
    assert.equal(hook.current.variableCollectionId, moved ? "other" : "c");
    hook.unmount();
  }
});

test("new drafts retain collection context, selection leaves contents unchanged, and deletion clears context", async () => {
  const { hook, client } = await setup();
  hook.current.requestNew(); await hook.flush();
  assert.equal(hook.current.active, null); assert.equal(hook.current.variableCollectionId, "c");
  const draft = hook.current.draft, dirty = hook.current.dirty;
  hook.current.changeVariableCollection(""); hook.render();
  assert.equal(hook.current.variableCollectionId, ""); assert.equal(hook.current.draft, draft); assert.equal(hook.current.dirty, dirty);
  hook.current.changeVariableCollection("c"); hook.render();
  client.library = { collections: [] }; hook.render();
  assert.equal(hook.current.variableCollectionId, ""); assert.equal(hook.current.draft, draft);
  hook.unmount();
});

test("variable management locks all editor actions synchronously and releases on failures", async () => {
  const { hook } = await setup();
  let finish;
  const pending = hook.current.runLibraryAction(() => new Promise((resolve) => { finish = resolve; }));
  const draft = hook.current.draft;
  hook.current.changeScope(templateSymbol(draft)); hook.current.requestNew(); hook.current.changeVariableCollection("");
  await hook.current.validate(); hook.render();
  assert.equal(hook.current.draft, draft); assert.equal(hook.current.working, true); assert.equal(hook.current.variableCollectionId, "c");
  await assert.rejects(hook.current.runLibraryAction(async () => {}), /Wait/);
  finish("saved"); assert.equal(await pending, "saved"); hook.render();
  await assert.rejects(hook.current.runLibraryAction(async () => { throw new Error("failed"); }), /failed/); hook.render();
  assert.equal(hook.current.working, false);
  hook.unmount();
});

test("deleting an observed moved request retains its destination context, while deleting that collection clears it", async () => {
  for (const deleteCollection of [false, true]) {
    const { hook, client } = await setup();
    const draft = hook.current.draft;
    const original = { ...client.library.collections[0], requests: [] };
    const destination = { ...original, id: "destination", name: "Destination", requests: [{ ...saved("A", 2), collectionId: "destination" }], variables: [{ name: "symbol", value: "GBP/USD" }] };
    client.library = { collections: [original, destination] }; hook.render();
    assert.equal(hook.current.variableCollectionId, "destination");
    assert.equal(hook.current.active.revision, 1, "metadata must not advance stale content revisions");
    client.library = { collections: deleteCollection ? [original] : [original, { ...destination, requests: [] }] }; hook.render();
    assert.equal(hook.current.active, null);
    assert.equal(hook.current.variableCollectionId, deleteCollection ? "" : "destination");
    assert.equal(hook.current.draft, draft);
    hook.unmount();
  }
});

for (const deleting of ["former collection", "current collection", "request"]) {
  for (const edited of [false, true]) {
    test(`deleting the ${deleting} after a request moves preserves the ${edited ? "edited" : "clean"} draft and correct membership`, async (t) => {
      const source = saved("A");
      source.message.groups[0].entries[0].fields[0] = { tag: 55, value: "{{symbol}}", template: true };
      const { hook, client, calls, setServer } = await setup([source, saved("B")]);
      t.after(() => hook.unmount());
      const original = { ...client.library.collections[0], revision: 2, requests: [saved("B")] };
      const request = { ...source, collectionId: "destination", revision: 2 };
      const destination = { ...original, id: "destination", name: "Destination", requests: [request], variables: [{ name: "symbol", value: "GBP/USD" }] };
      client.library = { collections: [original, destination] }; setServer(client.library); hook.render();
      if (edited) { hook.current.changeScope(templateSymbol(hook.current.draft, "  RFQ-{{symbol}}-1000.000000001  ")); hook.render(); }
      const draft = hook.current.draft, snapshot = structuredClone(draft), active = hook.current.active, notice = hook.current.notice;
      assert.equal(hook.current.dirty, edited);
      assert.equal(active.revision, 1, "observed moves must not advance the loaded content revision");
      client.mutate = async (path, method, body) => {
        calls.push({ path, method, body });
        if (method === "PUT") throw new LibraryError("This request changed. Reload before saving.", 409);
        assert.equal(method, "DELETE"); assert.equal(body.expectedRevision, 2);
        client.library = { collections: deleting === "former collection" ? [destination] : deleting === "current collection" ? [original] : [original, { ...destination, revision: 3, requests: [] }] };
        setServer(client.library);
        return { library: client.library };
      };
      const collection = deleting === "former collection" ? original : destination;
      hook.current.openDialog(deleting === "request" ? { kind: "deleteRequest", request } : { kind: "deleteCollection", collection }); hook.render();
      await hook.current.submitDialog(values); hook.render();
      assert.equal(calls[0].path, deleting === "request" ? "/saved-requests/A" : `/collections/${collection.id}`);
      assert.equal(hook.current.draft, draft); assert.deepEqual(hook.current.draft, snapshot);
      assert.equal(hook.current.conflict, null); assert.equal(hook.current.working, false); assert.equal(hook.current.dialog, null);
      if (deleting === "former collection") {
        assert.equal(hook.current.active, active); assert.equal(hook.current.dirty, edited); assert.equal(hook.current.notice, notice);
        assert.equal(hook.current.variableCollectionId, "destination"); assert.deepEqual(hook.current.variables, destination.variables);
        hook.current.save(); await hook.flush();
        assert.equal(calls[1].path, "/saved-requests/A"); assert.equal(calls[1].method, "PUT"); assert.equal(calls[1].body.expectedRevision, 1);
        assert.equal(hook.current.conflict, "content"); assert.equal(hook.current.active, active);
        assert.equal(hook.current.draft, draft); assert.deepEqual(hook.current.draft, snapshot); assert.equal(hook.current.dirty, edited);
        assert.equal(hook.current.variableCollectionId, "destination"); assert.deepEqual(hook.current.variables, destination.variables);
      } else {
        assert.equal(hook.current.active, null); assert.equal(hook.current.dirty, true);
        assert.equal(hook.current.variableCollectionId, deleting === "request" ? "destination" : "");
        assert.deepEqual(hook.current.variables, deleting === "request" ? destination.variables : []);
        assert.match(hook.current.notice, /remains as an unsaved draft/);
      }
    });
  }
}

async function setup(initial = [saved("A"), saved("B")], session = () => "") {
  let server = library(initial);
  const calls = [];
  const client = {
    library: server, error: null,
    async refresh() { client.library = server; return server; },
    async read(id) { return structuredClone(server.collections.flatMap((collection) => collection.requests).find((request) => request.id === id)); },
    async mutate(path, method, body) {
      calls.push({ path, method, body });
      const id = path.split("/").at(-1);
      const collection = server.collections.find((item) => item.id === id);
      const request = server.collections.flatMap((item) => item.requests).find((item) => item.id === id);
      const target = path.startsWith("/collections/") ? collection : request;
      if (body.expectedRevision !== target?.revision) throw new LibraryError("This item changed. Refresh and try again.", 409);
      if (method === "DELETE") {
        server = collection ? { collections: [] } : library(server.collections[0].requests.filter((item) => item.id !== id), server.collections[0].revision + 1);
      } else if (collection) {
        server = { collections: [{ ...collection, name: body.name, revision: collection.revision + 1 }] };
      } else {
        const updated = { ...request, ...body, revision: request.revision + 1 };
        delete updated.expectedRevision;
        server = library(server.collections[0].requests.map((item) => item.id === id ? updated : item), server.collections[0].revision + 1);
      }
      client.library = server;
      return { library: server, savedRequest: server.collections.flatMap((item) => item.requests).find((item) => item.id === id) };
    },
  };
  const hook = renderHook(() => useRequestEditor(dictionary, client, session()));
  hook.current.requestLoad("A");
  await hook.flush();
  return { hook, client, calls, setServer(next) { server = next; } };
}

function formFor(hook, client) {
  return renderHook(() => {
    const element = elements(LibraryDialogs({ client, editor: hook.current })).find((item) => typeof item.type === "function");
    return element.type(element.props);
  });
}

test("metadata conflicts refresh B without exposing recovery for active A or losing typed fields", async () => {
  const { hook, client, calls, setServer } = await setup();
  hook.current.openDialog({ kind: "request", request: client.library.collections[0].requests[1], duplicate: false });
  hook.render();
  const form = formFor(hook, client);
  elements(form.current).find((item) => item.type === "input").props.onChange({ target: { value: "My edited B" } });
  form.render();
  setServer(library([saved("A"), { ...saved("B", 2), name: "External B" }], 2));
  await elements(form.current).find((item) => item.type === "form").props.onSubmit({ preventDefault() {} });
  hook.render(); form.render();
  assert.equal(hook.current.conflict, "metadata");
  assert(!elements(form.current).some((item) => item.props?.children === "Reload saved request" || item.props?.children === "Save as…"));
  await elements(form.current).find((item) => item.props?.children === "Refresh library").props.onClick();
  await hook.flush(); form.render();
  assert.equal(hook.current.dialog.request.id, "B");
  assert.equal(hook.current.dialog.request.revision, 2);
  assert.equal(hook.current.active.id, "A");
  assert.equal(elements(form.current).find((item) => item.type === "input").props.value, "My edited B");
  assert.equal(calls.length, 1, "refresh must not retry a mutation");
  await elements(form.current).find((item) => item.type === "form").props.onSubmit({ preventDefault() {} });
  hook.render();
  assert.equal(calls[1].path, "/saved-requests/B");
  assert.equal(calls[1].body.expectedRevision, 2);
  assert.equal(calls[1].body.name, "My edited B");
  assert.equal(hook.current.active.id, "A");
  form.unmount(); hook.unmount();
});

test("refreshing a delete conflict shows the new count and waits for confirmation", async () => {
  const { hook, client, calls, setServer } = await setup([saved("A")]);
  const draft = hook.current.draft;
  hook.current.openDialog({ kind: "deleteCollection", collection: client.library.collections[0] }); hook.render();
  const form = formFor(hook, client);
  setServer(library([saved("A"), saved("B")], 2));
  await hook.current.submitDialog(values); hook.render();
  assert.equal(hook.current.conflict, "metadata");
  await hook.current.refreshDialog(); hook.render(); form.render();
  assert.equal(hook.current.dialog.collection.requests.length, 2);
  assert.equal(hook.current.dialog.collection.revision, 2);
  const warning = elements(form.current).find((item) => item.props?.className === "delete-warning");
  assert.equal(warning.props.children[0].props.children[3], 2);
  assert.equal(calls.length, 1, "the refreshed count must be confirmed before deletion");
  assert.equal(hook.current.draft, draft);
  await hook.current.submitDialog(values); hook.render();
  assert.equal(calls[1].body.expectedRevision, 2);
  assert.equal(hook.current.active, null);
  assert.equal(hook.current.draft, draft);
  assert.equal(hook.current.dirty, true);
  form.unmount(); hook.unmount();
});

test("collection rename and request delete retry with the refreshed target revision", async () => {
  for (const kind of ["collection", "deleteRequest"]) {
    const { hook, client, calls, setServer } = await setup();
    hook.current.openDialog(kind === "collection" ? { kind, collection: client.library.collections[0] } : { kind, request: client.library.collections[0].requests[1] }); hook.render();
    setServer(library([saved("A"), saved("B", 2)], 2));
    await hook.current.submitDialog(values); hook.render();
    await hook.current.refreshDialog(); hook.render();
    assert.equal(calls.length, 1);
    await hook.current.submitDialog(values); hook.render();
    assert.equal(calls[1].body.expectedRevision, 2);
    assert.equal(calls[1].path, kind === "collection" ? "/collections/c" : "/saved-requests/B");
    assert.equal(hook.current.active.id, "A");
    hook.unmount();
  }
});

test("failed dialog refresh retains its target and never retries deletion", async () => {
  const { hook, client, calls, setServer } = await setup();
  hook.current.openDialog({ kind: "deleteRequest", request: client.library.collections[0].requests[1] }); hook.render();
  const draft = hook.current.draft;
  setServer(library([saved("A"), saved("B", 2)], 2));
  await hook.current.submitDialog(values); hook.render();
  client.refresh = async () => undefined;
  await hook.current.refreshDialog(); hook.render();
  assert.match(hook.current.error, /could not be refreshed/);
  assert.equal(hook.current.conflict, "metadata", "failed refresh must leave its retry control available");
  assert.equal(hook.current.dialog.request.id, "B");
  assert.equal(hook.current.dialog.request.revision, 1);
  assert.equal(hook.current.draft, draft);
  assert.equal(calls.length, 1);
  hook.unmount();
});

test("library refresh returns the same fresh summaries it publishes to the hook", async () => {
  const previousFetch = globalThis.fetch;
  let summaries = library([saved("A")]);
  globalThis.fetch = async () => Response.json(summaries);
  const hook = renderHook(() => useLibrary(true));
  try {
    await hook.flush();
    summaries = library([saved("A"), saved("B")], 2);
    const refreshed = await hook.current.refresh(); hook.render();
    assert.equal(refreshed.collections[0].revision, 2);
    assert.equal(refreshed, hook.current.library);
  } finally { hook.unmount(); globalThis.fetch = previousFetch; }
});

test("metadata refresh cannot advance the revision of stale active content", async () => {
  const { hook, client, calls, setServer } = await setup();
  const scope = structuredClone(hook.current.draft.scope);
  scope.fields[0].value = "EDITED";
  hook.current.changeScope(scope); hook.render();
  hook.current.openDialog({ kind: "request", request: client.library.collections[0].requests[0], duplicate: false }); hook.render();
  const external = saved("A", 2); external.message.groups[0].entries[0].fields[0].value = "External symbol";
  setServer(library([external, saved("B")], 2));
  await hook.current.submitDialog(values); hook.render();
  await hook.current.refreshDialog(); hook.render();
  await hook.current.submitDialog(values); hook.render();
  assert.equal(hook.current.active.revision, 1, "metadata updates must not skip unseen content revisions");
  assert.equal(hook.current.draft.scope.fields[0].value, "EDITED");
  hook.current.save(); await hook.flush();
  assert.equal(calls.at(-1).body.expectedRevision, 1);
  assert.equal(hook.current.conflict, "content");
  const panel = renderHook(() => MessagePanel({ dictionary, enabled: true, busy: false, command: async () => true, editor: hook.current }));
  assert(elements(panel.current).some((item) => item.props?.children === "Reload saved request"));
  hook.current.reload(); hook.render();
  assert(hook.current.guard, "reload must still confirm discarding edited content");
  hook.current.cancelGuard(); hook.render();
  assert.equal(hook.current.draft.scope.fields[0].value, "EDITED");
  panel.unmount(); hook.unmount();
});

test("validation and send lock replacement actions and use the captured payload", async () => {
  const { hook } = await setup();
  let complete;
  const sent = [];
  const pending = hook.current.send(async (path, body) => { sent.push({ path, body }); return new Promise((resolve) => { complete = resolve; }); });
  await hook.flush();
  hook.current.requestLoad("B"); await hook.flush();
  complete(true); assert.equal(await pending, true); hook.render();
  assert.equal(sent[0].body.groups[0].entries[0].fields[0].value, "A");
  assert.equal(hook.current.active.id, "A");
  assert.equal(hook.current.sent, true);
  assert.equal(await hook.current.send(async () => false), false);
  hook.render();
  assert.equal(hook.current.sent, false, "a failed repeat does not show the previous send confirmation");
  hook.current.requestLoad("B"); await hook.flush();
  assert.equal(hook.current.active.id, "B");
  assert.equal(hook.current.sent, false, "loading another request clears the previous confirmation");
  hook.unmount();
});

test("edits and reset are blocked during a pending send; failed sends never confirm", async () => {
  for (const replace of ["edit", "reset"]) {
    const { hook } = await setup();
    const draft = hook.current.draft;
    let complete;
    const pending = hook.current.send(async () => new Promise((resolve) => { complete = resolve; }));
    await hook.flush();
    if (replace === "edit") {
      const scope = structuredClone(hook.current.draft.scope); scope.fields[0].value = "CHANGED";
      hook.current.changeScope(scope); hook.render();
    } else { hook.current.requestReset(); await hook.flush(); }
    complete(true); await pending; hook.render();
    assert.equal(hook.current.draft, draft);
    assert.equal(hook.current.sent, true);
    hook.current.requestReset(); await hook.flush();
    await hook.current.send(async () => false); hook.render();
    assert.equal(hook.current.sent, false);
    hook.unmount();
  }
});

test("offline validation reports a located issue, clears on edits, and never sends", async () => {
  const { hook } = await setup();
  const issue = { message: "Symbol (55) is required", scope: [{ groupTag: 146, entryIndex: 0 }], tag: 55 };
  const calls = [];
  globalThis.fetch = async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return Response.json({ valid: false, issue }); };
  await hook.current.validate(); hook.render();
  assert.deepEqual(hook.current.validation, { valid: false, issue });
  assert.equal(hook.current.sent, false);
  assert.equal(calls[0].url, "/api/messages/validate");
  assert(!calls[0].body.fields.some((field) => field.tag === 131), "generated defaults stay absent from the captured payload");
  const panel = renderHook(() => MessagePanel({ dictionary, enabled: false, busy: false, command: async () => true, editor: hook.current }));
  assert.equal(elements(panel.current).find((item) => item.type === "form").props.noValidate, true);
  assert.equal(elements(panel.current).find((item) => item.type === "button" && item.props.children === "Validate").props.disabled, false);
  hook.current.changeScope(structuredClone(hook.current.draft.scope)); hook.render();
  assert.equal(hook.current.validation, null);
  panel.unmount(); hook.unmount();
});

test("invalid Send does not transmit, repeated validation is gated, and stale responses are ignored", async () => {
  const { hook } = await setup();
  let finish, calls = 0, sends = 0;
  globalThis.fetch = () => { calls++; return new Promise((resolve) => { finish = resolve; }); };
  const pending = hook.current.send(async () => { sends++; return true; });
  await hook.current.validate();
  assert.equal(calls, 1);
  finish(Response.json({ valid: false, issue: { message: "Required value is missing" } }));
  await pending; hook.render();
  assert.equal(sends, 0);
  assert.equal(hook.current.validation.valid, false);
  const stale = hook.current.send(async () => { sends++; return true; });
  hook.unmount();
  finish(Response.json({ valid: true })); await stale; hook.render();
  assert.equal(sends, 0);
  assert.equal(hook.current.validation, null);
});

test("validation failures are accessible unlocated issues and release the editor", async () => {
  const { hook } = await setup();
  globalThis.fetch = async () => { throw new Error("Engine unavailable"); };
  await hook.current.validate(); hook.render();
  assert.deepEqual(hook.current.validation, { valid: false, issue: { message: "Engine unavailable" } });
  assert.equal(hook.current.working, false);
  hook.unmount();
});

const preflightFailures = [
  { name: "HTTP", response: () => Response.json({ error: "Previous-session engine unavailable" }, { status: 503 }), message: "Previous-session engine unavailable" },
  { name: "JSON", response: () => new Response("not JSON"), message: /JSON|Unexpected|Expected/ },
  { name: "malformed response", response: () => Response.json({ valid: "yes" }), message: "The engine returned an invalid validation response." },
  { name: "network", response: () => { throw new TypeError("Previous-session connection lost"); }, message: "Previous-session connection lost" },
  { name: "field issue", response: () => Response.json({ valid: false, issue: { message: "Previous-session invalid symbol", tag: 55, scope: [{ groupTag: 146, entryIndex: 0 }] } }), message: "Previous-session invalid symbol" },
];

test("stale preflight failures are discarded after Stop, Stop/Start and profile changes", async () => {
  const leaked = [];
  for (const action of ["validate", "send"]) {
    for (const transitions of [["A:stopped"], ["A:stopped", "A:loggedOn"], ["B:loggedOn"]]) {
      for (const failure of preflightFailures) {
        let session = "A:loggedOn", finish, sends = 0, calls = 0;
        const { hook } = await setup(undefined, () => session);
        try {
          globalThis.fetch = () => { calls++; return new Promise((resolve, reject) => { finish = () => { try { resolve(failure.response()); } catch (error) { reject(error); } }; }); };
          const draft = hook.current.draft;
          const pending = action === "validate" ? hook.current.validate() : hook.current.send(async () => { sends++; return true; });
          hook.render(); assert.equal(hook.current.working, true); assert.equal(hook.current.validating, true);
          for (const nextSession of transitions) { session = nextSession; hook.render(); }
          finish(); await pending; hook.render();
          if (hook.current.validation !== null) leaked.push(`${action}: ${transitions.join(" → ")}: ${failure.name}`);
          assert.equal(calls, 1); assert.equal(sends, 0); assert.equal(hook.current.sent, false);
          assert.equal(hook.current.working, false); assert.equal(hook.current.validating, false); assert.equal(hook.current.draft, draft);
          hook.current.changeScope(structuredClone(draft.scope)); hook.render();
          assert.notEqual(hook.current.draft, draft, "stale failure must release editor actions");
        } finally { hook.unmount(); }
      }
    }
  }
  assert.deepEqual(leaked, [], "old-generation preflight errors must not be attached to the current session");
});

test("current-session preflight failures remain accessible and release Validate and Send", async () => {
  for (const action of ["validate", "send"]) {
    for (const failure of preflightFailures) {
      const { hook } = await setup();
      let panel, sends = 0;
      try {
        globalThis.fetch = async () => failure.response();
        const draft = hook.current.draft;
        if (action === "validate") await hook.current.validate(); else await hook.current.send(async () => { sends++; return true; });
        hook.render();
        assert.equal(hook.current.validation.valid, false);
        const message = hook.current.validation.issue.message;
        if (typeof failure.message === "string") assert.equal(message, failure.message); else assert.match(message, failure.message);
        if (failure.name === "field issue") assert.deepEqual(hook.current.validation.issue.scope, [{ groupTag: 146, entryIndex: 0 }]);
        else assert.equal(hook.current.validation.issue.tag, undefined);
        assert.equal(sends, 0); assert.equal(hook.current.sent, false); assert.equal(hook.current.draft, draft);
        assert.equal(hook.current.working, false); assert.equal(hook.current.validating, false);
        panel = renderHook(() => MessagePanel({ dictionary, enabled: false, busy: false, command: async () => true, editor: hook.current }));
        const summary = elements(panel.current).find((node) => node.props?.id === "message-validation-summary");
        assert.equal(summary.props.role, "alert"); assert.equal(summary.props.children, message);
      } finally { panel?.unmount(); hook.unmount(); }
    }
  }
});

test("delayed Send cannot cross profile changes or stop/start of the same session", async () => {
  for (const nextSession of ["B:loggedOn", "A:loggedOn"]) {
    let session = "A:loggedOn";
    const { hook } = await setup(undefined, () => session);
    let finish, sends = 0;
    globalThis.fetch = () => new Promise((resolve) => { finish = resolve; });
    const draft = hook.current.draft;
    const pending = hook.current.send(async () => { sends++; return true; });
    session = "A:stopped"; hook.render();
    session = nextSession; hook.render();
    finish(Response.json({ valid: true })); await pending; hook.render();
    assert.equal(sends, 0);
    assert.equal(hook.current.validation.issue.message, "The session changed while validating. Send again when the intended session is logged on.");
    assert.equal(hook.current.draft, draft);
    assert.equal(hook.current.working, false); assert.equal(hook.current.validating, false);
    hook.unmount();
  }
});

test("a Send response belongs to the session that dispatched it", async () => {
  let session = "A:loggedOn";
  const { hook } = await setup(undefined, () => session);
  const dispatched = Promise.withResolvers(), response = Promise.withResolvers();
  try {
    const pending = hook.current.send(() => { dispatched.resolve(); return response.promise; });
    await dispatched.promise;
    session = "A:stopped"; hook.render();
    session = "A:loggedOn"; hook.render();
    response.resolve(true);
    assert.equal(await pending, false, "the previous session's completion must not open history");
    hook.render();
    assert.equal(hook.current.sent, false);
    assert.equal(hook.current.working, false);

    assert.equal(await hook.current.send(async () => true), true);
    hook.render();
    assert.equal(hook.current.sent, true);
    session = "B:loggedOn"; hook.render();
    assert.equal(hook.current.sent, false, "a new session starts with no confirmation for this draft");
  } finally { hook.unmount(); }
});

test("validation opens every collapsed ancestor before focusing, with summary fallback", () => {
  const outer = { tagName: "DETAILS", open: false, parentElement: null };
  const inner = { tagName: "DETAILS", open: false, parentElement: outer };
  let focused = false;
  const target = { tagName: "DIV", parentElement: inner, querySelector: () => ({ focus() { assert(outer.open && inner.open); focused = true; } }) };
  focusValidationIssue({ querySelector: () => target }, null);
  assert(focused);
  let fallback = false;
  focusValidationIssue({ querySelector: () => null }, { focus() { fallback = true; } });
  assert(fallback);
});
