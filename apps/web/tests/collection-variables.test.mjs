import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./hook-harness.mjs";

const { checkCollectionVariables, resolveTemplate, resolveMessageVariables, VariableResolutionError } = loadModule("lib/collection-variables.ts");
const variables = [{ name: "symbol", value: "EUR/USD" }, { name: "quantity", value: "123456789.000000001" }, { name: "blank", value: "" }];

test("variables retain exact values, blanks, case-sensitive names and prototype-like identifiers", () => {
  const values = [...variables, { name: "Symbol", value: " GBP/USD " }, { name: "__proto__", value: "$&" }];
  assert.equal(checkCollectionVariables(values), values);
  assert.deepEqual(resolveTemplate("RFQ-{{symbol}}-{{quantity}}/{{blank}}/{{Symbol}}/{{__proto__}}", values), { value: "RFQ-EUR/USD-123456789.000000001// GBP/USD /$&" });
  assert.deepEqual(resolveTemplate("", values), { value: "" });
});

test("variable definitions reject duplicate names, unknown properties, invalid names/values and capacity", () => {
  for (const values of [[{ name: "x", value: "1" }, { name: "x", value: "2" }], [{ name: " x", value: "" }], [{ name: "x", value: "\n" }], [{ name: "x", value: "é" }], [{ name: "x", value: "a".repeat(4097) }], [{ name: "x", value: "", secret: true }], Array.from({ length: 101 }, (_, i) => ({ name: `v${i}`, value: "" }))]) assert.throws(() => checkCollectionVariables(values));
  assert.equal(checkCollectionVariables(Array.from({ length: 100 }, (_, i) => ({ name: `v${i}`, value: "" }))).length, 100);
});

test("template substitution is literal and one-pass without expressions or recursive expansion", () => {
  assert.deepEqual(resolveTemplate("{{outer}}/{{outer}}", [{ name: "outer", value: "{{symbol}}-$&-$1" }]), { value: "{{symbol}}-$&-$1/{{symbol}}-$&-$1" });
  assert.deepEqual(resolveTemplate("ordinary {braces} remain", []), { value: "ordinary {braces} remain" });
});

test("malformed tokens and missing variables are reported without their values", () => {
  for (const text of ["{{", "}}", "{{}}", "{{symbol", "{{ symbol }}", "{{symbol}}}}", "{{a-b}}", "{{{{symbol}}", "{{symbol.toUpperCase()}}", "{{9name}}", `{{${"a".repeat(65)}}}`]) assert.match(resolveTemplate(text, variables).error, /Malformed/);
  assert.match(resolveTemplate("{{missing}}", variables).error, /Variable "missing" is not defined/);
});

test("expanded values enforce ASCII and length before building a large message", () => {
  assert.deepEqual(resolveTemplate("{{x}}", [{ name: "x", value: "a".repeat(4096) }]), { value: "a".repeat(4096) });
  assert.match(resolveTemplate("{{x}}{{x}}", [{ name: "x", value: "a".repeat(4096) }]).error, /exceeds/);
  assert.match(resolveTemplate("{{x}}", [{ name: "x", value: "\u0001" }]).error, /ASCII/);
});

test("recursive message resolution strips metadata and blank values while preserving literal braces", () => {
  const source = { msgType: "R", fields: [{ tag: 131, value: "RFQ-{{symbol}}", template: true }, { tag: 58, value: "{{symbol}}" }, { tag: 60, value: "{{blank}}", template: true }], groups: [{ tag: 146, entries: [{ fields: [{ tag: 55, value: "{{symbol}}", template: true }], groups: [{ tag: 453, entries: [{ fields: [{ tag: 448, value: "{{quantity}}", template: true }], groups: [] }] }] }] }] };
  const before = structuredClone(source);
  assert.deepEqual(resolveMessageVariables(source, variables, { fields: {} }), { msgType: "R", fields: [{ tag: 131, value: "RFQ-EUR/USD" }, { tag: 58, value: "{{symbol}}" }], groups: [{ tag: 146, entries: [{ fields: [{ tag: 55, value: "EUR/USD" }], groups: [{ tag: 453, entries: [{ fields: [{ tag: 448, value: "123456789.000000001" }], groups: [] }] }] }] }] });
  assert.deepEqual(source, before);
});

test("resolution errors locate the first affected field in nested groups and reject sensitive templates", () => {
  const source = { msgType: "R", fields: [], groups: [{ tag: 146, entries: [{ fields: [], groups: [{ tag: 453, entries: [{ fields: [{ tag: 448, value: "{{missing}}", template: true }], groups: [] }] }] }] }] };
  assert.throws(() => resolveMessageVariables(source, [], { fields: {} }), (error) => error instanceof VariableResolutionError && error.issue.tag === 448 && JSON.stringify(error.issue.scope) === JSON.stringify([{ groupTag: 146, entryIndex: 0 }, { groupTag: 453, entryIndex: 0 }]));
  assert.throws(() => resolveMessageVariables({ msgType: "BE", fields: [{ tag: 554, value: "{{password}}", template: true }], groups: [] }, [{ name: "password", value: "not-for-storage" }], { fields: { 554: { sensitive: true } } }), (error) => error.issue.tag === 554 && /Sensitive/.test(error.message) && !error.message.includes("not-for-storage"));
});
