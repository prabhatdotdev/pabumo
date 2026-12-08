"use client";

import { useMemo, useRef, useState } from "react";
import type { FixDictionary, TrafficEvent } from "../lib/types";
import { Icon, time } from "./ui";

const sessionNames: Record<string, string> = { "0": "Heartbeat", "1": "TestRequest", "2": "ResendRequest", "3": "Reject", "4": "SequenceReset", "5": "Logout", A: "Logon" };

export function TrafficPanel({ events, dictionary }: { events: TrafficEvent[]; dictionary: FixDictionary | null }) {
  const messageNames = useMemo(() => ({ ...sessionNames, ...Object.fromEntries(dictionary?.messages.map((message) => [message.msgType, message.name]) || []) }), [dictionary]);
  const [filter, setFilter] = useState("all");
  const [view, setView] = useState<"raw" | "fields">("raw");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [copyNotice, setCopyNotice] = useState<{ id: number; raw: string; message: string; failed: boolean } | null>(null);
  const copyAttempt = useRef(0);
  const search = query.trim().toLowerCase();
  const filtered = useMemo(() => events.filter((event) => (filter === "all" || event.category === filter) && (!search || [event.raw, event.msgType, messageNames[event.msgType] || "System", ...event.fields.flatMap((field) => [String(field.tag), field.name, field.value])].some((value) => value.toLowerCase().includes(search)))), [events, filter, search, messageNames]);
  const selected = events.find((event) => event.id === selectedId);

  function inspect(id: number | null) { ++copyAttempt.current; setCopyNotice(null); setSelectedId(id); }

  async function copyRaw() {
    if (!selected) return;
    const attempt = ++copyAttempt.current;
    setCopyNotice(null);
    try {
      await navigator.clipboard.writeText(selected.raw);
      if (attempt === copyAttempt.current) setCopyNotice({ id: selected.id, raw: selected.raw, message: "Copied raw message.", failed: false });
    } catch {
      if (attempt === copyAttempt.current) setCopyNotice({ id: selected.id, raw: selected.raw, message: "Copy failed. Select the message in Raw view and copy it manually.", failed: true });
    }
  }
  return <section className="panel traffic-panel">
    <div className="traffic-toolbar"><div className="traffic-title"><h2 className="sr-only">Traffic</h2><div className="traffic-controls" role="group" aria-label="Traffic filter">{["all", "application", "session"].map((value) => <button type="button" key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{value[0].toUpperCase() + value.slice(1)}</button>)}</div></div><div className="traffic-controls" role="group" aria-label="Message view"><button type="button" aria-pressed={view === "raw"} onClick={() => setView("raw")}>Raw</button><button type="button" aria-pressed={view === "fields"} onClick={() => setView("fields")}>Fields</button></div><label className="traffic-search"><span>Search traffic</span><input id="traffic-search" type="search" value={query} placeholder="Symbol, tag, message type or request ID…" onChange={(event) => setQuery(event.target.value)} /></label></div>
    <div className="traffic-table-scroll"><table className="data-table traffic-table"><thead><tr><th>Time</th><th>Direction</th><th>Type</th><th>Seq</th><th>Message</th></tr></thead><tbody>{filtered.map((event) => <tr key={event.id} className={selectedId === event.id ? "selected" : ""}>
      <td className="mono">{time(event.timestamp)}</td><td><span className={`direction ${event.direction}`}>{event.direction === "in" ? <Icon name="arrowIn" size={13} /> : event.direction === "out" ? <Icon name="arrowOut" size={13} /> : null}{event.direction === "in" ? "Inbound" : event.direction === "out" ? "Outbound" : "System"}</span></td><td>{messageNames[event.msgType] || event.msgType || "System"}</td><td className="mono">{event.sequence ?? "—"}</td><td><button className="table-link raw-preview" onClick={() => inspect(selectedId === event.id ? null : event.id)} aria-expanded={selectedId === event.id} aria-label={`Inspect ${messageNames[event.msgType] || event.msgType || "system event"} ${event.id}`}>{view === "raw" ? event.raw : event.fields.map((field) => `${field.name || field.tag}=${field.value}`).join(" · ")}</button></td>
    </tr>)}</tbody></table>{filtered.length === 0 ? <div className="empty-state traffic-empty"><span>No traffic to display.</span><span>{events.length ? "No messages match this filter." : "Start a session to see FIX messages here."}</span></div> : null}</div>
    {selected ? <div className="traffic-inspector"><div className="detail-title"><strong>{messageNames[selected.msgType] || selected.msgType || "System event"}</strong><span>{selected.timestamp}</span><button className="button small traffic-copy-action" type="button" onClick={() => void copyRaw()}>Copy raw</button><button className="icon-button" aria-label="Close message inspector" onClick={() => inspect(null)}><Icon name="close" size={15} /></button></div>{copyNotice?.id === selected.id && copyNotice.raw === selected.raw ? <p className="form-note traffic-copy-notice" role={copyNotice.failed ? "alert" : "status"}>{copyNotice.message}</p> : null}{view === "raw" ? <textarea id="traffic-raw" className="traffic-raw" aria-label="Raw message" value={selected.raw} readOnly rows={6} wrap="soft" spellCheck={false} /> : <div className="table-scroll"><table className="data-table fields-table"><thead><tr><th>Tag</th><th>Field</th><th>Value</th></tr></thead><tbody>{selected.fields.map((field, index) => <tr key={index}><td className="mono">{field.tag}</td><td>{field.name}</td><td className="mono">{field.value}</td></tr>)}</tbody></table></div>}</div> : null}
  </section>;
}
