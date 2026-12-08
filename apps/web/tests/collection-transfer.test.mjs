import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./hook-harness.mjs";

const { checkCollectionTransfer, readCollectionTransfer, downloadCollectionTransfer, COLLECTION_FILE_LIMIT } = loadModule("lib/collection-transfer.ts");
const file = () => ({ format: "pabumo-collections", version: 2, collections: [{ name: "  Quotes  ", variables: [], requests: [{ name: "Draft", message: { msgType: "R", fields: [{ tag: 131, value: "" }], groups: [{ tag: 146, entries: [{ fields: [{ tag: 55, value: " EUR/USD " }, { tag: 38, value: "1.00000000000000000000001" }], groups: [] }] }] } }] }, { name: "Empty", variables: [], requests: [] }] });
const variablesFile = () => { const value = file(); value.collections.forEach((collection) => { collection.variables = [{ name: "symbol", value: " EUR/USD " }, { name: "quantity", value: "1.00000000000000000000001" }, { name: "blank", value: "" }]; }); value.collections[0].requests[0].message.groups[0].entries[0].fields[0] = { tag: 55, value: "{{symbol}}", template: true }; return value; };

test("Pabumo version 2 imports preserve content and reject unsupported formats and versions", async () => {
  for (const create of [file, variablesFile]) {
    const value = create();
    const original = structuredClone(value);
    assert.equal(checkCollectionTransfer(value), value);
    const text = JSON.stringify(value);
    assert.deepEqual(await readCollectionTransfer({ size: Buffer.byteLength(text), async text() { return text; } }), original);
    assert.deepEqual(value, original);
    const bad = structuredClone(value); bad.collections[0].requests[0].message.fields[0].unexpected = true;
    assert.throws(() => checkCollectionTransfer(bad), /unknown properties/);
  }
  for (const format of ["PABUMO-collections", "pabumo-collections ", "other-collections", "", null]) {
    const value = file(); value.format = format;
    assert.throws(() => checkCollectionTransfer(value), /Choose a Pabumo collections file/);
  }
  for (const version of [1, 0, 3, "2", null]) {
    const value = file(); value.version = version;
    assert.throws(() => checkCollectionTransfer(value), /format pabumo-collections and version 2/);
  }
});

test("Collection files preserve exact names, blanks and nested strings while enforcing the strict versioned shape", () => {
  const original = file();
  assert.equal(checkCollectionTransfer(original), original);
  for (const mutate of [
    (value) => { value.format = "other"; }, (value) => { value.version = 3; },
    (value) => { value.id = "unexpected"; }, (value) => { value.collections[0].id = "unexpected"; },
    (value) => { value.collections[0].requests[0].revision = 1; },
    (value) => { value.collections[0].requests[0].message.id = "unexpected"; },
    (value) => { value.collections[0].requests[0].message.fields[0].sensitive = true; },
    (value) => { value.collections[0].requests[0].message.groups[0].count = 1; },
    (value) => { value.collections[0].requests[0].message.groups[0].entries[0].msgType = "R"; },
    (value) => { delete value.collections[0].requests[0].message.groups; },
    (value) => { value.collections[0].requests[0].message.fields[0].value = 1; },
    (value) => { value.collections[0].requests[0].message.fields[0].tag = 1.5; },
    (value) => { value.collections[0].requests[0].message.groups[0].entries = {}; },
  ]) { const bad = structuredClone(original); mutate(bad); assert.throws(() => checkCollectionTransfer(bad)); }
  assert.deepEqual(original, file());
});

test("Version 2 requires collection variables and preserves explicit nested templates and literal braces", () => {
  const original = variablesFile(); assert.equal(checkCollectionTransfer(original), original);
  assert.deepEqual(original, variablesFile());
  const literal = file(); literal.collections[0].requests[0].message.fields[0].value = "{{symbol}}";
  const originalLiteral = structuredClone(literal);
  assert.equal(checkCollectionTransfer(literal), literal);
  assert.deepEqual(literal, originalLiteral, "literal braces never become templates");
  for (const mutate of [
    (value) => { value.collections[0].variables = [{ name: "bad name", value: "x" }]; },
    (value) => { value.collections[0].variables = [{ name: "symbol", value: "x" }, { name: "symbol", value: "y" }]; },
    (value) => { value.collections[0].variables[0].extra = true; },
    (value) => { value.collections[0].variables[0].value = "é"; },
    (value) => { value.collections[0].variables[0].value = "x".repeat(4097); },
    (value) => { value.collections[0].variables = Array.from({ length: 101 }, (_, i) => ({ name: `v${i}`, value: "" })); },
    (value) => { delete value.collections[0].variables; },
    (value) => { delete value.collections[1].variables; },
    (value) => { value.collections[0].variables = {}; },
    (value) => { value.collections[0].requests[0].message.fields[0].template = false; },
    (value) => { value.collections[0].requests[0].message.fields[0].template = "true"; },
    (value) => { value.collections[0].requests[0].message.groups[0].entries[0].fields[0].mode = "template"; },
  ]) { const bad = variablesFile(); mutate(bad); assert.throws(() => checkCollectionTransfer(bad)); }
  const caseSensitive = variablesFile(); caseSensitive.collections[0].variables.push({ name: "Symbol", value: "GBP/USD" });
  assert.equal(checkCollectionTransfer(caseSensitive), caseSensitive);
});

test("Collection file checks bound names, counts, UTF-8 request sizes, depth and whole-file reads", async () => {
  for (const name of ["", "  ", "a".repeat(121), "bad\nname"]) {
    const bad = file(); bad.collections[0].name = name; assert.throws(() => checkCollectionTransfer(bad));
  }
  const tooManyCollections = file(); tooManyCollections.collections = Array.from({ length: 101 }, () => ({ name: "Same", variables: [], requests: [] }));
  assert.throws(() => checkCollectionTransfer(tooManyCollections), /100 collections/);
  const tooManyRequests = file(); tooManyRequests.collections[0].requests = Array.from({ length: 1001 }, () => file().collections[0].requests[0]);
  assert.throws(() => checkCollectionTransfer(tooManyRequests), /1,000 requests/);
  const large = file(); large.collections[0].requests[0].message.fields[0].value = "€".repeat(22000);
  assert.throws(() => checkCollectionTransfer(large), /64 KiB/);
  const boundary = file(); const request = boundary.collections[0].requests[0];
  request.message.fields[0].value = "x".repeat(64 * 1024 - Buffer.byteLength(JSON.stringify(request)));
  assert.equal(Buffer.byteLength(JSON.stringify(request)), 64 * 1024);
  assert.equal(checkCollectionTransfer(boundary), boundary);
  request.name += "x";
  assert.throws(() => checkCollectionTransfer(boundary), /64 KiB/, "the name wrapper counts toward the request limit");
  const deep = file(); let body = deep.collections[0].requests[0].message;
  for (let i = 0; i < 17; i++) { body.groups = [{ tag: 146, entries: [{ fields: [], groups: [] }] }]; body = body.groups[0].entries[0]; }
  assert.throws(() => checkCollectionTransfer(deep), /16 nested/);
  let read = false;
  await assert.rejects(readCollectionTransfer({ size: COLLECTION_FILE_LIMIT + 1, async text() { read = true; return "{}"; } }), /64 MiB/);
  assert.equal(read, false);
  await assert.rejects(readCollectionTransfer({ size: 5, async text() { return "{bad}"; } }), /JSON/);
  const text = JSON.stringify(file());
  assert.deepEqual(await readCollectionTransfer({ size: Buffer.byteLength(text), async text() { return text; } }), file());
});

test("Exports fetch the full or selected backend document and release the download URL", async () => {
  const previousFetch = globalThis.fetch;
  const previousWindow = globalThis.window;
  const previousCreate = URL.createObjectURL;
  const previousRevoke = URL.revokeObjectURL;
  const paths = [], blobs = [], links = [], revoked = [];
  globalThis.fetch = async (path) => { paths.push(path); return { ok: true, async json() { return file(); } }; };
  globalThis.window = { document: { body: { append() {} }, createElement() { const link = { clicked: false, removed: false, click() { this.clicked = true; }, remove() { this.removed = true; } }; links.push(link); return link; } } };
  URL.createObjectURL = (blob) => { blobs.push(blob); return `blob:test-${blobs.length}`; };
  URL.revokeObjectURL = (url) => revoked.push(url);
  try {
    await downloadCollectionTransfer(); await downloadCollectionTransfer("collection/id");
    assert.deepEqual(paths, ["/api/collections/export", "/api/collections/collection%2Fid/export"]);
    assert.deepEqual(JSON.parse(await blobs[0].text()), file());
    assert.deepEqual(links.map((link) => link.download), ["pabumo-collections.json", "pabumo-collection.json"]);
    assert(links.every((link) => link.clicked && link.removed));
    assert.deepEqual(revoked, ["blob:test-1", "blob:test-2"]);
    const existing = file(); existing.collections[0].requests[0].message.fields[0].value = "x".repeat(64 * 1024);
    globalThis.fetch = async () => ({ ok: true, async json() { return existing; } });
    await downloadCollectionTransfer();
    assert.deepEqual(JSON.parse(await blobs[2].text()), existing, "existing saved content is exportable without applying import-only size checks");
    assert.equal(await blobs[2].text(), JSON.stringify(existing), "compact JSON avoids inflating dense exported libraries");
    globalThis.fetch = async () => ({ ok: false, async json() { return { error: "Export unavailable" }; } });
    await assert.rejects(downloadCollectionTransfer(), /Export unavailable/);
    assert.equal(blobs.length, 3, "failed exports never create downloads");
  } finally { globalThis.fetch = previousFetch; globalThis.window = previousWindow; URL.createObjectURL = previousCreate; URL.revokeObjectURL = previousRevoke; }
});
