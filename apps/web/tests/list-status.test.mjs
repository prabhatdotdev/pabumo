import assert from "node:assert/strict";
import test from "node:test";
import { elements, loadModule, renderHook } from "./hook-harness.mjs";

const { MessageScope } = loadModule("components/message-scope.tsx");
const { focusValidationIssue } = loadModule("components/message-panel.tsx");
const { addMember, cloneScope, createScope, draftFingerprint, draftMessage, hydrateScope, scopeFields, unavailableFields } = loadModule("lib/message-draft.ts");
const { checkCollectionTransfer } = loadModule("lib/collection-transfer.ts");
const { resolveMessageVariables } = loadModule("lib/collection-variables.ts");
const { useRequestEditor } = loadModule("lib/use-request-editor.ts");

// Mirrors the bundled FIX44 ListStatus schema: NoRpts is a field, NoOrders is a group.
const field = (tag, required = false) => ({ kind: "field", tag, required });
const orderMembers = [field(11, true), field(526), field(14, true), field(39, true), field(636), field(151, true), field(84, true), field(6, true), field(103), field(58), field(354), field(355)];
const members = [field(66, true), field(429, true), field(82, true), field(431, true), field(83, true), field(444), field(445), field(446), field(60), field(68, true), field(893), { kind: "group", tag: 73, required: true, delimiterTag: 11, members: orderMembers }];
const dictionary = {
  version: "FIX.4.4", components: {}, messages: [{ msgType: "N", name: "ListStatus", members }],
  fields: Object.fromEntries([
    [66, "ListID", "STRING"], [429, "ListStatusType", "INT"], [82, "NoRpts", "NUMINGROUP"], [431, "ListOrderStatus", "INT"], [83, "RptSeq", "INT"],
    [444, "ListStatusText", "STRING"], [445, "EncodedListStatusTextLen", "LENGTH"], [446, "EncodedListStatusText", "DATA"], [60, "TransactTime", "UTCTIMESTAMP"], [68, "TotNoOrders", "INT"], [893, "LastFragment", "BOOLEAN"],
    [73, "NoOrders", "NUMINGROUP"], [11, "ClOrdID", "STRING"], [526, "SecondaryClOrdID", "STRING"], [14, "CumQty", "QTY"], [39, "OrdStatus", "CHAR"], [636, "WorkingIndicator", "BOOLEAN"], [151, "LeavesQty", "QTY"], [84, "CxlQty", "QTY"], [6, "AvgPx", "PRICE"], [103, "OrdRejReason", "INT"], [58, "Text", "STRING"], [354, "EncodedTextLen", "LENGTH"], [355, "EncodedText", "DATA"],
  ].map(([tag, name, type]) => [tag, { tag, name, type, editable: ![73, 354, 355, 445, 446].includes(tag), sensitive: false, values: [] }])),
};
function render(scope, extra = {}) { return MessageScope({ scope, members, dictionary, msgType: "N", context: "ListStatus", onChange() {}, ...extra }); }
function valueInput(tree, tag) {
  const row = elements(tree).find((node) => node.props?.["data-field-tag"] === tag);
  const value = elements(row).find((node) => node.type?.name === "ValueInput");
  return elements(value.type(value.props)).find((node) => node.type === "input");
}

test("ListStatus seeds editable required NoRpts while keeping NoOrders in the group UI", () => {
  let scope = createScope(members, dictionary, "N");
  assert.deepEqual(scopeFields(scope).map((row) => row.tag), [66, 429, 82, 431, 83, 68]);
  assert.deepEqual(scopeFields(scope.groups[0].entries[0]).map((row) => row.tag), [11, 14, 39, 151, 84, 6]);
  const tree = render(scope, { onChange(next) { scope = next; } });
  const input = valueInput(tree, 82);
  assert.equal(input.props.disabled, undefined);
  assert.equal(input.props.required, true);
  assert.equal(input.props.type, "text");
  assert.equal(input.props.inputMode, "numeric");
  assert.equal(input.props.placeholder, "Whole number");
  input.props.onChange({ target: { value: "0002" } });
  assert.equal(scopeFields(scope).find((row) => row.tag === 82).value, "0002");
  const selectors = elements(tree).filter((node) => node.type?.name === "SearchSelect");
  assert(!selectors.some((node) => node.props.value === "82"), "required field identity remains locked");
  assert(elements(tree).some((node) => node.type === "label" && node.props.htmlFor === input.props.id), "the fixed tag labels its editable value");
  assert(!selectors.some((node) => node.props.id.endsWith("add-field") && node.props.options.some((option) => option.value === "73")));
  assert(!selectors.some((node) => node.props.id.endsWith("add-group") && node.props.options.some((option) => option.value === "82")));
  assert.equal(addMember(scope, members, dictionary, "N", 73, "field"), scope);
  assert.throws(() => hydrateScope(members, dictionary, "N", { fields: [{ tag: 73, value: "5" }], groups: [] }), /unavailable/);
  assert.deepEqual(unavailableFields(members, dictionary).map(({ member }) => member.tag), [445, 446]);
  assert(elements(tree).some((node) => node.props?.className === "group-count" && node.props.children[0] === 1));
});

test("NoRpts preserves blank/literal/template drafts through transfer, reopening and independent duplication", () => {
  const scope = createScope(members, dictionary, "N");
  const count = scopeFields(scope).find((row) => row.tag === 82);
  let saved = draftMessage("N", scope);
  assert.deepEqual(saved.fields.find((row) => row.tag === 82), { tag: 82, value: "" });
  assert(!resolveMessageVariables(saved, [], dictionary).fields.some((row) => row.tag === 82), "blank live values retain omission semantics");
  count.value = "{{reports}}";
  saved = draftMessage("N", scope);
  assert.equal(resolveMessageVariables(saved, [{ name: "reports", value: "0002" }], dictionary).fields.find((row) => row.tag === 82).value, "{{reports}}", "literal braces remain literal");
  const literalFingerprint = draftFingerprint("N", scope);
  count.template = true;
  const templateInput = valueInput(render(scope), 82);
  assert.equal(templateInput.props.value, "{{reports}}");
  assert.equal(templateInput.props.inputMode, undefined, "numeric hints must not restrict template tokens");
  const countRow = elements(render(scope)).find((node) => node.props?.["data-field-tag"] === 82);
  const value = elements(countRow).find((node) => node.type?.name === "ValueInput");
  assert(elements(value.type(value.props)).some((node) => node.type === "small" && node.props.children === "Whole number"));
  Object.assign(scope.groups[0].entries[0].fields.find((row) => row.tag === 14), { value: "{{quantity}}", template: true });
  saved = draftMessage("N", scope);
  assert.notEqual(draftFingerprint("N", scope), literalFingerprint);
  const variables = [{ name: "reports", value: "0002" }, { name: "quantity", value: "1.000000000000000000000001" }];
  const file = { format: "pabumo-collections", version: 2, collections: [{ name: "Lists", variables, requests: [{ name: "Unfinished status", message: saved }] }] };
  assert.equal(checkCollectionTransfer(file), file);
  const reopened = hydrateScope(members, dictionary, "N", file.collections[0].requests[0].message);
  assert.deepEqual(draftMessage("N", reopened), saved);
  const copy = cloneScope(reopened);
  const copiedCount = scopeFields(copy).find((row) => row.tag === 82);
  assert.notEqual(copiedCount.id, count.id);
  const resolved = resolveMessageVariables(draftMessage("N", copy), variables, dictionary);
  assert.deepEqual(resolved.fields.find((row) => row.tag === 82), { tag: 82, value: "0002" });
  assert.deepEqual(resolved.groups[0].entries[0].fields.find((row) => row.tag === 14), { tag: 14, value: "1.000000000000000000000001" });
  copiedCount.value = "{{missing}}";
  assert.equal(scopeFields(reopened).find((row) => row.tag === 82).value, "{{reports}}");
  assert.throws(() => resolveMessageVariables(draftMessage("N", copy), variables, dictionary), (error) => error.issue.tag === 82 && error.issue.scope.length === 0);
  assert.equal(count.value, "{{reports}}", "resolution never changes the captured draft");
});

test("root NoRpts validation issues describe and focus the editable input", () => {
  for (const value of ["", "1.5"]) {
    const scope = createScope(members, dictionary, "N");
    scopeFields(scope).find((row) => row.tag === 82).value = value;
    const issue = { message: value ? "Invalid format for tag 82 (NoRpts)" : "NoRpts (82) is required", scope: [], tag: 82 };
    const tree = render(scope, { issue });
    const row = elements(tree).find((node) => node.props?.["data-validation-issue"]);
    assert.equal(row.props["data-field-tag"], 82);
    const input = valueInput(tree, 82);
    assert.equal(input.props.value, value);
    assert.equal(input.props["aria-invalid"], true);
    assert.equal(input.props["aria-describedby"], `${scopeFields(scope).find((field) => field.tag === 82).id}-value-error`);
    let focused = false;
    focusValidationIssue({ querySelector(selector) { assert.equal(selector, '[data-validation-issue="true"]'); return { parentElement: null, querySelector(valueSelector) { assert.equal(valueSelector, '[data-field-value]:not(:disabled)'); return { focus() { focused = true; } }; } }; } }, null);
    assert(focused);
  }
});

test("ListStatus validation sends resolved NoRpts strings and retains exact template drafts", async () => {
  const oldFetch = globalThis.fetch;
  const collection = { id: "lists", name: "Lists", revision: 1, variables: [{ name: "reports", value: "0002" }], requests: [] };
  const hook = renderHook(() => useRequestEditor(dictionary, { library: { collections: [collection] } }));
  const scope = structuredClone(hook.current.draft.scope);
  Object.assign(scopeFields(scope).find((row) => row.tag === 82), { value: "{{reports}}", template: true });
  hook.current.changeScope(scope); hook.render();
  hook.current.changeVariableCollection(collection.id); hook.render();
  const expected = resolveMessageVariables(draftMessage("N", scope), collection.variables, dictionary);
  const validated = [], sent = [];
  globalThis.fetch = async (path, options) => { assert.equal(path, "/api/messages/validate"); validated.push(JSON.parse(options.body)); return { ok: true, async json() { return { valid: true }; } }; };
  try {
    await hook.current.send(async (path, payload) => { assert.equal(path, "/messages"); sent.push(payload); return true; });
    hook.render();
    assert.deepEqual(validated, [expected]);
    assert.deepEqual(sent, validated);
    assert.deepEqual(draftMessage("N", hook.current.draft.scope), draftMessage("N", scope));
    assert.equal(hook.current.sent, true);
  } finally { globalThis.fetch = oldFetch; hook.unmount(); }
});
