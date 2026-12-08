"use client";

import { useEffect, useRef } from "react";
import type { Command, FixDictionary } from "../lib/types";
import type { RequestEditor } from "../lib/use-request-editor";
import { MessageScope } from "./message-scope";
import { SearchSelect } from "./search-select";
import { Icon } from "./ui";

export function focusValidationIssue(form: HTMLFormElement, summary: HTMLElement | null) {
  const target = form.querySelector<HTMLElement>('[data-validation-issue="true"]');
  if (!target) { summary?.focus(); return; }
  for (let ancestor: HTMLElement | null = target; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.tagName === "DETAILS") (ancestor as HTMLDetailsElement).open = true;
  }
  (target.querySelector<HTMLElement>('[data-field-value]:not(:disabled)') || target.querySelector<HTMLElement>("summary") || summary)?.focus();
}

interface MessagePanelProps {
  dictionary: FixDictionary;
  enabled: boolean;
  busy: boolean;
  command: Command;
  editor: RequestEditor;
  collectionName?: string;
  onSent: () => void;
}

export function MessagePanel({ dictionary, enabled, busy, command, editor, collectionName, onSent }: MessagePanelProps) {
  const form = useRef<HTMLFormElement>(null);
  const summary = useRef<HTMLParagraphElement>(null);
  const issue = editor.validation && !editor.validation.valid ? editor.validation.issue : undefined;
  useEffect(() => {
    if (issue && !editor.working && form.current) focusValidationIssue(form.current, summary.current);
  }, [issue, editor.working]);

  const { draft, active, dirty, sent, variableCollection } = editor;
  if (!draft) return <section className="panel message-panel"><h1>Untitled request</h1><p className="form-note">Preparing the draft…</p></section>;
  const { msgType, scope } = draft;
  const message = dictionary.messages.find((item) => item.msgType === msgType)!;
  const currentCollection = variableCollection?.name || "None";
  const locked = busy || editor.working;

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (enabled && !locked && await editor.send(command)) onSent();
  }

  return <section className="panel message-panel request-editor" aria-labelledby="request-title">
    <form ref={form} onSubmit={send} noValidate aria-describedby={issue ? "message-validation-summary" : undefined}>
      <div className="request-scroll">
        <header className="draft-toolbar">
          <div className="draft-heading">
            {active && <span className="request-collection">{variableCollection?.name || collectionName || "Collection"}</span>}
            <div className="draft-title">
              <h1 id="request-title">{active?.name || "Untitled request"}</h1>
              <span className={`draft-state${dirty ? " dirty" : ""}`} role="status">{dirty ? "Unsaved changes" : active ? "Saved" : "New draft"}</span>
            </div>
          </div>
          <div className="draft-actions">
            <button className="text-button" type="button" disabled={locked} onClick={editor.requestNew}><Icon name="plus" size={14} />New request</button>
            <button className="button small" type="button" disabled={editor.working} onClick={() => editor.save()}><Icon name="save" size={14} />Save</button>
            <button className="text-button" type="button" disabled={editor.working} onClick={editor.saveAs}>Save as…</button>
          </div>
        </header>
        {editor.error && <div className="library-error" role="alert"><p>{editor.error}</p>
          {editor.conflict === "content" && <div className="library-error-actions">
            <button className="text-button" type="button" disabled={editor.working || !active} onClick={editor.reload}>Reload saved request</button>
            <button className="text-button" type="button" disabled={editor.working} onClick={editor.saveAs}>Save as…</button>
          </div>}
        </div>}
        {editor.notice && <p className="draft-notice" role="status">{editor.notice}</p>}
        {editor.validation && <p ref={summary} id="message-validation-summary" className={`message-validation ${editor.validation.valid ? "valid" : "invalid"}`} role={editor.validation.valid ? "status" : "alert"} tabIndex={-1}>{editor.validation.valid ? "Draft valid." : editor.validation.issue.message}</p>}
        <fieldset disabled={locked}>
          <div className="request-options">
            <div className="message-type-row">
              <label htmlFor="message-type">MsgType (35)</label>
              <SearchSelect id="message-type" label="MsgType (35)" value={msgType} placeholder="Search message types…" options={dictionary.messages.map((item) => ({ value: item.msgType, label: `${item.msgType} — ${item.name}` }))} onSelect={editor.requestType} />
            </div>
            <details className="request-variables">
              <summary>Variables <strong>{currentCollection}</strong><Icon name="chevron" size={13} /></summary>
              {active ? <p className="form-note">Saved requests use their parent collection’s variables.</p> : <div className="field">
                <label htmlFor="variables-collection">Variables collection</label>
                <SearchSelect id="variables-collection" label="Variables collection" value={editor.variableCollectionId} placeholder="Search collections…" options={[{ value: "", label: "None" }, ...editor.collections.map((item) => ({ value: item.id, label: item.name }))]} onSelect={editor.changeVariableCollection} />
              </div>}
            </details>
            <button className="text-button reset-draft" type="button" onClick={editor.requestReset}><Icon name="refresh" size={14} />Reset draft</button>
          </div>
          <MessageScope scope={scope} members={message.members} dictionary={dictionary} msgType={msgType} context={message.name} issue={issue} variables={editor.variables} onChange={editor.changeScope} />
        </fieldset>
      </div>
      <div className="message-submit">
        <button className={enabled ? "button" : "button primary"} type="button" disabled={locked} onClick={() => void editor.validate()}>Validate</button>
        <button className={enabled ? "button primary" : "button"} type="submit" disabled={!enabled || locked} aria-describedby="message-send-status"><Icon name="send" size={15} />Send message</button>
        <span id="message-send-status" className="form-note" role="status">
          {editor.validating ? "Validating draft…" : !enabled ? "Log on to send this message." : sent ? "Sent locally. Check Message history or Traffic for replies." : "Send uses this draft without saving it."}
        </span>
      </div>
    </form>
  </section>;
}
