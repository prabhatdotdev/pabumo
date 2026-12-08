import type { DictionaryMember, FixDictionary, MessageFields } from "./types";

export interface DraftField { id: string; tag: number; value: string; template?: true }
export interface DraftGroup { id: string; tag: number; entries: DraftScope[] }
export interface DraftComponent { name: string; scope: DraftScope }
export interface DraftScope { id: string; fields: DraftField[]; groups: DraftGroup[]; components: DraftComponent[] }
type LeafMember = Exclude<DictionaryMember, { kind: "component" }>;

let nextId = 0;
const id = () => `draft-${++nextId}`;

export function cloneScope(scope: DraftScope): DraftScope {
  return {
    id: id(),
    fields: scope.fields.map((field) => ({ ...field, id: id() })),
    groups: scope.groups.map((group) => ({ ...group, id: id(), entries: group.entries.map(cloneScope) })),
    components: scope.components.map((component) => ({ name: component.name, scope: cloneScope(component.scope) })),
  };
}

export function scopeMembers(members: DictionaryMember[], dictionary: FixDictionary, path: string[] = []): { member: LeafMember; path: string[] }[] {
  return members.flatMap((member) => member.kind === "component"
    ? scopeMembers(dictionary.components[member.name] || [], dictionary, [...path, member.name])
    : [{ member, path }]);
}

export function scopeFields(scope: DraftScope): DraftField[] {
  return [...scope.fields, ...scope.components.flatMap((component) => scopeFields(component.scope))];
}

export function scopeGroups(scope: DraftScope): DraftGroup[] {
  return [...scope.groups, ...scope.components.flatMap((component) => scopeGroups(component.scope))];
}

export function createScope(members: DictionaryMember[], dictionary: FixDictionary, msgType: string, groupTag?: number, delimiterTag?: number, presets = true): DraftScope {
  let scope: DraftScope = { id: id(), fields: [], groups: [], components: [] };
  for (const member of members) {
    if (!member.required) continue;
    if (member.kind === "field") scope.fields.push({ id: id(), tag: member.tag, value: "" });
    else if (member.kind === "component") scope.components.push({ name: member.name, scope: createScope(dictionary.components[member.name] || [], dictionary, msgType, groupTag, undefined, presets) });
    else scope.groups.push({ id: id(), tag: member.tag, entries: [createScope(member.members, dictionary, msgType, member.tag, member.delimiterTag, presets)] });
  }
  if (delimiterTag && !scopeFields(scope).some((field) => field.tag === delimiterTag)) scope = addMember(scope, members, dictionary, msgType, delimiterTag, "field", groupTag, presets);
  if (presets && msgType === "R" && groupTag === 146 && scopeMembers(members, dictionary).some(({ member }) => member.kind === "field" && member.tag === 537)) {
    if (!scopeFields(scope).some((field) => field.tag === 537)) scope.fields.push({ id: id(), tag: 537, value: "0" });
  }
  return scope;
}

export function addMember(scope: DraftScope, members: DictionaryMember[], dictionary: FixDictionary, msgType: string, tag: number, kind: "field" | "group", groupTag?: number, presets = true): DraftScope {
  const found = scopeMembers(members, dictionary).find(({ member }) => member.kind === kind && member.tag === tag);
  if (!found) return scope;
  function add(current: DraftScope, currentMembers: DictionaryMember[], path: string[]): DraftScope {
    if (path.length) {
      const [name, ...rest] = path;
      const componentMembers = dictionary.components[name] || [];
      const existing = current.components.find((component) => component.name === name);
      const next = add(existing?.scope || createScope(componentMembers, dictionary, msgType, groupTag, undefined, presets), componentMembers, rest);
      return { ...current, components: existing ? current.components.map((component) => component.name === name ? { name, scope: next } : component) : [...current.components, { name, scope: next }] };
    }
    const member = currentMembers.find((item) => item.kind === kind && item.tag === tag);
    if (!member || member.kind === "component") return current;
    if (member.kind === "field") return current.fields.some((field) => field.tag === tag) ? current : { ...current, fields: [...current.fields, { id: id(), tag, value: "" }] };
    return current.groups.some((group) => group.tag === tag) ? current : { ...current, groups: [...current.groups, { id: id(), tag, entries: [createScope(member.members, dictionary, msgType, tag, member.delimiterTag, presets)] }] };
  }
  return add(scope, members, found.path);
}

export function serializeScope(scope: DraftScope): MessageFields {
  return {
    fields: scopeFields(scope).filter((field) => field.value !== "").map(({ tag, value }) => ({ tag, value })),
    groups: scopeGroups(scope).map(({ tag, entries }) => ({ tag, entries: entries.map(serializeScope) })),
  };
}

export function unavailableFields(members: DictionaryMember[], dictionary: FixDictionary) {
  return scopeMembers(members, dictionary).filter(({ member }) => member.kind === "field" && dictionary.fields[member.tag]?.editable === false);
}

// Saving keeps selected blank rows. Sending deliberately omits them in serializeScope.
export function draftMessage(msgType: string, scope: DraftScope, dictionary?: FixDictionary, redact = false): MessageFields & { msgType: string } {
  function body(current: DraftScope): MessageFields {
    return {
      fields: scopeFields(current).map(({ tag, value, template }) => ({ tag, value: redact && dictionary?.fields[tag]?.sensitive ? "" : value, ...(template ? { template } : {}) })),
      groups: scopeGroups(current).map(({ tag, entries }) => ({ tag, entries: entries.map(body) })),
    };
  }
  return { msgType, ...body(scope) };
}

export function draftFingerprint(msgType: string, scope: DraftScope): string {
  function canonical(body: MessageFields): MessageFields {
    return {
      fields: [...body.fields].sort((a, b) => a.tag - b.tag),
      groups: [...body.groups].sort((a, b) => a.tag - b.tag).map((group) => ({ ...group, entries: group.entries.map(canonical) })),
    };
  }
  return JSON.stringify({ msgType, ...canonical(draftMessage(msgType, scope)) });
}

// Component ownership is virtual in the API. Rebuild it from the dictionary,
// without applying new-request presets to omitted optional saved fields.
export function hydrateScope(members: DictionaryMember[], dictionary: FixDictionary, msgType: string, body: MessageFields, groupTag?: number, delimiterTag?: number): DraftScope {
  const empty = (): DraftScope => ({ id: id(), fields: [], groups: [], components: [] });
  let scope = empty();
  const available = scopeMembers(members, dictionary);
  const seen = new Set<number>();
  function update(current: DraftScope, path: string[], apply: (owner: DraftScope) => DraftScope): DraftScope {
    if (!path.length) return apply(current);
    const [name, ...rest] = path;
    const existing = current.components.find((component) => component.name === name);
    const next = { name, scope: update(existing?.scope || empty(), rest, apply) };
    return { ...current, components: existing ? current.components.map((component) => component.name === name ? next : component) : [...current.components, next] };
  }
  for (const field of body.fields) {
    const found = available.find(({ member }) => member.kind === "field" && member.tag === field.tag);
    if (!found || !dictionary.fields[field.tag]?.editable || seen.has(field.tag) || typeof field.value !== "string") throw new Error(`Saved field ${field.tag} is unavailable or duplicated in this scope.`);
    if (field.template !== undefined && (field.template !== true || dictionary.fields[field.tag]?.sensitive)) throw new Error(`Saved field ${field.tag} has invalid template mode.`);
    seen.add(field.tag);
    scope = update(scope, found.path, (owner) => ({ ...owner, fields: [...owner.fields, { id: id(), ...field }] }));
  }
  for (const group of body.groups) {
    const found = available.find(({ member }) => member.kind === "group" && member.tag === group.tag);
    if (!found || found.member.kind !== "group" || seen.has(group.tag)) throw new Error(`Saved group ${group.tag} is unavailable or duplicated in this scope.`);
    seen.add(group.tag);
    const member = found.member;
    const entries = group.entries.map((entry) => hydrateScope(member.members, dictionary, msgType, entry, group.tag, member.delimiterTag));
    scope = update(scope, found.path, (owner) => ({ ...owner, groups: [...owner.groups, { id: id(), tag: group.tag, entries }] }));
  }
  return scope;
}
