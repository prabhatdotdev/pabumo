import type { FixDictionary, MessageFields } from "../lib/types";

export function MessageDetails({ body, dictionary }: { body: MessageFields; dictionary: FixDictionary | null }) {
  return <div className="message-details">
    {body.fields?.length ? <dl>{body.fields.map((field) => <div key={field.tag}><dt>{dictionary?.fields[field.tag]?.name || "Field"} <span>({field.tag})</span></dt><dd>{dictionary?.fields[field.tag]?.sensitive ? "[REDACTED]" : field.value}</dd></div>)}</dl> : null}
    {body.groups?.map((group) => <div className="message-detail-group" key={group.tag}><h3>{dictionary?.fields[group.tag]?.name || "Group"} ({group.tag}) · {group.entries.length} {group.entries.length === 1 ? "entry" : "entries"}</h3>{group.entries.map((entry, index) => <div className="message-detail-entry" key={index}><span>Entry {index + 1}</span><MessageDetails body={entry} dictionary={dictionary} /></div>)}</div>)}
  </div>;
}
