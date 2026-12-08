import type { CollectionVariable, FixDictionary, MessageFields, ValidationIssue } from "./types";

const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function checkCollectionVariables(value: unknown): CollectionVariable[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error("A collection supports at most 100 variables.");
  const names = new Set<string>();
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== 2 || !Object.hasOwn(row, "name") || !Object.hasOwn(row, "value")) throw new Error("Variables require only name and value properties.");
    if (typeof row.name !== "string" || !identifier.test(row.name)) throw new Error("Variable names must start with a letter or underscore and contain at most 64 letters, digits or underscores.");
    if (names.has(row.name)) throw new Error(`Variable "${row.name}" is duplicated.`);
    names.add(row.name);
    if (typeof row.value !== "string" || row.value.length > 4096 || /[^\x20-\x7e]/.test(row.value)) throw new Error(`Variable "${row.name}" requires at most 4,096 printable ASCII characters.`);
  }
  return value as CollectionVariable[];
}

export function resolveTemplate(text: string, variables: CollectionVariable[]): { value: string } | { error: string } {
  const values = new Map(variables.map(({ name, value }) => [name, value]));
  let value = "", cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("{{", cursor), strayEnd = text.indexOf("}}", cursor);
    if (strayEnd !== -1 && (start === -1 || strayEnd < start)) return { error: "Malformed placeholder. Use {{name}} with a valid variable name." };
    if (start === -1) { value += text.slice(cursor); break; }
    value += text.slice(cursor, start);
    const end = text.indexOf("}}", start + 2), name = text.slice(start + 2, end === -1 ? text.length : end);
    if (end === -1 || !identifier.test(name)) return { error: "Malformed placeholder. Use {{name}} with a valid variable name." };
    if (!values.has(name)) return { error: `Variable "${name}" is not defined in the selected collection.` };
    value += values.get(name)!;
    if (value.length > 4096) return { error: "Resolved value exceeds 4,096 characters." };
    cursor = end + 2;
  }
  if (value.length > 4096) return { error: "Resolved value exceeds 4,096 characters." };
  if (/[^\x20-\x7e]/.test(value)) return { error: "Resolved value must contain printable ASCII characters only." };
  return { value };
}

export class VariableResolutionError extends Error {
  constructor(public issue: ValidationIssue) { super(issue.message); }
}

export function resolveMessageVariables(message: MessageFields & { msgType: string }, variables: CollectionVariable[], dictionary: FixDictionary): MessageFields & { msgType: string } {
  function body(source: MessageFields, scope: NonNullable<ValidationIssue["scope"]>): MessageFields {
    const fields: MessageFields["fields"] = [];
    for (const field of source.fields) {
      let value = field.value;
      if (field.template) {
        if (dictionary.fields[field.tag]?.sensitive) throw new VariableResolutionError({ message: "Sensitive fields cannot use templates.", scope, tag: field.tag });
        const resolved = resolveTemplate(value, variables);
        if ("error" in resolved) throw new VariableResolutionError({ message: resolved.error, scope, tag: field.tag });
        value = resolved.value;
      }
      if (value !== "") fields.push({ tag: field.tag, value });
    }
    return { fields, groups: source.groups.map((group) => ({ tag: group.tag, entries: group.entries.map((entry, entryIndex) => body(entry, [...scope, { groupTag: group.tag, entryIndex }])) })) };
  }
  return { msgType: message.msgType, ...body(message, []) };
}
