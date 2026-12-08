"use client";

import { useRef, useState } from "react";
import type { Command, Config } from "../lib/types";
import type { ConfigEditor } from "../lib/use-config-profiles";
import type { SecretKey } from "../lib/use-config-draft";
import { Field, Icon } from "./ui";

export function SettingsPanel({ config, editor, running, busy, command }: { config: Config; editor: ConfigEditor; running: boolean; busy: boolean; command: Command }) {
  const draft = editor.draft!;
  const update = editor.update;
  const resetDialog = useRef<HTMLDialogElement>(null);
  const [resetTarget, setResetTarget] = useState<{ id: string; revision: number; name: string; sender: string; target: string } | null>(null);
  const [resetError, setResetError] = useState(false);
  async function saveConnection(event: React.FormEvent) { event.preventDefault(); await editor.save(); }

  function secretField(key: SecretKey, label: string, present: boolean) {
    return <div className="secret-field" key={key}><Field label={label}><input id={`settings-${key}`} type="password" autoComplete="new-password" value={editor.secrets[key] ?? ""} placeholder={editor.secrets[key] === "" ? "Will be cleared on save" : present ? "Set in engine memory · leave blank to keep" : "Not set"} onChange={(e) => editor.secret(key, e.target.value)} /></Field><button type="button" className="text-button clear-secret" disabled={editor.secrets[key] === ""} onClick={() => editor.secret(key, "")}>Clear</button></div>;
  }

  return <section className="panel settings-section settings-panel"><h2>Session details · {editor.profile?.name}{editor.dirty ? " · Unsaved changes" : ""}</h2>
      <form onSubmit={saveConnection}><fieldset disabled={running || busy || editor.working}>
        <div className="form-two-cols"><Field label="SenderSubID (optional)"><input id="settings-sender-sub-id" value={draft.senderSubId} onChange={(e) => update("senderSubId", e.target.value)} spellCheck={false} /></Field><Field label="TargetSubID (optional)"><input id="settings-target-sub-id" value={draft.targetSubId} onChange={(e) => update("targetSubId", e.target.value)} spellCheck={false} /></Field></div>
        <Field label="Username (optional)"><input id="settings-username" value={draft.username} onChange={(e) => update("username", e.target.value)} autoComplete="off" /></Field>
        {secretField("password", "Password (optional)", draft.hasPassword)}
        <h3 className="settings-subheading">TLS certificates</h3>
        <Field label="Truststore path"><input id="settings-truststore-path" value={draft.tlsTrustStorePath} onChange={(e) => update("tlsTrustStorePath", e.target.value)} placeholder="/path/to/truststore.p12" spellCheck={false} /></Field>
        {secretField("tlsTrustStorePassword", "Truststore password", draft.hasTrustStorePassword)}
        <Field label="Keystore path (optional client certificate)"><input id="settings-keystore-path" value={draft.tlsKeyStorePath} onChange={(e) => update("tlsKeyStorePath", e.target.value)} placeholder="/path/to/keystore.p12" spellCheck={false} /></Field>
        {secretField("tlsKeyStorePassword", "Keystore password", draft.hasKeyStorePassword)}
        <button className="button primary" type="submit" disabled={editor.conflict}><Icon name="save" />Save session details</button>
      </fieldset><p className="form-note" role="status">{running ? "Stop the session to edit these settings." : editor.notice ? editor.notice : "Passwords stay in engine memory and are never saved to configuration."}</p></form>
      <div className="reset-section"><h3>Sequence recovery</h3><p className="form-note">Sequences and replay messages persist between sessions. Reset clears only the selected configuration’s current session history.</p><button className="button small" type="button" disabled={running || busy || editor.working || editor.conflict} onClick={() => { if (!editor.activeId || !editor.activeRevision || !editor.activeName) return; setResetTarget({ id: editor.activeId, revision: editor.activeRevision, name: editor.activeName, sender: config.senderCompId, target: config.targetCompId }); setResetError(false); resetDialog.current?.showModal(); }}><Icon name="refresh" size={14} />Reset sequences</button></div>
      <dialog className="response-dialog reset-dialog" ref={resetDialog} aria-labelledby="reset-title" aria-describedby="reset-description" onCancel={() => resetDialog.current?.close()}>
        <div className="dialog-heading"><h2 id="reset-title">Reset sequence numbers?</h2><button className="icon-button" type="button" aria-label="Close reset confirmation" onClick={() => resetDialog.current?.close()}><Icon name="close" size={20} /></button></div>
        <p id="reset-description" className="form-note">This permanently deletes sequence numbers and replay messages for <strong>{resetTarget?.name}: {resetTarget?.sender} → {resetTarget?.target}</strong>. This cannot be undone.</p>
        {resetError ? <p className="library-error" role="alert">Sequence reset failed. The session or configuration may have changed. Cancel and reopen this confirmation after checking the active configuration.</p> : null}
        <div className="dialog-actions"><button className="button" type="button" autoFocus onClick={() => resetDialog.current?.close()}>Cancel</button><button className="button primary" type="button" disabled={running || busy || editor.working || editor.conflict || !resetTarget} onClick={async () => { if (!resetTarget) return; if (await command("/session/reset", { confirmed: true, expectedProfileId: resetTarget.id, expectedRevision: resetTarget.revision })) resetDialog.current?.close(); else setResetError(true); }}>{busy ? "Resetting…" : "Confirm reset"}</button></div>
      </dialog>
  </section>;
}
