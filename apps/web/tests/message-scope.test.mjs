import assert from "node:assert/strict";
import test from "node:test";
import { elements, loadModule, renderHook } from "./hook-harness.mjs";

const { MessageScope } = loadModule("components/message-scope.tsx");
const { MessagePanel } = loadModule("components/message-panel.tsx");
const { createScope, draftMessage } = loadModule("lib/message-draft.ts");
const field = (tag, name, type = "STRING") => ({ tag, name, type, values: [], editable: true, sensitive: tag === 554 });
const dictionary = { version: "FIX.4.4", fields: Object.fromEntries([field(55, "Symbol"), field(146, "NoRelatedSym"), field(555, "NoLegs"), field(600, "LegSymbol"), field(554, "Password"), field(44, "Price", "PRICE")].map((item) => [item.tag, item])), components: { Instrument: [{ kind: "field", tag: 55, required: true }] }, messages: [] };
const members = [{ kind: "group", tag: 146, required: true, delimiterTag: 55, members: [{ kind: "component", name: "Instrument", required: true }, { kind: "field", tag: 554, required: true }, { kind: "field", tag: 44, required: true }, { kind: "group", tag: 555, required: true, delimiterTag: 600, members: [{ kind: "field", tag: 600, required: true }] }] }];
function render(scope, extra = {}) { return MessageScope({ scope, members, dictionary, msgType: "R", context: "QuoteRequest", onChange() {}, ...extra }); }
function recursiveNodes(tree) {
  return elements(tree).flatMap((node) => node.type === MessageScope ? recursiveNodes(node.type(node.props)) : [node]);
}

test("native group and entry disclosures start open and retain all nested controls", () => {
  const scope = createScope(members, dictionary, "R");
  const nodes = recursiveNodes(render(scope));
  const disclosures = nodes.filter((node) => node.type === "details" && ["message-group", "message-group-entry"].includes(node.props.className));
  assert.equal(disclosures.length, 4);
  assert(disclosures.every((node) => node.props.open === true));
  assert(nodes.some((node) => node.type === "fieldset" && node.props["aria-labelledby"] === `${scope.groups[0].id}-heading`));
  assert(nodes.some((node) => node.type === "button" && node.props["aria-label"] === "Remove NoRelatedSym entry 1 from QuoteRequest" && node.props.disabled));
  assert(nodes.some((node) => node.type?.name === "ValueInput" && node.props.field.tag === 600));
});

test("duplicate entry is inserted immediately after its source and both entry actions stop at 100", () => {
  const oldFrame = globalThis.requestAnimationFrame;
  const oldDocument = globalThis.document;
  let focusFrame;
  globalThis.requestAnimationFrame = (callback) => { focusFrame = callback; return 1; };
  try {
    let scope = createScope(members, dictionary, "R");
    const first = scope.groups[0].entries[0];
    first.fields.find((item) => item.tag === 554).value = "secret";
    first.fields.find((item) => item.tag === 44).value = "1.00000000000000000001";
    scope.groups[0].entries.push(createScope(members[0].members, dictionary, "R", 146, 55));
    const second = scope.groups[0].entries[1];
    const tree = render(scope, { onChange(next) { scope = next; } });
    elements(tree).find((node) => node.type === "button" && node.props["aria-label"] === "Duplicate NoRelatedSym entry 1 in QuoteRequest").props.onClick();
    const copy = scope.groups[0].entries[1];
    assert.equal(scope.groups[0].entries[0], first);
    assert.equal(scope.groups[0].entries[2], second);
    assert.notEqual(copy.id, first.id);
    assert.deepEqual(draftMessage("R", copy), draftMessage("R", first));
    let focused = false;
    const parent = { tagName: "DETAILS", open: false, parentElement: null };
    const entry = { tagName: "DETAILS", open: false, parentElement: parent, querySelector(selector) { assert.equal(selector, "[data-field-value]:enabled"); return { focus() { focused = true; } }; } };
    globalThis.document = { getElementById(id) { assert.equal(id, copy.id); return entry; } };
    focusFrame();
    assert(entry.open && parent.open && focused, "new entry and its collapsed ancestors open before focusing an editable value");
    scope.groups[0].entries = Array.from({ length: 100 }, () => createScope(members[0].members, dictionary, "R", 146, 55));
    let changed = false;
    const full = render(scope, { onChange() { changed = true; } });
    const actions = elements(full).filter((node) => node.type === "button" && /^(Duplicate|Add) NoRelatedSym entry/.test(node.props["aria-label"] || ""));
    assert.equal(actions.length, 101);
    assert(actions.every((node) => node.props.disabled));
    actions[0].props.onClick();
    assert.equal(changed, false);
  } finally { globalThis.requestAnimationFrame = oldFrame; globalThis.document = oldDocument; }
});

test("inline engine issues follow group indexes through virtual components and describe the value input", () => {
  const scope = createScope(members, dictionary, "R");
  const issue = { message: "Symbol is required.", tag: 55, scope: [{ groupTag: 146, entryIndex: 0 }] };
  const nodes = recursiveNodes(render(scope, { issue }));
  const row = nodes.find((node) => node.props?.["data-validation-issue"]);
  assert.equal(row.props["data-field-tag"], 55);
  const value = elements(row).find((node) => node.type?.name === "ValueInput");
  const input = elements(value.type(value.props)).find((node) => node.type === "input");
  const error = elements(row).find((node) => node.type === "small" && node.props.role === "alert");
  assert.equal(input.props["aria-invalid"], true);
  assert.equal(input.props["aria-describedby"], error.props.id);
  assert.equal(input.props["data-field-value"], true);
  assert.equal(error.props.children, issue.message);
  assert(!recursiveNodes(render(scope, { issue: { ...issue, scope: [{ groupTag: 146, entryIndex: 1 }] } })).some((node) => node.props?.["data-validation-issue"]));
  assert(!recursiveNodes(render(scope, { issue: { message: "Unlocated dictionary issue.", tag: 55 } })).some((node) => node.props?.["data-validation-issue"]));
  const groupIssue = recursiveNodes(render(scope, { issue: { message: "Group needs an entry.", tag: 555, scope: [{ groupTag: 146, entryIndex: 0 }] } })).find((node) => node.props?.["data-validation-issue"]);
  assert.equal(groupIssue.type, "details");
  assert.equal(groupIssue.props["data-group-tag"], 555);
});

test("collection variables reach template fields through components and nested group entries", () => {
  const scope = createScope(members, dictionary, "R");
  const first = scope.groups[0].entries[0];
  Object.assign(first.components[0].scope.fields[0], { value: "{{symbol}}", template: true });
  Object.assign(first.groups[0].entries[0].fields[0], { value: "LEG-{{symbol}}", template: true });
  const variables = [{ name: "symbol", value: "EUR/USD" }];
  const nodes = recursiveNodes(render(scope, { variables }));
  for (const tag of [55, 600]) {
    const value = nodes.find((node) => node.type?.name === "ValueInput" && node.props.field.tag === tag);
    assert.equal(value.props.variables, variables);
    const preview = elements(value.type(value.props)).find((node) => node.props?.className === "template-resolved-value");
    assert.equal(preview.props.children, tag === 55 ? "EUR/USD" : "LEG-EUR/USD");
  }
});

test("unsaved drafts select variable context while saved requests show their fixed parent", () => {
  const scope = createScope(members, dictionary, "R");
  const variables = [{ name: "symbol", value: "EUR/USD" }];
  const collection = { id: "collection-a", name: "Currencies", variables, requests: [] };
  let selected;
  const editor = { draft: { msgType: "R", scope }, active: null, dirty: false, working: false, validation: null, variableCollectionId: collection.id, variableCollection: collection, variables, collections: [collection], changeVariableCollection(id) { selected = id; } };
  const panelDictionary = { ...dictionary, messages: [{ msgType: "R", name: "QuoteRequest", members }] };
  const hook = renderHook(() => MessagePanel({ dictionary: panelDictionary, enabled: false, busy: false, command: async () => true, editor }));
  const selector = elements(hook.current).find((node) => node.type?.name === "SearchSelect" && node.props.label === "Variables collection");
  assert.deepEqual(selector.props.options, [{ value: "", label: "None" }, { value: collection.id, label: collection.name }]);
  assert.equal(selector.props.value, collection.id);
  selector.props.onSelect("");
  assert.equal(selected, "");
  assert.equal(editor.draft.scope, scope, "choosing context never replaces message contents");
  assert.equal(elements(hook.current).find((node) => node.type === MessageScope).props.variables, variables);
  editor.active = { id: "saved-a", name: "RFQ", collectionId: collection.id };
  editor.working = true;
  const saved = elements(hook.render());
  assert(!saved.some((node) => node.type?.name === "SearchSelect" && node.props.label === "Variables collection"));
  assert(saved.some((node) => node.type === "strong" && node.props.children === collection.name));
  assert(saved.some((node) => node.type === "fieldset" && node.props.disabled), "validation locks the context and all value-mode controls");
});
