"use client";

import type { ConfigEditor } from "../lib/use-config-profiles";
import { ProfileControls } from "./profile-controls";
import { Field, Icon } from "./ui";

export function ConnectionPanel({ editor, running, busy }: { editor: ConfigEditor; running: boolean; busy: boolean }) {
  const draft = editor.draft!;
  const update = editor.update;
  async function save(event: React.FormEvent) { event.preventDefault(); await editor.save(); }

  return <aside className="connection-panel panel">
    <h2>Connection</h2>
    <form onSubmit={save}>
      <fieldset disabled={running || busy || editor.working}>
        <ProfileControls editor={editor} />
        <div className="host-fields">
          <Field label="Host"><input id="connection-host" value={draft.host} onChange={(e) => update("host", e.target.value)} required spellCheck={false} /></Field>
          <Field label="Port"><input id="connection-port" type="number" min="1" max="65535" value={draft.port} onChange={(e) => update("port", Number(e.target.value))} required /></Field>
        </div>
        <Field label="SenderCompID"><input id="connection-sender-comp-id" value={draft.senderCompId} onChange={(e) => update("senderCompId", e.target.value)} required spellCheck={false} /></Field>
        <Field label="TargetCompID"><input id="connection-target-comp-id" value={draft.targetCompId} onChange={(e) => update("targetCompId", e.target.value)} required spellCheck={false} /></Field>
        <Field label="OnBehalfOfCompID (115, optional)" hint="Identifies the firm originating application messages. Leave blank to omit."><input id="connection-on-behalf-of-comp-id" value={draft.onBehalfOfCompId} onChange={(e) => update("onBehalfOfCompId", e.target.value)} maxLength={1024} pattern={"[A-Za-z0-9_.\\-]+"} spellCheck={false} /></Field>
        <Field label="Heartbeat interval"><span className="unit-input"><input id="connection-heartbeat-interval" type="number" min="1" max="3600" value={draft.heartbeatInterval} onChange={(e) => update("heartbeatInterval", Number(e.target.value))} required /><span>s</span></span></Field>
        <div className="field"><span id="transport-label">Transport</span><div className="segmented" role="group" aria-labelledby="transport-label">
          <button type="button" aria-pressed={!draft.tlsEnabled} onClick={() => update("tlsEnabled", false)}>TCP</button>
          <button type="button" aria-pressed={draft.tlsEnabled} onClick={() => update("tlsEnabled", true)}>TLS</button>
        </div></div>
        <button className="button primary save-button" type="submit" disabled={editor.conflict}><Icon name="save" />{editor.working ? "Saving…" : "Save configuration"}</button>
      </fieldset>
      <p className="form-note" role="status">{running ? "Stop the session to change connection settings." : editor.notice ? editor.notice : draft.tlsEnabled ? "Configure certificates in Settings before starting." : ""}</p>
    </form>
  </aside>;
}
