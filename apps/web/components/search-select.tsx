"use client";

import { useEffect, useRef, useState } from "react";

export interface SearchOption { value: string; label: string; search?: string; disabled?: boolean }
const normalize = (value: string) => value.toLowerCase().replace(/\s/g, "");

export function SearchSelect({ id, label, options, value, placeholder = "Search…", disabled = false, onSelect }: { id: string; label: string; options: SearchOption[]; value: string; placeholder?: string; disabled?: boolean; onSelect: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<string | null>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const selected = options.find((option) => option.value === value);
  const search = normalize(query);
  const code = query.replace(/\s/g, "");
  const rank = (option: SearchOption) => option.value === code ? 2 : Number(normalize(option.value) === search);
  const results = options.filter((option) => normalize(`${option.value} ${option.label} ${option.search || ""}`).includes(search)).sort((a, b) => rank(b) - rank(a));
  const enabled = results.filter((option) => !option.disabled);
  const highlighted = enabled.find((option) => option.value === active) || (search ? enabled[0] : undefined);
  const optionId = (option: SearchOption) => `${id}-option-${options.indexOf(option)}`;
  const expanded = open && !disabled;

  useEffect(() => { if (expanded) activeRef.current?.scrollIntoView({ block: "nearest" }); }, [expanded, highlighted?.value]);

  function close() { setOpen(false); setQuery(""); setActive(null); }
  function begin() { setOpen(true); setQuery(""); setActive(null); }
  function select(option: SearchOption) {
    if (disabled || option.disabled) return;
    if (option.value !== value) onSelect(option.value);
    close();
  }

  return <div className="search-select">
    <input id={id} role="combobox" aria-label={label} aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={expanded} aria-controls={expanded ? `${id}-listbox` : undefined} aria-activedescendant={expanded && highlighted ? optionId(highlighted) : undefined} autoComplete="off" spellCheck={false} disabled={disabled} value={expanded ? query : selected?.label || ""} placeholder={expanded ? selected?.label || placeholder : placeholder} onFocus={begin} onClick={() => { if (!open) begin(); }} onBlur={close} onChange={(event) => { setOpen(true); setQuery(event.target.value); setActive(null); }} onKeyDown={(event) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setOpen(true);
        if (enabled.length) {
          const index = enabled.findIndex((option) => option === highlighted);
          const next = event.key === "ArrowDown" ? (index + 1) % enabled.length : index < 0 ? enabled.length - 1 : (index - 1 + enabled.length) % enabled.length;
          setActive(enabled[next].value);
        }
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (expanded && highlighted) select(highlighted);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === "Tab") close();
    }} />
    {expanded ? <div className="search-select-popup"><div id={`${id}-listbox`} role="listbox" aria-label={`${label} choices`}>
      {results.map((option) => <button key={option.value} id={optionId(option)} type="button" role="option" tabIndex={-1} aria-selected={option.value === value} aria-disabled={option.disabled || undefined} disabled={option.disabled} className={`search-select-option${option === highlighted ? " active" : ""}`} ref={option === highlighted ? activeRef : undefined} onPointerDown={(event) => event.preventDefault()} onClick={() => select(option)}>{option.label}</button>)}
    </div>{results.length ? null : <div className="search-select-empty" role="status">No matches found.</div>}</div> : null}
  </div>;
}
