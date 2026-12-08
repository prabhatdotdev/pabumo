"use client";

import { useEffect, useRef, useState } from "react";
import type { ConfigEditor } from "../lib/use-config-profiles";
import { Field, Icon } from "./ui";

export function ProfileControls({ editor }: { editor: ConfigEditor }) {
  const profile = editor.profile;
  return <div className="profile-controls">
    <Field label="Configuration"><select id="connection-profile" value={profile?.id || ""} onChange={(event) => editor.select(event.target.value)} disabled={editor.locked}>
      {profile && !editor.profiles.some((item) => item.id === profile.id) ? <option value={profile.id}>{profile.name}</option> : null}
      {editor.profiles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></Field>
    <p className="profile-status" role="status">{profile?.name}{editor.dirty ? " · Unsaved changes" : ""}</p>
    <div className="profile-actions"><button className="button small" type="button" disabled={editor.locked} onClick={() => editor.open("saveAs")}>Save as…</button><button className="button small" type="button" disabled={editor.locked} onClick={() => editor.open("rename")}>Rename</button><button className="button small" type="button" disabled={editor.locked || editor.profiles.length < 2} onClick={() => editor.open("delete")}>Delete</button></div>
    <ProfileError editor={editor} />
  </div>;
}

export function ProfileError({ editor }: { editor: ConfigEditor }) {
  if (!editor.conflict && !editor.error) return null;
  return <div className="library-error" role="alert"><p>{editor.error || "The active configuration changed in another browser. Your complete draft is preserved. Reload it or save your draft as another configuration before starting."}</p>{editor.conflict ? <div className="library-error-actions"><button className="text-button" type="button" disabled={editor.locked} onClick={editor.reload}>Reload configuration</button><button className="text-button" type="button" disabled={editor.locked} onClick={() => editor.open("saveAs")}>Save as…</button></div> : null}</div>;
}

export function ProfileDialogs({ editor }: { editor: ConfigEditor }) {
  return <>{editor.dialog ? <ProfileForm key={editor.dialog} editor={editor} /> : null}{editor.guard ? <ProfileGuard editor={editor} /> : null}</>;
}

function ProfileGuard({ editor }: { editor: ConfigEditor }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="response-dialog reset-dialog" aria-labelledby="profile-guard-title" onCancel={(event) => { event.preventDefault(); editor.cancelGuard(); }}>
    <div className="dialog-heading"><div><h2 id="profile-guard-title">Unsaved configuration</h2><p className="form-note">Loading {editor.guard?.name} replaces all Connection and Settings values. Save your changes, discard them, or keep editing.</p></div><button className="icon-button" type="button" aria-label="Cancel configuration switch" onClick={editor.cancelGuard}><Icon name="close" /></button></div>
    {editor.conflict ? <p className="form-note">This draft conflicts with the active configuration. Cancel and choose Reload or Save As to resolve it.</p> : null}
    <div className="dialog-actions"><button className="button" type="button" autoFocus onClick={editor.cancelGuard}>Cancel</button><button className="button" type="button" disabled={editor.locked} onClick={() => void editor.discardGuard()}>Discard</button><button className="button primary" type="button" disabled={editor.locked || editor.conflict} onClick={() => void editor.saveGuard()}>Save</button></div>
  </dialog>;
}

function ProfileForm({ editor }: { editor: ConfigEditor }) {
  const kind = editor.dialog!;
  const ref = useRef<HTMLDialogElement>(null);
  const [id, setId] = useState(kind === "delete" ? editor.profiles.find((item) => item.id !== editor.activeId)?.id || "" : editor.profile?.id || "");
  const [name, setName] = useState(kind === "saveAs" ? `${editor.profile?.name || "Configuration"} copy` : editor.profiles.find((item) => item.id === id)?.name || "");
  useEffect(() => { ref.current?.showModal(); }, []);
  const title = kind === "saveAs" ? "Save configuration as" : kind === "rename" ? "Rename configuration" : "Delete configuration";
  function select(value: string) { setId(value); setName(editor.profiles.find((item) => item.id === value)?.name || ""); }
  return <dialog ref={ref} className="response-dialog library-dialog profile-dialog" aria-labelledby="profile-dialog-title" onCancel={(event) => { event.preventDefault(); editor.close(); }}>
    <div className="dialog-heading"><h2 id="profile-dialog-title">{title}</h2><button className="icon-button" type="button" disabled={editor.working} aria-label="Close configuration dialog" onClick={editor.close}><Icon name="close" /></button></div>
    <form onSubmit={(event) => { event.preventDefault(); void editor.submit(name, id); }}><fieldset disabled={editor.locked}>
      {kind !== "saveAs" ? <Field label="Configuration to manage"><select id="profile-dialog-selection" value={id} onChange={(event) => select(event.target.value)}>{editor.profiles.map((item) => <option key={item.id} value={item.id} disabled={kind === "delete" && item.id === editor.activeId}>{item.name}{item.id === editor.activeId ? " (active)" : ""}</option>)}</select></Field> : null}
      {kind === "delete" ? <p className="delete-warning">Delete <strong>{name}</strong>? Replay files will be retained. Switch away before deleting an active configuration.</p> : <Field label="Configuration name"><input id="profile-dialog-name" autoFocus value={name} onChange={(event) => setName(event.target.value)} required maxLength={120} autoComplete="off" /></Field>}
      {kind === "saveAs" ? <p className="form-note">The new configuration starts with separate sequence history. Coordinate sequence numbers with an existing counterparty. Remembered passwords are not copied; only passwords entered in this draft initialize its engine memory.</p> : null}
      <ProfileError editor={editor} />
    </fieldset><div className="dialog-actions"><button className="button" type="button" disabled={editor.working} autoFocus={kind === "delete"} onClick={editor.close}>Cancel</button><button className={`button ${kind === "delete" ? "danger" : "primary"}`} type="submit" disabled={editor.locked || kind === "delete" && (!id || id === editor.activeId)}>{editor.working ? "Working…" : kind === "delete" ? "Delete configuration" : "Save"}</button></div></form>
  </dialog>;
}
