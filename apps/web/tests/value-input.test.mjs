import assert from "node:assert/strict";
import test from "node:test";
import { elements, loadModule } from "./hook-harness.mjs";

const { MessageScope } = loadModule("components/message-scope.tsx");
const { serializeScope } = loadModule("lib/message-draft.ts");
const metadata = [
  [58, "Text", "STRING"], [107, "SecurityDesc", "STRING"], [307, "UnderlyingSecurityDesc", "STRING"],
  [620, "LegSecurityDesc", "STRING"], [131, "QuoteReqID", "STRING"], [44, "Price", "PRICE"],
  [554, "Password", "STRING"], [537, "QuoteType", "INT"], [18, "ExecInst", "MULTIPLECHARVALUE"], [54, "Side", "CHAR"],
].map(([tag, name, type]) => ({ tag, name, type, editable: true, sensitive: tag === 554, values: tag === 537 || tag === 18 ? [{ value: "1", description: "FIRST" }, { value: "2", description: "SECOND" }] : [] }));
const dictionary = { version: "FIX.4.4", fields: Object.fromEntries(metadata.map((field) => [field.tag, field])), components: {}, messages: [] };
const members = metadata.map(({ tag }) => ({ kind: "field", tag, required: tag === 131 }));

function editor(values = {}, templates = [], variables = []) {
  let scope = { id: "scope-test", fields: metadata.map(({ tag }) => ({ id: `field-${tag}`, tag, value: values[tag] || "", ...(templates.includes(tag) ? { template: true } : {}) })), components: [], groups: [] };
  function row(tag) {
    const tree = MessageScope({ scope, members, dictionary, msgType: "R", context: "QuoteRequest", variables, onChange: (next) => { scope = next; } });
    return elements(tree).find((node) => node.props?.["data-field-tag"] === tag);
  }
  function field(tag) {
    const input = elements(row(tag)).find((node) => typeof node.type === "function" && node.type.name === "ValueInput" && node.props.field.tag === tag);
    return elements(input.type(input.props));
  }
  return { field, row, mode(tag, template) { elements(row(tag)).find((node) => node.type === "button" && node.props.children === (template ? "Template" : "Literal")).props.onClick(); }, get scope() { return scope; } };
}

test("long FIX text uses resizable textarea semantics and preserves every character", () => {
  const text = "  Spot euro / dollar  " + "description ".repeat(50);
  const form = editor({ 107: text });
  for (const tag of [58, 107, 307, 620]) {
    const input = form.field(tag).find((node) => node.type === "textarea");
    assert(input);
    assert.equal(input.props.rows, 3);
    assert.equal(input.props.wrap, "soft");
    assert.equal(input.props.spellCheck, false);
    assert.equal(input.props["aria-invalid"], undefined);
    assert(input.props["aria-describedby"]);
  }
  let input = form.field(107).find((node) => node.type === "textarea");
  assert.equal(input.props.value, text);
  const literal = `${text}\nnext line\t`;
  input.props.onChange({ target: { value: literal } });
  input = form.field(107).find((node) => node.type === "textarea");
  assert.equal(input.props.value, literal, "UI must not silently normalize invalid FIX text");
  assert.equal(input.props["aria-invalid"], true);
  assert(form.field(107).some((node) => node.type === "small" && node.props.role === "alert"));
  input.props.onChange({ target: { value: text } });
  assert.equal(form.field(107).find((node) => node.type === "textarea").props["aria-invalid"], undefined);
  assert.equal(serializeScope(form.scope).fields.find((row) => row.tag === 107).value, text);
});

test("identifiers, exact decimals, passwords and enums keep their existing input types", () => {
  const decimal = "1.000000000000000000000000000001";
  const form = editor({ 44: decimal, 554: "memory-only-secret", 537: "2", 18: "1 2" });
  assert.equal(form.field(131).find((node) => node.type === "input").props.placeholder, "Generated automatically on send");
  const price = form.field(44).find((node) => node.type === "input");
  assert.equal(price.props.value, decimal);
  assert.equal(price.props.inputMode, "decimal");
  const password = form.field(554).find((node) => node.type === "input");
  assert.equal(password.props.type, "password");
  assert.equal(password.props.autoComplete, "off");
  assert.equal(form.field(537).find((node) => node.type === "select").props.value, "2");
  const multiple = form.field(18).find((node) => node.type === "select");
  assert.equal(multiple.props.multiple, true);
  assert.deepEqual(multiple.props.value, ["1", "2"]);
  assert.equal(serializeScope(form.scope).fields.find((row) => row.tag === 44).value, decimal);
});

test("template mode preserves entered text, resolves exact values, and keeps type and validation hints", () => {
  const raw = "RFQ-{{symbol}}-{{quantity}}";
  const form = editor({ 44: raw }, [], [{ name: "symbol", value: "EUR/USD" }, { name: "quantity", value: "1000.000000001" }]);
  form.mode(44, true);
  let input = form.field(44).find((node) => node.type === "input");
  assert.equal(input.props.value, raw);
  assert.equal(input.props.inputMode, undefined, "template fields accept tokens even for decimal metadata");
  assert.equal(form.scope.fields.find((row) => row.tag === 44).template, true);
  const resolved = form.field(44).find((node) => node.props?.className === "template-resolved-value");
  assert.equal(resolved.props.children, "RFQ-EUR/USD-1000.000000001");
  assert(form.field(44).some((node) => node.type === "small" && node.props.children === "Decimal"));
  input.props.onChange({ target: { value: "{{missing}}" } });
  input = form.field(44).find((node) => node.type === "input");
  assert.equal(input.props["aria-invalid"], true);
  assert.match(form.field(44).find((node) => node.props?.className?.includes("template-preview")).props.children, /missing/i);
  assert.equal(input.props["aria-describedby"], "field-44-value-template-hint");
  form.mode(44, false);
  assert.equal(form.field(44).find((node) => node.type === "input").props.value, "{{missing}}");
  assert(!("template" in form.scope.fields.find((row) => row.tag === 44)));
  assert.equal(form.field(44).find((node) => node.type === "input").props.inputMode, "decimal");
});

test("literal enum controls retain unmatched current values after leaving template mode", () => {
  const form = editor({ 537: "{{quoteType}}", 18: "1 {{instructions}} 9" }, [537, 18]);
  for (const tag of [537, 18]) {
    form.mode(tag, false);
    const select = form.field(tag).find((node) => node.type === "select");
    const unknown = form.field(tag).filter((node) => node.type === "option" && String(node.props.children).includes("Current value"));
    assert(unknown.length > 0);
    for (const value of tag === 537 ? ["{{quoteType}}"] : ["{{instructions}}", "9"]) {
      assert(unknown.some((node) => node.props.value === value), `unmatched ${value} remains visible`);
    }
    assert.deepEqual(select.props.value, tag === 537 ? "{{quoteType}}" : ["1", "{{instructions}}", "9"]);
  }
  form.field(537).find((node) => node.type === "select").props.onChange({ target: { value: "2" } });
  assert.equal(form.field(537).find((node) => node.type === "select").props.value, "2");
  assert(!form.field(537).some((node) => node.type === "option" && String(node.props.children).includes("Current value")));
});

test("sensitive fields remain password inputs and never expose template mode", () => {
  const form = editor({ 554: "{{credential}}" }, [554], [{ name: "credential", value: "not-for-passwords" }]);
  assert.equal(form.field(554).find((node) => node.type === "input").props.type, "password");
  assert.equal(form.field(554).find((node) => node.type === "input").props.value, "{{credential}}");
  assert(!elements(form.row(554)).some((node) => node.props?.className?.includes("message-field-mode")));
  assert(!form.field(554).some((node) => node.props?.className?.includes("template-preview")));
});

test("CHAR templates accept complete tokens and defined blank values remain valid previews", () => {
  const form = editor({ 54: "{{side}}" }, [54], [{ name: "side", value: "" }]);
  const input = form.field(54).find((node) => node.type === "input");
  assert.equal(input.props.maxLength, undefined);
  assert.equal(input.props.value, "{{side}}");
  assert.equal(input.props["aria-invalid"], undefined);
  assert.equal(form.field(54).find((node) => node.props?.className === "template-resolved-value").props.children, "(blank)");
  assert(form.field(54).some((node) => node.type === "small" && node.props.children === "One character"));
  form.mode(54, false);
  assert.equal(form.field(54).find((node) => node.type === "input").props.value, "{{side}}", "switching to literal does not truncate CHAR text");
  assert.equal(form.field(54).find((node) => node.type === "input").props.maxLength, 1);
});
