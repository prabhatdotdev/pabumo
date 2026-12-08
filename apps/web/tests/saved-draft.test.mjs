import assert from "node:assert/strict";
import test from "node:test";
import { draftFingerprint, draftMessage, hydrateScope, scopeFields, serializeScope } from "../lib/message-draft.ts";

const dictionary = {
  version: "FIX.4.4",
  fields: Object.fromEntries([131, 146, 55, 107, 537, 555, 600, 623, 12, 13, 554, 60].map((tag) => [tag, { tag, name: String(tag), type: "STRING", values: [], editable: true, sensitive: tag === 554 }])),
  components: {
    Instrument: [{ kind: "field", tag: 55, required: true }, { kind: "field", tag: 107, required: false }],
    InstrumentLeg: [{ kind: "field", tag: 600, required: false }, { kind: "field", tag: 623, required: true }],
    CommissionData: [{ kind: "field", tag: 12, required: true }, { kind: "field", tag: 13, required: true }],
  },
  messages: [],
};
const members = [
  { kind: "field", tag: 131, required: true },
  { kind: "field", tag: 554, required: false },
  { kind: "component", name: "CommissionData", required: false },
  { kind: "group", tag: 146, required: true, delimiterTag: 55, members: [
    { kind: "component", name: "Instrument", required: true },
    { kind: "field", tag: 537, required: false },
    { kind: "group", tag: 555, required: false, delimiterTag: 600, members: [{ kind: "component", name: "InstrumentLeg", required: false }] },
  ] },
];

function normalized(message) {
  return { ...message, fields: [...message.fields].sort((a, b) => a.tag - b.tag), groups: [...message.groups].sort((a, b) => a.tag - b.tag).map((group) => ({ ...group, entries: group.entries.map(normalized) })) };
}

test("saved unfinished drafts round-trip their exact rows and string values without new-request presets", () => {
  const body = { fields: [{ tag: 131, value: "" }, { tag: 13, value: "" }, { tag: 554, value: "memory secret" }], groups: [{ tag: 146, entries: [
    { fields: [{ tag: 55, value: "EUR/USD" }, { tag: 107, value: "" }], groups: [{ tag: 555, entries: [
      { fields: [{ tag: 600, value: "LEG-A" }, { tag: 623, value: "-" }], groups: [] },
      { fields: [{ tag: 600, value: "LEG-B" }, { tag: 623, value: "1.000000000000000000000001" }], groups: [] },
    ] }] },
    { fields: [{ tag: 107, value: "Second instrument pending" }], groups: [] },
  ] }] };
  const scope = hydrateScope(members, dictionary, "R", body);
  assert.deepEqual(normalized(draftMessage("R", scope)), normalized({ msgType: "R", ...body }));
  assert.equal(scope.components.find((component) => component.name === "CommissionData").scope.fields.length, 1, "do not insert omitted conditional required siblings");
  assert(!scopeFields(scope.groups[0].entries[0]).some((field) => field.tag === 537), "an omitted optional QuoteType must remain omitted");
  assert(!scopeFields(scope.groups[0].entries[1]).some((field) => field.tag === 55), "unfinished missing required fields remain absent");
  assert.equal(scope.groups[0].entries[0].components[0].name, "Instrument", "SecurityDesc stays in Instrument at the group context");
  assert(!serializeScope(scope).fields.some((field) => field.tag === 131), "automatic IDs are generated only when sent");
  const redacted = draftMessage("R", scope, dictionary, true);
  assert.equal(redacted.fields.find((field) => field.tag === 554).value, "");
  assert.equal(scopeFields(scope).find((field) => field.tag === 554).value, "memory secret", "saving must not clear the in-memory value");
  assert.equal(redacted.groups[0].entries[0].groups[0].entries[1].fields.find((field) => field.tag === 623).value, "1.000000000000000000000001");
  const missing = { fields: [], groups: [] };
  assert.deepEqual(draftMessage("R", hydrateScope(members, dictionary, "R", missing)), { msgType: "R", ...missing });
  const zero = { fields: [], groups: [{ tag: 146, entries: [] }] };
  assert.deepEqual(draftMessage("R", hydrateScope(members, dictionary, "R", zero)), { msgType: "R", ...zero });
  const cancelMembers = [{ kind: "field", tag: 60, required: true }];
  assert.deepEqual(serializeScope(hydrateScope(cancelMembers, dictionary, "K", { fields: [{ tag: 60, value: "" }], groups: [] })), { fields: [], groups: [] });
});

test("dirty comparison ignores UI IDs and field order, notices group entry order, and becomes clean on revert", () => {
  const body = { fields: [{ tag: 131, value: "request" }, { tag: 13, value: "1" }], groups: [{ tag: 146, entries: [
    { fields: [{ tag: 55, value: "A" }], groups: [] }, { fields: [{ tag: 55, value: "B" }], groups: [] },
  ] }] };
  const first = hydrateScope(members, dictionary, "R", body);
  const baseline = draftFingerprint("R", first);
  const second = hydrateScope(members, dictionary, "R", { ...body, fields: [...body.fields].reverse() });
  assert.notEqual(first.id, second.id);
  assert.equal(draftFingerprint("R", second), baseline);
  second.groups[0].entries.reverse();
  assert.notEqual(draftFingerprint("R", second), baseline);
  second.groups[0].entries.reverse();
  const field = scopeFields(second).find((row) => row.tag === 131);
  field.value = "changed";
  assert.notEqual(draftFingerprint("R", second), baseline);
  field.value = "request";
  assert.equal(draftFingerprint("R", second), baseline);
  assert.throws(() => hydrateScope(members, dictionary, "R", { fields: [{ tag: 107, value: "wrong root" }], groups: [] }), /unavailable/);
  assert.throws(() => hydrateScope(members, dictionary, "R", { fields: [{ tag: 131, value: "A" }, { tag: 131, value: "B" }], groups: [] }), /duplicated/);
});
