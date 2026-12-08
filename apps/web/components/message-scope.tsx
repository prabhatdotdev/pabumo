"use client";

import type { CollectionVariable, DictionaryField, DictionaryMember, FixDictionary, ValidationIssue } from "../lib/types";
import { addMember, cloneScope, createScope, scopeFields, scopeGroups, scopeMembers, unavailableFields, type DraftField, type DraftScope } from "../lib/message-draft";
import { resolveTemplate } from "../lib/collection-variables";
import { Icon } from "./ui";
import { SearchSelect } from "./search-select";

const hints: Record<string, string> = {
  UTCTIMESTAMP: "YYYYMMDD-HH:MM:SS[.sss] UTC", UTCDATEONLY: "YYYYMMDD", LOCALMKTDATE: "YYYYMMDD",
  UTCTIMEONLY: "HH:MM:SS[.sss] UTC", MONTHYEAR: "YYYYMM, YYYYMMDD, or YYYYMMwN", CHAR: "One character",
  INT: "Whole number", NUMINGROUP: "Whole number", SEQNUM: "Whole number", LENGTH: "Whole number", DAYOFMONTH: "Day 1–31",
  FLOAT: "Decimal", PRICE: "Decimal", PRICEOFFSET: "Decimal", AMT: "Decimal", QTY: "Decimal", PERCENTAGE: "Decimal",
};

function ValueInput({ metadata, field, required, automatic, context, issue, variables, onChange }: { metadata: DictionaryField; field: DraftField; required: boolean; automatic: boolean; context: string; issue?: string; variables: CollectionVariable[]; onChange: (value: string) => void }) {
  const values = metadata.values.length ? metadata.values : metadata.type === "BOOLEAN" ? [{ value: "Y", description: "Yes" }, { value: "N", description: "No" }] : [];
  const label = `${metadata.name} (${field.tag}) in ${context}`;
  const inputId = `${field.id}-value`;
  const errorId = issue ? `${inputId}-error` : undefined;
  const accessibility = { "data-field-value": true, "aria-invalid": issue ? true : undefined, "aria-describedby": errorId } as const;
  if (!metadata.editable) return <input {...accessibility} id={inputId} aria-label={label} disabled value="Unavailable: encoded data/length" />;
  if (metadata.sensitive) return <input {...accessibility} id={inputId} aria-label={label} type="password" autoComplete="off" required={required && !automatic} value={field.value} onChange={(event) => onChange(event.target.value)} />;
  if (field.template) {
    const resolved = resolveTemplate(field.value, variables);
    const hintId = `${inputId}-template-hint`;
    return <><input {...accessibility} id={inputId} aria-label={label} aria-describedby={[hintId, errorId].filter(Boolean).join(" ")} aria-invalid={Boolean(issue || "error" in resolved) || undefined} type="text" autoComplete="off" spellCheck={false} required={required && !automatic} value={field.value} placeholder="Use {{name}} or text with {{name}}" onChange={(event) => onChange(event.target.value)} /><small id={hintId} className={`template-preview${"error" in resolved ? " field-error" : ""}`}>{"error" in resolved ? resolved.error : <>Resolved value: <span className="template-resolved-value">{resolved.value === "" ? "(blank)" : resolved.value}</span></>}</small>{hints[metadata.type] ? <small>{hints[metadata.type]}</small> : null}</>;
  }
  if (values.length) {
    const multiple = metadata.type.startsWith("MULTIPLE");
    const currentValues = multiple ? field.value ? field.value.split(" ") : [] : field.value ? [field.value] : [];
    const unmatched = [...new Set(currentValues.filter((value) => !values.some((option) => option.value === value)))];
    return <select {...accessibility} id={inputId} aria-label={label} required={required && !automatic} multiple={multiple} size={multiple ? Math.min(values.length, 4) : undefined} value={multiple ? field.value ? field.value.split(" ") : [] : field.value} onChange={(event) => onChange(multiple ? Array.from(event.target.selectedOptions, (option) => option.value).join(" ") : event.target.value)}>
      {!multiple ? <option value="">Select a value</option> : null}
      {unmatched.map((value) => <option key={value} value={value}>{value} — Current value (not in dictionary)</option>)}
      {values.map((value) => <option key={value.value} value={value.value}>{value.value} — {value.description.replaceAll("_", " ")}</option>)}
    </select>;
  }
  if (metadata.type === "STRING" && (metadata.name === "Text" || metadata.name.endsWith("SecurityDesc"))) {
    const invalid = /[^\x20-\x7e]/.test(field.value);
    const hintId = `${inputId}-hint`;
    return <><textarea {...accessibility} id={inputId} aria-label={label} aria-describedby={[hintId, errorId].filter(Boolean).join(" ")} aria-invalid={invalid || Boolean(issue) || undefined} rows={3} wrap="soft" autoComplete="off" spellCheck={false} required={required && !automatic} value={field.value} placeholder="Enter value" onChange={(event) => onChange(event.target.value)} /><small id={hintId} className={invalid ? "field-error" : undefined} role={invalid ? "alert" : undefined}>{invalid ? "Use printable ASCII only. Line breaks and control characters are not allowed." : "One FIX value. Text wraps visually; line breaks are not allowed."}</small></>;
  }
  return <input {...accessibility} id={inputId} aria-label={label} type="text" autoComplete="off" spellCheck={false} required={required && !automatic} maxLength={metadata.type === "CHAR" ? 1 : undefined} inputMode={["FLOAT", "PRICE", "PRICEOFFSET", "AMT", "QTY", "PERCENTAGE"].includes(metadata.type) ? "decimal" : ["INT", "NUMINGROUP", "SEQNUM", "LENGTH", "DAYOFMONTH"].includes(metadata.type) ? "numeric" : undefined} value={field.value} placeholder={automatic ? "Generated automatically on send" : hints[metadata.type] || "Enter value"} onChange={(event) => onChange(event.target.value)} />;
}

function focusEntry(id: string) {
  requestAnimationFrame(() => {
    const entry = document.getElementById(id);
    if (!entry) return;
    for (let parent: HTMLElement | null = entry; parent; parent = parent.parentElement) {
      if (parent.tagName === "DETAILS") (parent as HTMLDetailsElement).open = true;
    }
    (entry.querySelector<HTMLElement>("[data-field-value]:enabled") || entry.querySelector<HTMLElement>("summary"))?.focus();
  });
}

export function MessageScope({ scope, members, dictionary, msgType, context, onChange, groupTag, delimiterTag, showActions = true, issue, path = [], variables = [] }: { scope: DraftScope; members: DictionaryMember[]; dictionary: FixDictionary; msgType: string; context: string; onChange: (scope: DraftScope) => void; groupTag?: number; delimiterTag?: number; showActions?: boolean; issue?: ValidationIssue; path?: NonNullable<ValidationIssue["scope"]>; variables?: CollectionVariable[] }) {
  const flatMembers = scopeMembers(members, dictionary);
  const usedFields = new Set(scopeFields(scope).map((field) => field.tag));
  const usedGroups = new Set(scopeGroups(scope).map((group) => group.tag));
  const directFields = members.filter((member) => member.kind === "field");
  const availableFields = flatMembers.filter(({ member }) => member.kind === "field" && !usedFields.has(member.tag));
  const availableGroups = flatMembers.filter(({ member }) => member.kind === "group" && !usedGroups.has(member.tag));
  const unavailable = unavailableFields(members, dictionary);
  const scopePath = JSON.stringify(path);
  const issueHere = Boolean(issue?.scope !== undefined && JSON.stringify(issue.scope) === scopePath);

  return <div className="message-scope" data-scope-path={scopePath}>
    {showActions && !path.length ? <div className="field-columns" aria-hidden="true"><span>Field</span><span>Value</span><span>Mode</span></div> : null}
    <div className="message-fields">{scope.fields.map((field) => {
      const metadata = dictionary.fields[field.tag];
      if (!metadata) return null;
      const member = directFields.find((item) => item.tag === field.tag);
      const required = Boolean(member?.required || delimiterTag === field.tag);
      const automatic = (msgType === "R" && field.tag === 131 && groupTag === undefined) || (msgType === "K" && field.tag === 60 && groupTag === undefined);
      const fieldIssue = issueHere && issue?.tag === field.tag ? issue.message : undefined;
      function setTemplate(template: boolean) {
        const { template: _template, ...literal } = field;
        onChange({ ...scope, fields: scope.fields.map((row) => row.id === field.id ? template ? { ...field, template: true } : literal : row) });
      }
      return <div className="message-field-row" key={field.id} data-field-tag={field.tag} data-validation-issue={fieldIssue ? true : undefined}>
        <div className="message-field-identity">
          {required ? <label className="fixed-field-label" id={`${field.id}-tag`} htmlFor={`${field.id}-value`}>
            <span className="mono">{field.tag}</span> · {metadata.name}
          </label> : <SearchSelect id={`${field.id}-tag`} label={`Field selector for ${metadata.name} in ${context}`} value={String(field.tag)} placeholder="Search fields…"
            options={directFields.filter((item) => item.tag === field.tag || !usedFields.has(item.tag)).map((item) => ({
              value: String(item.tag), label: `${item.tag} — ${dictionary.fields[item.tag]?.name}${dictionary.fields[item.tag]?.editable ? "" : " (unavailable: encoded data/length)"}`,
              search: context, disabled: !dictionary.fields[item.tag]?.editable,
            }))}
            onSelect={(value) => onChange({ ...scope, fields: scope.fields.map((row) => {
              if (row.id !== field.id) return row;
              const { template: _template, ...literal } = row;
              return { ...literal, tag: Number(value), value: "" };
            }) })}
          />}
          <div className="field-metadata"><span className="fix-type">{metadata.type}</span>
            {required ? <span className="required-label">{automatic ? "Auto if blank" : "Required"}</span> : null}
          </div>
        </div>
        <div className="message-field-value">
          <ValueInput metadata={metadata} field={field} required={required} automatic={automatic} context={context} issue={fieldIssue} variables={variables}
            onChange={(value) => onChange({ ...scope, fields: scope.fields.map((row) => row.id === field.id ? { ...row, value } : row) })} />
          {fieldIssue ? <small className="field-error" id={`${field.id}-value-error`} role="alert">{fieldIssue}</small> : null}
          {metadata.sensitive ? <small>{field.value ? "Memory only. This value will not be saved." : "Re-enter before sending. Sensitive values are not saved."}</small> : metadata.type.startsWith("MULTIPLE") && !field.template ? <small>Select one or more values.</small> : null}
        </div>
        {metadata.editable && !metadata.sensitive ? <div className="message-field-mode segmented" role="group" aria-label={`Value mode for ${metadata.name} (${field.tag}) in ${context}`}>
          <button type="button" aria-pressed={!field.template} onClick={() => setTemplate(false)}>Literal</button>
          <button type="button" aria-pressed={Boolean(field.template)} onClick={() => setTemplate(true)}>Template</button>
        </div> : null}
        {!required ? <button className="icon-button" type="button" aria-label={`Remove ${metadata.name} from ${context}`} onClick={() => onChange({ ...scope, fields: scope.fields.filter((row) => row.id !== field.id) })}><Icon name="close" size={15} /></button> : null}
      </div>;
    })}</div>
    {scope.components.map((component) => {
      const member = members.find((item) => item.kind === "component" && item.name === component.name);
      const required = Boolean(member?.required || (delimiterTag && scopeFields(component.scope).some((field) => field.tag === delimiterTag)));
      return <fieldset className="message-component" key={component.scope.id}><legend>{component.name}{required ? "" : " (optional)"}</legend>{!required ? <button className="text-button remove-component" type="button" onClick={() => onChange({ ...scope, components: scope.components.filter((item) => item.name !== component.name) })}>Remove {component.name}</button> : null}<MessageScope scope={component.scope} members={dictionary.components[component.name] || []} dictionary={dictionary} msgType={msgType} groupTag={groupTag} delimiterTag={delimiterTag} context={`${context} / ${component.name}`} showActions={false} issue={issue} path={path} variables={variables} onChange={(next) => onChange({ ...scope, components: scope.components.map((item) => item.name === component.name ? { ...item, scope: next } : item) })} /></fieldset>;
    })}
    {scope.groups.map((group) => {
      const member = members.find((item) => item.kind === "group" && item.tag === group.tag);
      if (!member || member.kind !== "group") return null;
      const metadata = dictionary.fields[group.tag];
      const name = metadata?.name || String(group.tag);
      const groupIssue = issueHere && issue?.tag === group.tag ? issue.message : undefined;
      function insertEntry(entry: DraftScope, index: number) {
        if (group.entries.length >= 100) return;
        onChange({ ...scope, groups: scope.groups.map((item) => item.id === group.id ? { ...item, entries: [...item.entries.slice(0, index), entry, ...item.entries.slice(index)] } : item) });
        focusEntry(entry.id);
      }
      return <details className="message-group" key={group.id} open data-group-tag={group.tag} data-scope-path={scopePath} data-validation-issue={groupIssue ? true : undefined}>
        <summary id={`${group.id}-heading`}><Icon name="chevron" size={13} /><span>{name} ({group.tag})</span><span className="group-count" title="Count is calculated from entries">{group.entries.length} {group.entries.length === 1 ? "entry" : "entries"}</span>{member.required ? <span className="required-label">Required</span> : null}</summary>
        <fieldset aria-labelledby={`${group.id}-heading`}>
          {groupIssue ? <p className="field-error" role="alert">{groupIssue}</p> : null}
          {!member.required ? <button className="text-button remove-group" type="button" aria-label={`Remove ${name} from ${context}`} onClick={() => onChange({ ...scope, groups: scope.groups.filter((item) => item.id !== group.id) })}>Remove group</button> : null}
          {group.entries.map((entry, index) => {
            const entryPath = [...path, { groupTag: group.tag, entryIndex: index }];
            return <div className="group-entry-block" key={entry.id}>
              <details className="message-group-entry" id={entry.id} open data-scope-path={JSON.stringify(entryPath)}>
                <summary className="group-entry-heading"><Icon name="chevron" size={12} /><span><span className="sr-only">{name} · </span>Entry {index + 1}</span></summary>
                <MessageScope scope={entry} members={member.members} dictionary={dictionary} msgType={msgType} groupTag={group.tag} delimiterTag={member.delimiterTag} context={`${context} / ${name} entry ${index + 1}`} issue={issue} path={entryPath} variables={variables} onChange={(next) => onChange({ ...scope, groups: scope.groups.map((item) => item.id === group.id ? { ...item, entries: item.entries.map((row) => row.id === entry.id ? next : row) } : item) })} />
              </details>
              <div className="group-entry-actions"><button className="text-button" type="button" aria-label={`Duplicate ${name} entry ${index + 1} in ${context}`} disabled={group.entries.length >= 100} onClick={() => insertEntry(cloneScope(entry), index + 1)}>Duplicate entry</button><button className="icon-button" type="button" aria-label={`Remove ${name} entry ${index + 1} from ${context}`} disabled={member.required && group.entries.length === 1} onClick={() => onChange({ ...scope, groups: scope.groups.map((item) => item.id === group.id ? { ...item, entries: item.entries.filter((row) => row.id !== entry.id) } : item).filter((item) => item.entries.length > 0) })}><Icon name="close" size={15} /></button></div>
            </div>;
          })}
          <button className="text-button" type="button" aria-label={`Add ${name} entry in ${context}`} disabled={group.entries.length >= 100} onClick={() => insertEntry(createScope(member.members, dictionary, msgType, group.tag, member.delimiterTag), group.entries.length)}><Icon name="plus" />Add entry</button>
        </fieldset>
      </details>;
    })}
    {showActions ? <div className="message-add-controls">
      {availableFields.length ? <SearchSelect id={`${scope.id}-add-field`} label={`Add field in ${context}`} value="" placeholder="Add field…" options={availableFields.map(({ member, path }) => ({ value: String(member.tag), label: `${member.tag} — ${dictionary.fields[member.tag]?.name}${path.length ? ` · ${path.join(" / ")}` : ""}${dictionary.fields[member.tag]?.editable ? "" : " (unavailable: encoded data/length)"}`, disabled: !dictionary.fields[member.tag]?.editable }))} onSelect={(value) => onChange(addMember(scope, members, dictionary, msgType, Number(value), "field", groupTag))} /> : null}
      {availableGroups.length ? <SearchSelect id={`${scope.id}-add-group`} label={`Add group in ${context}`} value="" placeholder="Add repeating group…" options={availableGroups.map(({ member, path }) => ({ value: String(member.tag), label: `${member.tag} — ${dictionary.fields[member.tag]?.name}${path.length ? ` · ${path.join(" / ")}` : ""}` }))} onSelect={(value) => onChange(addMember(scope, members, dictionary, msgType, Number(value), "group", groupTag))} /> : null}
      {unavailable.length ? <details className="unavailable-fields"><summary>Encoded data and length fields unavailable</summary><p>{unavailable.map(({ member }) => `${dictionary.fields[member.tag]?.name} (${member.tag})`).join(", ")}</p></details> : null}
    </div> : null}
  </div>;
}
