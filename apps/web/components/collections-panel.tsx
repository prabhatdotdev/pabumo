"use client";

import { useRef, useState } from "react";
import { LibraryError, type LibraryClient } from "../lib/use-library";
import type { RequestEditor } from "../lib/use-request-editor";
import type { CollectionVariable, RequestCollection } from "../lib/types";
import { downloadCollectionTransfer, readCollectionTransfer, type CollectionTransfer } from "../lib/collection-transfer";
import { checkCollectionVariables } from "../lib/collection-variables";
import { Field, Icon } from "./ui";

type VariableRow = CollectionVariable & { id: string };
const variableRows = (variables: CollectionVariable[]): VariableRow[] => variables.map((variable) => ({ ...variable, id: crypto.randomUUID() }));

export function CollectionsPanel({ client, editor, onLoad, onNew }: { client: LibraryClient; editor: RequestEditor; onLoad: (id: string) => void; onNew: () => void }) {
  const collections = client.library?.collections || [];
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState<CollectionTransfer | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [transferNotice, setTransferNotice] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const transferWorking = useRef(false);
  const importInput = useRef<HTMLInputElement>(null);
  const importDialog = useRef<HTMLDialogElement>(null);
  const variablesDialog = useRef<HTMLDialogElement>(null);
  const [variablesCollection, setVariablesCollection] = useState<RequestCollection | null>(null);
  const [variables, setVariables] = useState<VariableRow[]>([]);
  const [variablesError, setVariablesError] = useState<string | null>(null);
  const [variablesConflict, setVariablesConflict] = useState(false);
  const [variablesBusy, setVariablesBusy] = useState(false);
  const variablesWorking = useRef(false);
  const disabled = editor.working || transferBusy || variablesBusy;
  const search = query.trim().toLowerCase();
  const previewRequests = preview?.collections.reduce((count, collection) => count + collection.requests.length, 0) || 0;
  const visible = collections.map((collection) => ({ collection, requests: !search || collection.name.toLowerCase().includes(search) ? collection.requests : collection.requests.filter((request) => request.name.toLowerCase().includes(search) || request.msgType.toLowerCase().includes(search)) })).filter(({ collection, requests }) => !search || requests.length || collection.name.toLowerCase().includes(search));

  function beginTransfer() {
    if (transferWorking.current || editor.working) return false;
    transferWorking.current = true; setTransferBusy(true); setTransferError(null); setTransferNotice(null);
    return true;
  }

  function finishTransfer() { transferWorking.current = false; setTransferBusy(false); }
  function closeImport() { if (!transferWorking.current) { importDialog.current?.close(); setPreview(null); } }

  async function chooseImport(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || !beginTransfer()) return;
    setPreview(null); setUncertain(false);
    try { setPreview(await readCollectionTransfer(file)); importDialog.current?.showModal(); }
    catch (failure) { setTransferError(failure instanceof Error ? failure.message : "The collection file could not be read."); }
    finally { finishTransfer(); }
  }

  async function exportCollections(id?: string) {
    if (!beginTransfer()) return;
    try { await downloadCollectionTransfer(id); setTransferNotice("Collection export ready."); }
    catch (failure) { setTransferError(failure instanceof Error ? failure.message : "The collection export failed."); }
    finally { finishTransfer(); }
  }

  async function confirmImport() {
    if (!preview || uncertain || !beginTransfer()) return;
    try {
      const result = await client.mutate("/collections/import", "POST", preview);
      if (!result.imported) throw new Error("The engine returned no import confirmation.");
      const { collections, requests } = result.imported;
      setTransferNotice(`Imported ${collections} ${collections === 1 ? "collection" : "collections"} and ${requests} ${requests === 1 ? "request" : "requests"} as new copies. Your open draft is unchanged.`);
      importDialog.current?.close(); setPreview(null);
    } catch (failure) {
      if (failure instanceof LibraryError && failure.status >= 400 && failure.status < 500) setTransferError(failure.message);
      else {
        setUncertain(true);
        let refreshed = false;
        try { refreshed = Boolean(await client.refresh()); } catch { /* The outcome remains uncertain if the refresh also fails. */ }
        setTransferError(`The import outcome is uncertain. ${refreshed ? "The library was refreshed." : "The library could not be refreshed."} Close this preview and check your collections before importing again; another import may create additional copies.`);
      }
    } finally { finishTransfer(); }
  }

  function openVariables(collection: RequestCollection) {
    if (disabled || variablesWorking.current) return;
    setVariablesCollection(collection); setVariables(variableRows(collection.variables));
    setVariablesError(null); setVariablesConflict(false);
    variablesDialog.current?.showModal();
  }

  function closeVariables() {
    if (editor.working || variablesWorking.current) return;
    variablesDialog.current?.close(); setVariablesCollection(null); setVariablesError(null);
  }

  async function saveVariables(event: React.FormEvent) {
    event.preventDefault();
    if (!variablesCollection || variablesConflict || disabled || variablesWorking.current) return;
    const collection = variablesCollection;
    variablesWorking.current = true; setVariablesBusy(true); setVariablesError(null);
    try {
      const values = checkCollectionVariables(variables.map(({ name, value }) => ({ name, value })));
      await editor.runLibraryAction(async () => {
        try {
          await client.mutate(`/collections/${encodeURIComponent(collection.id)}`, "PUT", { expectedRevision: collection.revision, variables: values });
          variablesDialog.current?.close(); setVariablesCollection(null);
          setTransferNotice(`Variables saved for ${collection.name}. Your open draft is unchanged.`);
        } catch (failure) {
          if (failure instanceof LibraryError && failure.status === 409) {
            setVariablesConflict(true);
            try { await client.refresh(); } catch { /* Keep the typed rows until an explicit reload succeeds. */ }
            setVariablesError(`${failure.message} Your edits are preserved. Reload variables or cancel before saving again.`);
          } else throw failure;
        }
      });
    } catch (failure) { setVariablesError(failure instanceof Error ? failure.message : "The collection variables could not be saved."); }
    finally { variablesWorking.current = false; setVariablesBusy(false); }
  }

  async function reloadVariables() {
    if (!variablesCollection || disabled || variablesWorking.current) return;
    const id = variablesCollection.id;
    variablesWorking.current = true; setVariablesBusy(true); setVariablesError(null);
    try {
      await editor.runLibraryAction(async () => {
        const library = await client.refresh();
        if (!library) throw new Error("The library could not be refreshed. Try again or cancel.");
        const collection = library.collections.find((item) => item.id === id);
        if (!collection) throw new Error("This collection was deleted. Cancel to keep editing your request.");
        setVariablesCollection(collection); setVariables(variableRows(collection.variables)); setVariablesConflict(false);
      });
    } catch (failure) { setVariablesError(failure instanceof Error ? failure.message : "The collection variables could not be reloaded."); }
    finally { variablesWorking.current = false; setVariablesBusy(false); }
  }

  return <aside className="panel collections-panel" aria-label="Saved requests">
    <div className="collections-heading"><h2>Collections</h2><button className="icon-button" type="button" disabled={disabled} aria-label="New collection" title="New collection" onClick={() => editor.openDialog({ kind: "collection" })}><Icon name="plus" /></button></div>
    <button className="button small new-request-button" type="button" disabled={disabled || !editor.draft} onClick={onNew}><Icon name="plus" size={14} />New request</button>
    <div className="collection-transfer-actions"><button className="button small" type="button" disabled={disabled} onClick={() => importInput.current?.click()}>Import…</button><button className="button small" type="button" disabled={disabled || !client.library} onClick={() => void exportCollections()}>Export all</button></div>
    <input id="collections-import-file" className="collection-import-input" type="file" accept="application/json,.json" ref={importInput} hidden disabled={disabled} aria-label="Import collections file" onChange={chooseImport} />
    <label className="collections-search"><span>Search saved requests</span><input id="collections-search" type="search" value={query} placeholder="Collection, request or MsgType…" onChange={(event) => setQuery(event.target.value)} /></label>
    {transferError && !preview ? <p className="library-error" role="alert">{transferError}</p> : null}
    {transferNotice ? <p className="form-note transfer-notice" role="status">{transferNotice}</p> : null}
    {client.error ? <div className="library-error" role="alert"><p>{client.error}</p><button className="text-button" type="button" onClick={() => void client.refresh()}>Retry library</button></div> : null}
    {!client.library ? <p className="form-note" role="status">Loading your collections…</p> : !collections.length ? <div className="collections-empty"><p>No collections yet</p><span>Save a request to create your first collection.</span></div> : !visible.length ? <p className="collections-empty" role="status">No saved requests match this search.</p> : <div className="collections-list">{visible.map(({ collection, requests }) => <details className="collection-item" key={collection.id} open>
      <summary><Icon name="chevron" size={14} /><span>{collection.name}</span><span className="collection-count">{collection.requests.length}</span></summary>
      <div className="collection-actions"><button className="text-button" type="button" disabled={disabled} aria-label={`Variables for collection ${collection.name}`} onClick={() => openVariables(collection)}>Variables</button><button className="text-button" type="button" disabled={disabled} aria-label={`Rename collection ${collection.name}`} onClick={() => editor.openDialog({ kind: "collection", collection })}>Rename</button><button className="text-button" type="button" disabled={disabled} aria-label={`Delete collection ${collection.name}`} onClick={() => editor.openDialog({ kind: "deleteCollection", collection })}>Delete</button><button className="text-button" type="button" disabled={disabled} aria-label={`Export collection ${collection.name}`} onClick={() => void exportCollections(collection.id)}>Export</button></div>
      {requests.length ? requests.map((request) => <div className={`saved-request-row ${request.id === editor.active?.id ? "selected" : ""}`} key={request.id}><button className="saved-request-link" type="button" disabled={disabled || !editor.draft} aria-current={request.id === editor.active?.id ? "true" : undefined} onClick={() => onLoad(request.id)}><span className="saved-type mono">{request.msgType}</span><span>{request.name}</span></button><button className="icon-button request-menu-button" type="button" disabled={disabled} aria-label={`Manage request ${request.name}`} title="Rename, move, duplicate, or delete" onClick={() => editor.openDialog({ kind: "request", request, duplicate: false })}>•••</button></div>) : <p className="collection-no-requests">No saved requests</p>}
    </details>)}</div>}
    <p className="form-note collection-storage-note">Saved locally in the engine’s database. Sending never saves a request.</p>
    <dialog ref={importDialog} className="response-dialog library-dialog collection-import-dialog" aria-labelledby="collection-import-title" onCancel={(event) => { event.preventDefault(); closeImport(); }}>
      <div className="dialog-heading"><h2 id="collection-import-title">Import collections</h2><button className="icon-button" type="button" disabled={transferBusy} aria-label="Close import preview" onClick={closeImport}><Icon name="close" /></button></div>
      {preview ? <><p className="form-note import-summary">Import {preview.collections.length} {preview.collections.length === 1 ? "collection" : "collections"} and {previewRequests} {previewRequests === 1 ? "request" : "requests"} as new copies. Existing collections and your open draft stay unchanged. Sensitive values are excluded when saved.</p><ul className="import-preview-list">{preview.collections.map((collection, index) => <li key={index}><strong>{collection.name}</strong><span>{collection.requests.length} {collection.requests.length === 1 ? "request" : "requests"}{"variables" in collection ? ` · ${collection.variables.length} variables` : ""}</span></li>)}</ul></> : null}
      {transferError && preview ? <p className="library-error" role="alert">{transferError}</p> : null}
      <div className="dialog-actions"><button className="button" type="button" disabled={transferBusy} autoFocus onClick={closeImport}>{uncertain ? "Close and check collections" : "Cancel"}</button><button className="button primary" type="button" disabled={disabled || !preview || uncertain} onClick={() => void confirmImport()}>{transferBusy ? "Importing…" : "Import"}</button></div>
    </dialog>
    <dialog ref={variablesDialog} className="response-dialog library-dialog collection-variables-dialog" aria-labelledby="collection-variables-title" onCancel={(event) => { event.preventDefault(); closeVariables(); }}>
      <div className="dialog-heading"><div><h2 id="collection-variables-title">Variables{variablesCollection ? ` · ${variablesCollection.name}` : ""}</h2><p className="form-note">Values are saved locally and included in exports. Do not store credentials here.</p></div><button className="icon-button" type="button" disabled={disabled} aria-label="Close variables dialog" onClick={closeVariables}><Icon name="close" /></button></div>
      <form noValidate onSubmit={saveVariables}><fieldset disabled={disabled}>
        <p className="form-note">Use names such as symbol or quantity in Template fields as {"{{symbol}}"}. Names are case-sensitive; values stay exact.</p>
        <div className="variable-list">{variables.map((variable, index) => <div className="variable-row" key={variable.id}>
          <div className="variable-fields"><Field label={`Name ${index + 1}`}><input id={`${variable.id}-name`} value={variable.name} autoFocus={index === 0} required maxLength={64} pattern="[A-Za-z_][A-Za-z0-9_]{0,63}" autoComplete="off" onChange={(event) => setVariables((current) => current.map((row) => row.id === variable.id ? { ...row, name: event.target.value } : row))} /></Field><Field label={`Value ${index + 1}`}><input id={`${variable.id}-value`} value={variable.value} maxLength={4096} autoComplete="off" onChange={(event) => setVariables((current) => current.map((row) => row.id === variable.id ? { ...row, value: event.target.value } : row))} /></Field></div>
          <button className="text-button danger-text" type="button" aria-label={`Remove variable ${index + 1}`} onClick={() => setVariables((current) => current.filter((row) => row.id !== variable.id))}>Remove</button>
        </div>)}</div>
        {!variables.length ? <p className="form-note">No variables saved for this collection.</p> : null}
        <button className="button small" type="button" disabled={disabled || variables.length >= 100} autoFocus={!variables.length} onClick={() => { const id = crypto.randomUUID(); setVariables((current) => [...current, { id, name: "", value: "" }]); requestAnimationFrame(() => document.getElementById(`${id}-name`)?.focus()); }}>Add variable</button>
        {variablesError ? <div className="library-error" role="alert"><p>{variablesError}</p>{variablesConflict ? <button className="text-button" type="button" onClick={() => void reloadVariables()}>Reload variables</button> : null}</div> : null}
        <div className="dialog-actions"><button className="button" type="button" onClick={closeVariables}>Cancel</button><button className="button primary" type="submit" disabled={disabled || variablesConflict}>{variablesBusy ? "Working…" : "Save"}</button></div>
      </fieldset></form>
    </dialog>
  </aside>;
}
