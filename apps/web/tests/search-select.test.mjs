import assert from "node:assert/strict";
import test from "node:test";
import { elements, loadModule, renderHook } from "./hook-harness.mjs";

const { SearchSelect } = loadModule("components/search-select.tsx");
const { MessageScope } = loadModule("components/message-scope.tsx");
const { MessagePanel } = loadModule("components/message-panel.tsx");
const { useRequestEditor } = loadModule("lib/use-request-editor.ts");
const { createScope, scopeFields } = loadModule("lib/message-draft.ts");
const input = (hook) => elements(hook.current).find((item) => item.props?.role === "combobox");
const options = (hook) => elements(hook.current).filter((item) => item.props?.role === "option");
function key(hook, value) {
  let prevented = false;
  input(hook).props.onKeyDown({ key: value, nativeEvent: {}, preventDefault() { prevented = true; }, stopPropagation() {} });
  hook.render();
  return prevented;
}
function type(hook, value) { input(hook).props.onChange({ target: { value } }); hook.render(); }
const choices = [
  { value: "155", label: "155 — Symbol lookup 55" },
  { value: "55", label: "55 — Symbol · Instrument / Equity" },
  { value: "96", label: "96 — RawData (unavailable)", disabled: true },
  { value: "107", label: "107 — SecurityDesc · Instrument / Equity" },
];

test("search matches tags, names and component paths without case or spaces, with exact tags first", () => {
  const selected = [];
  const hook = renderHook(() => SearchSelect({ id: "field", label: "Field", options: choices, value: "107", onSelect: (value) => selected.push(value) }));
  type(hook, "5 5");
  assert.deepEqual(options(hook).map((item) => item.props.children), [choices[1].label, choices[0].label]);
  assert.equal(input(hook).props["aria-activedescendant"], options(hook)[0].props.id);
  type(hook, "S e C u R i T y D e S c");
  assert.deepEqual(options(hook).map((item) => item.props.children), [choices[3].label]);
  type(hook, "INSTRUMENT / equity");
  assert.deepEqual(options(hook).map((item) => item.props.children), [choices[1].label, choices[3].label]);
  assert.deepEqual(selected, [], "filtering must not change a draft");
  hook.unmount();
});

test("blur, Escape and Tab discard typed searches; unmatched Enter cannot submit or commit", () => {
  const selected = [];
  const hook = renderHook(() => SearchSelect({ id: "field", label: "Field", options: choices, value: "107", onSelect: (value) => selected.push(value) }));
  for (const cancel of ["blur", "Escape", "Tab"]) {
    type(hook, "55");
    if (cancel === "blur") { input(hook).props.onBlur(); hook.render(); }
    else assert.equal(key(hook, cancel), cancel === "Escape");
    assert.equal(input(hook).props.value, choices[3].label);
    assert.equal(input(hook).props["aria-expanded"], false);
  }
  type(hook, "not a FIX field");
  assert.equal(options(hook).length, 0);
  assert(elements(hook.current).some((item) => item.props?.role === "status" && item.props.children === "No matches found."));
  assert.equal(key(hook, "Enter"), true);
  assert.deepEqual(selected, []);
  hook.unmount();
});

test("literal FIX codes rank first when uppercase and lowercase message types differ", () => {
  const selected = [];
  const messages = [
    { value: "k", label: "k — BidRequest" }, { value: "K", label: "K — ListCancelRequest" },
    { value: "R", label: "R — QuoteRequest" }, { value: "r", label: "r — OrderMassCancelReport" },
  ];
  const hook = renderHook(() => SearchSelect({ id: "msgtype", label: "MsgType", options: messages, value: "", onSelect: (value) => selected.push(value) }));
  for (const code of ["K", "k", "R", "r"]) {
    type(hook, ` ${code} `);
    assert.equal(options(hook)[0].props.id, `msgtype-option-${messages.findIndex((item) => item.value === code)}`);
    key(hook, "Enter");
    assert.equal(selected.at(-1), code);
  }
  hook.unmount();
});

test("arrows skip unavailable choices, wrap, and Enter explicitly selects without form submission", () => {
  const selected = [];
  let value = "";
  const hook = renderHook(() => SearchSelect({ id: "field", label: "Add field", options: choices, value, onSelect: (next) => { value = next; selected.push(next); } }));
  input(hook).props.onFocus(); hook.render();
  assert.equal(key(hook, "ArrowUp"), true);
  assert.equal(input(hook).props["aria-activedescendant"], "field-option-3");
  key(hook, "ArrowDown");
  assert.equal(input(hook).props["aria-activedescendant"], "field-option-0");
  key(hook, "ArrowDown"); key(hook, "ArrowDown");
  assert.equal(input(hook).props["aria-activedescendant"], "field-option-3");
  assert.equal(key(hook, "Enter"), true);
  assert.deepEqual(selected, ["107"]);
  assert.equal(input(hook).props.value, choices[3].label);
  type(hook, "96");
  assert.equal(options(hook)[0].props.disabled, true);
  assert.equal(input(hook).props["aria-activedescendant"], undefined);
  key(hook, "Enter"); options(hook)[0].props.onClick(); hook.render();
  assert.deepEqual(selected, ["107"]);
  type(hook, "55");
  options(hook)[0].props.onClick(); hook.render();
  assert.deepEqual(selected, ["107", "55"]);
  type(hook, "55"); options(hook)[0].props.onClick(); hook.render();
  assert.deepEqual(selected, ["107", "55"], "reselecting a field must preserve its value");
  hook.unmount();
});

const field = (tag, name, editable = true) => ({ tag, name, editable, type: "STRING", sensitive: false, values: [] });
const member = (tag, required = false) => ({ kind: "field", tag, required });
const group = (tag, delimiterTag) => ({ kind: "group", tag, required: false, delimiterTag, members: [member(delimiterTag)] });
const members = [member(1, true), member(2), member(3), member(4), group(10, 11), { kind: "component", name: "Instrument", required: true }];
const dictionary = {
  version: "FIX.4.4",
  fields: Object.fromEntries([field(1, "Required"), field(2, "Optional"), field(3, "Replacement"), field(4, "RawData", false), field(10, "NoEntries"), field(11, "EntrySymbol"), field(20, "Symbol"), field(21, "SecurityDesc"), field(30, "NoLegs"), field(31, "LegSymbol")].map((item) => [item.tag, item])),
  components: { Instrument: [member(20, true), member(21), group(30, 31)] },
  messages: [{ msgType: "R", name: "QuoteRequest", members }, { msgType: "K", name: "ListCancelRequest", members: [member(1, true)] }],
};

test("selectors keep required locks, local replacement choices, unique additions and component ownership", () => {
  let scope = createScope(members, dictionary, "R");
  scope.fields.push({ id: "optional", tag: 2, value: "KEEP" });
  const render = () => MessageScope({ scope, members, dictionary, msgType: "R", context: "QuoteRequest", onChange: (next) => { scope = next; } });
  const initial = elements(render());
  let selectors = initial.filter((item) => item.type === SearchSelect);
  const required = scope.fields.find((item) => item.tag === 1);
  assert(!selectors.some((item) => item.props.value === "1"));
  assert(initial.some((item) => item.type === "label" && item.props.id === `${required.id}-tag` && item.props.htmlFor === `${required.id}-value`));
  const replace = selectors.find((item) => item.props.value === "2");
  assert.deepEqual(replace.props.options.map((item) => item.value), ["2", "3", "4"]);
  assert.equal(replace.props.options.find((item) => item.value === "4").disabled, true);
  let add = selectors.find((item) => item.props.id.endsWith("add-field"));
  assert.deepEqual(add.props.options.map((item) => item.value), ["3", "4", "21"]);
  assert.match(add.props.options.find((item) => item.value === "21").label, /Instrument/);
  add.props.onSelect("21");
  assert.equal(scope.components.length, 1);
  assert.deepEqual(scope.components[0].scope.fields.map((item) => item.tag), [20, 21]);
  selectors = elements(render()).filter((item) => item.type === SearchSelect);
  assert(!selectors.find((item) => item.props.id.endsWith("add-field")).props.options.some((item) => item.value === "21"));
  const addGroup = selectors.find((item) => item.props.id.endsWith("add-group"));
  assert.deepEqual(addGroup.props.options.map((item) => item.value), ["10", "30"]);
  addGroup.props.onSelect("30");
  assert.equal(scope.components[0].scope.groups[0].tag, 30);
  assert.deepEqual(scopeFields(scope.components[0].scope.groups[0].entries[0]).map((item) => item.tag), [31], "group delimiters remain seeded");
  selectors = elements(render()).filter((item) => item.type === SearchSelect);
  assert.deepEqual(selectors.find((item) => item.props.id.endsWith("add-group")).props.options.map((item) => item.value), ["10"]);
  selectors.find((item) => item.props.value === "2").props.onSelect("3");
  assert.deepEqual(scope.fields.find((item) => item.id === "optional"), { id: "optional", tag: 3, value: "" });
  assert.equal(scope.components[0].scope.groups[0].tag, 30, "replacing a field preserves the other additions");
});

test("MsgType search preserves the editor's unsaved-change confirmation", async () => {
  const editor = renderHook(() => useRequestEditor(dictionary, { library: { collections: [] } }));
  const scope = structuredClone(editor.current.draft.scope);
  scope.fields[0].value = "EDITED";
  editor.current.changeScope(scope); editor.render();
  const panel = renderHook(() => MessagePanel({ dictionary, enabled: true, busy: false, command: async () => true, editor: editor.current }));
  const selector = elements(panel.current).find((item) => item.type === SearchSelect && item.props.label === "MsgType (35)");
  const combo = renderHook(() => SearchSelect(selector.props));
  type(combo, "list cancel request");
  assert.equal(editor.current.guard, null);
  key(combo, "Enter"); editor.render();
  assert.equal(editor.current.guard.label, "Change message type");
  assert.equal(editor.current.draft.msgType, "R");
  assert.equal(editor.current.draft.scope.fields[0].value, "EDITED");
  editor.current.cancelGuard(); editor.render();
  assert.equal(editor.current.draft.msgType, "R");
  combo.unmount(); panel.unmount(); editor.unmount();
});
