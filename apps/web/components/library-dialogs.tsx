"use client";

import { useEffect, useRef, useState } from "react";
import type { LibraryClient } from "../lib/use-library";
import type { LibraryDialog, RequestEditor } from "../lib/use-request-editor";
import { Field, Icon } from "./ui";

export function LibraryDialogs({ client, editor }: { client: LibraryClient; editor: RequestEditor }) {
  const dialog = editor.dialog;
  return <>
    {dialog ? <LibraryForm key={dialog.kind === "request" ? `${dialog.kind}-${dialog.request.id}-${dialog.duplicate}` : dialog.kind === "collection" ? `${dialog.kind}-${dialog.collection?.id || "new"}` : dialog.kind} dialog={dialog} client={client} editor={editor} /> : null}
    {editor.guard ? <DraftGuard editor={editor} /> : null}
  </>;
}

function DraftGuard({ editor }: { editor: RequestEditor }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="response-dialog reset-dialog" aria-labelledby="draft-guard-title" onCancel={(event) => { event.preventDefault(); editor.cancelGuard(); }}>
    <div className="dialog-heading"><div><h2 id="draft-guard-title">Unsaved changes</h2><p className="form-note">{editor.guard?.label} will replace your current draft. Save your changes first, discard them, or keep editing.</p></div><button className="icon-button" type="button" aria-label="Cancel draft replacement" onClick={editor.cancelGuard}><Icon name="close" /></button></div>
    <div className="dialog-actions"><button className="button" type="button" onClick={editor.cancelGuard} autoFocus>Cancel</button><button className="button" type="button" onClick={editor.discardGuard}>Discard</button><button className="button primary" type="button" onClick={editor.saveGuard}>Save</button></div>
  </dialog>;
}

function LibraryForm({ dialog, client, editor }: { dialog: LibraryDialog; client: LibraryClient; editor: RequestEditor }) {
  const ref = useRef<HTMLDialogElement>(null);
  const collections = client.library?.collections || [];
  const request = dialog.kind === "request" ? dialog.request : null;
  const [name, setName] = useState(dialog.kind === "collection" ? dialog.collection?.name || "" : request ? `${request.name}${dialog.kind === "request" && dialog.duplicate ? " copy" : ""}` : editor.active ? `${editor.active.name} copy` : "");
  const [collectionId, setCollectionId] = useState(request?.collectionId || editor.active?.collectionId || collections[0]?.id || "");
  const [newCollectionName, setNewCollectionName] = useState("");
  const deleting = dialog.kind === "deleteCollection" || dialog.kind === "deleteRequest";
  const title = dialog.kind === "save" ? editor.active ? "Save request as" : "Save request" : dialog.kind === "collection" ? dialog.collection ? "Rename collection" : "New collection" : dialog.kind === "request" ? dialog.duplicate ? "Duplicate request" : "Manage request" : dialog.kind === "deleteCollection" ? "Delete collection" : "Delete request";
  useEffect(() => { ref.current?.showModal(); }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    await editor.submitDialog({ name: name.trim(), collectionId, newCollectionName: newCollectionName.trim() });
  }

  function reload() { editor.closeDialog(); editor.reload(); }
  function saveAs() { editor.closeDialog(); editor.saveAs(); }

  return <dialog ref={ref} className="response-dialog library-dialog" aria-labelledby="library-dialog-title" onCancel={(event) => { event.preventDefault(); editor.closeDialog(); }}>
    <div className="dialog-heading"><div><h2 id="library-dialog-title">{title}</h2>{dialog.kind === "save" ? <p className="form-note">Save unfinished fields and repeating groups. Password values are not saved; other sensitive values are also excluded.</p> : null}</div><button className="icon-button" type="button" disabled={editor.working} aria-label="Close library dialog" onClick={editor.closeDialog}><Icon name="close" /></button></div>
    <form onSubmit={submit}><fieldset disabled={editor.working}>
      {deleting ? <p className="delete-warning">{dialog.kind === "deleteCollection" ? <>Delete <strong>{dialog.collection.name}</strong> and its {dialog.collection.requests.length} saved {dialog.collection.requests.length === 1 ? "request" : "requests"}? This cannot be undone.</> : <>Delete <strong>{dialog.kind === "deleteRequest" ? dialog.request.name : ""}</strong>? This cannot be undone.</>} Your open draft will be preserved.</p> : <Field label={dialog.kind === "collection" ? "Collection name" : "Request name"}><input id="library-dialog-name" autoFocus value={name} onChange={(event) => setName(event.target.value)} required maxLength={120} autoComplete="off" /></Field>}
      {dialog.kind === "save" || dialog.kind === "request" ? <Field label="Collection"><select id="library-dialog-collection" value={collectionId} onChange={(event) => setCollectionId(event.target.value)} required={dialog.kind !== "save"}>{collections.map((collection) => <option key={collection.id} value={collection.id}>{collection.name}</option>)}{dialog.kind === "save" ? <option value="">Create a new collection…</option> : null}</select></Field> : null}
      {dialog.kind === "save" && !collectionId ? <Field label="New collection name"><input id="library-dialog-new-collection-name" value={newCollectionName} onChange={(event) => setNewCollectionName(event.target.value)} required maxLength={120} autoComplete="off" /></Field> : null}
      {editor.error ? <div className="library-error" role="alert"><p>{editor.error}</p>{editor.conflict ? <div className="library-error-actions">{editor.conflict === "content" ? <><button className="text-button" type="button" disabled={!editor.active} onClick={reload}>Reload saved request</button><button className="text-button" type="button" onClick={saveAs}>Save as…</button></> : null}<button className="text-button" type="button" onClick={() => void editor.refreshDialog()}>Refresh library</button></div> : null}</div> : null}
      {dialog.kind === "request" && !dialog.duplicate ? <div className="manage-request-actions"><button className="text-button" type="button" onClick={() => editor.openDialog({ kind: "request", request: dialog.request, duplicate: true })}>Duplicate…</button><button className="text-button danger-text" type="button" onClick={() => editor.openDialog({ kind: "deleteRequest", request: dialog.request })}>Delete request…</button></div> : null}
      <div className="dialog-actions"><button className="button" type="button" onClick={editor.closeDialog} autoFocus={deleting}>Cancel</button><button className={`button ${deleting ? "danger" : "primary"}`} type="submit">{editor.working ? "Working…" : deleting ? "Delete" : dialog.kind === "request" && dialog.duplicate ? "Duplicate" : dialog.kind === "collection" && !dialog.collection ? "Create collection" : "Save"}</button></div>
    </fieldset></form>
  </dialog>;
}
