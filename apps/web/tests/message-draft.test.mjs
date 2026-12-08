import assert from "node:assert/strict";
import test from "node:test";
import { addMember, cloneScope, createScope, draftFingerprint, draftMessage, hydrateScope, scopeFields, serializeScope } from "../lib/message-draft.ts";

test("template flags survive save, hydration and independent duplication and affect dirty comparison", () => {
  const dictionary = { components: {}, fields: { 55: { editable: true, sensitive: false }, 554: { editable: true, sensitive: true } } };
  const members = [{ kind: "field", tag: 55, required: false }, { kind: "field", tag: 554, required: false }];
  const scope = hydrateScope(members, dictionary, "R", { fields: [{ tag: 55, value: "{{symbol}}", template: true }], groups: [] });
  const copy = cloneScope(scope);
  assert.notEqual(copy.id, scope.id);
  assert.notEqual(copy.fields[0].id, scope.fields[0].id);
  assert.deepEqual(draftMessage("R", copy), { msgType: "R", fields: [{ tag: 55, value: "{{symbol}}", template: true }], groups: [] });
  const baseline = draftFingerprint("R", scope);
  delete copy.fields[0].template;
  assert.notEqual(draftFingerprint("R", copy), baseline);
  assert.equal(scope.fields[0].template, true);
  assert.throws(() => hydrateScope(members, dictionary, "R", { fields: [{ tag: 554, value: "", template: true }], groups: [] }), /invalid template/);
  assert.throws(() => hydrateScope(members, dictionary, "R", { fields: [{ tag: 55, value: "", template: false }], groups: [] }), /invalid template/);
});

test("entry duplication recursively creates independent IDs and preserves exact memory values", () => {
  const source = {
    id: "source", fields: [{ id: "blank", tag: 55, value: "" }, { id: "price", tag: 44, value: "1.000000000000000000000000000001" }],
    components: [{ name: "Credentials", scope: { id: "credentials", fields: [{ id: "password", tag: 554, value: "memory-only-secret" }], components: [], groups: [] } }],
    groups: [{ id: "legs", tag: 555, entries: [{ id: "leg", fields: [{ id: "symbol", tag: 600, value: "LEG-1" }], components: [{ name: "LegData", scope: { id: "leg-data", fields: [{ id: "qty", tag: 623, value: "-0.12345678901234567890" }], components: [], groups: [] } }], groups: [{ id: "nested", tag: 604, entries: [{ id: "nested-entry", fields: [], components: [], groups: [] }] }] }] }],
  };
  function ids(scope) { return [scope.id, ...scope.fields.map((field) => field.id), ...scope.components.flatMap((component) => ids(component.scope)), ...scope.groups.flatMap((group) => [group.id, ...group.entries.flatMap(ids)])]; }
  const copy = cloneScope(source);
  const secondCopy = cloneScope(source);
  assert.deepEqual(draftMessage("R", copy), draftMessage("R", source));
  assert.equal(new Set(ids(copy)).size, ids(copy).length);
  assert(!ids(copy).some((id) => ids(source).includes(id) || ids(secondCopy).includes(id)));
  copy.fields[0].value = "EUR/USD";
  copy.components[0].scope.fields[0].value = "changed";
  copy.groups[0].entries[0].components[0].scope.fields[0].value = "2";
  copy.groups[0].entries[0].groups[0].entries[0].fields.push({ id: "new", tag: 605, value: "nested" });
  assert.equal(source.fields[0].value, "");
  assert.equal(source.components[0].scope.fields[0].value, "memory-only-secret");
  assert.equal(source.groups[0].entries[0].components[0].scope.fields[0].value, "-0.12345678901234567890");
  assert.equal(source.groups[0].entries[0].groups[0].entries[0].fields.length, 0);
});

test("component activation and nested groups preserve context and decimal strings", () => {
  const field = (tag, name, type = "STRING") => ({ tag, name, type, values: [], editable: true, sensitive: false });
  const dictionary = {
    version: "FIX.4.4",
    fields: Object.fromEntries([
      field(131, "QuoteReqID"), field(146, "NoRelatedSym", "NUMINGROUP"), field(55, "Symbol"),
      field(107, "SecurityDesc"), field(537, "QuoteType", "INT"), field(555, "NoLegs", "NUMINGROUP"),
      field(600, "LegSymbol"), field(623, "LegRatioQty", "QTY"), field(12, "Commission", "AMT"), field(13, "CommType", "CHAR"),
    ].map((item) => [item.tag, item])),
    components: {
      Instrument: [{ kind: "field", tag: 55, required: true }, { kind: "field", tag: 107, required: false }],
      InstrumentLeg: [{ kind: "field", tag: 600, required: false }, { kind: "field", tag: 623, required: true }],
      CommissionData: [{ kind: "field", tag: 12, required: true }, { kind: "field", tag: 13, required: true }],
    },
    messages: [],
  };
  const groupMembers = [
    { kind: "component", name: "Instrument", required: true },
    { kind: "field", tag: 537, required: false },
    { kind: "group", tag: 555, required: false, delimiterTag: 600, members: [{ kind: "component", name: "InstrumentLeg", required: false }] },
  ];
  const members = [
    { kind: "field", tag: 131, required: true },
    { kind: "component", name: "CommissionData", required: false },
    { kind: "group", tag: 146, required: true, delimiterTag: 55, members: groupMembers },
  ];
  let draft = createScope(members, dictionary, "R");
  assert.deepEqual(scopeFields(draft).map((item) => item.tag), [131]);
  assert.equal(addMember(draft, members, dictionary, "R", 107, "field"), draft, "107 is not a root field");
  let entry = draft.groups[0].entries[0];
  assert.equal(scopeFields(entry).find((item) => item.tag === 537).value, "0");
  assert(scopeFields(entry).some((item) => item.tag === 55));
  entry = addMember(entry, groupMembers, dictionary, "R", 107, "field", 146);
  entry.components[0].scope.fields.find((item) => item.tag === 55).value = "EUR/USD";
  entry.components[0].scope.fields.find((item) => item.tag === 107).value = "Spot euro / dollar";
  entry = addMember(entry, groupMembers, dictionary, "R", 555, "group", 146);
  const leg = entry.groups[0].entries[0];
  assert.deepEqual(new Set(scopeFields(leg).map((item) => item.tag)), new Set([600, 623]), "optional component activation seeds required sibling and delimiter");
  leg.components[0].scope.fields.find((item) => item.tag === 600).value = "LEG-1";
  leg.components[0].scope.fields.find((item) => item.tag === 623).value = "1.000000000000000000000000000001";
  draft.groups[0].entries[0] = entry;
  draft = addMember(draft, members, dictionary, "R", 13, "field");
  const commission = draft.components.find((item) => item.name === "CommissionData");
  assert.deepEqual(scopeFields(commission.scope).map((item) => item.tag), [12, 13]);
  commission.scope.fields.find((item) => item.tag === 12).value = "-0.123456789012345678901234567890";
  commission.scope.fields.find((item) => item.tag === 13).value = "1";
  const body = serializeScope(draft);
  assert.equal(body.fields.find((item) => item.tag === 12).value, "-0.123456789012345678901234567890");
  assert(!body.fields.some((item) => item.tag === 131), "blank auto ID stays absent so each send generates a fresh value");
  assert.equal(body.groups[0].entries[0].fields.find((item) => item.tag === 107).value, "Spot euro / dollar");
  assert.equal(body.groups[0].entries[0].groups[0].entries[0].fields.find((item) => item.tag === 623).value, "1.000000000000000000000000000001");
});
