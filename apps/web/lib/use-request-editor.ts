"use client";

import { useEffect, useRef, useState } from "react";
import { createScope, draftFingerprint, draftMessage, hydrateScope, type DraftScope } from "./message-draft";
import { resolveMessageVariables, VariableResolutionError } from "./collection-variables";
import { LibraryError, type LibraryClient } from "./use-library";
import type { Command, FixDictionary, RequestCollection, SavedRequest, SavedRequestSummary, ValidationResult } from "./types";

type Replacement = () => void | Promise<void>;
export type LibraryDialog =
  | { kind: "save"; after?: Replacement }
  | { kind: "collection"; collection?: RequestCollection }
  | { kind: "request"; request: SavedRequestSummary; duplicate: boolean }
  | { kind: "deleteCollection"; collection: RequestCollection }
  | { kind: "deleteRequest"; request: SavedRequestSummary };
export interface DialogValues { name: string; collectionId: string; newCollectionName: string }

export function useRequestEditor(dictionary: FixDictionary | null, client: LibraryClient, sessionKey = "") {
  const [draft, setDraft] = useState<{ msgType: string; scope: DraftScope } | null>(null);
  const [active, setActive] = useState<SavedRequest | null>(null);
  const [baseline, setBaseline] = useState<string | null>(null);
  const [sentDraft, setSentDraft] = useState<{ draft: typeof draft; context: number; session: number } | null>(null);
  const [selectedVariableCollectionId, setVariableCollectionId] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState<"content" | "metadata" | null>(null);
  const [dialog, setDialog] = useState<LibraryDialog | null>(null);
  const [guard, setGuard] = useState<{ label: string; action: Replacement } | null>(null);
  const [validation, setValidation] = useState<{ draft: typeof draft; context: number; session: number; result: ValidationResult } | null>(null);
  const [validating, setValidating] = useState(false);
  const currentDraft = useRef(draft);
  currentDraft.current = draft;
  const messagePending = useRef(false);
  const validationRun = useRef(0);
  const session = useRef({ key: sessionKey, generation: 0 });
  if (session.current.key !== sessionKey) session.current = { key: sessionKey, generation: session.current.generation + 1 };
  const collections = client.library?.collections || [];
  const parent = active ? collections.find((collection) => collection.requests.some((request) => request.id === active.id)) : undefined;
  // A request read can be newer than the library's membership snapshot.
  const parentId = parent && active
    ? parent.requests.some((request) => request.id === active.id && request.revision >= active.revision) ? parent.id : active.collectionId
    : "";
  const lastParent = useRef("");
  if (active && parent) lastParent.current = parentId;
  const variableCollection = collections.find((collection) => collection.id === (active ? parentId || (client.library ? "" : active.collectionId) : selectedVariableCollectionId));
  const variableCollectionId = variableCollection?.id || "";
  const contextKey = JSON.stringify([variableCollectionId, variableCollection?.revision || 0]);
  const variableContext = useRef({ key: contextKey, generation: 0 });
  if (variableContext.current.key !== contextKey) variableContext.current = { key: contextKey, generation: variableContext.current.generation + 1 };
  const createdSaveCollection = useRef<{ id: string; name: string } | null>(null);
  const fingerprint = draft ? draftFingerprint(draft.msgType, draft.scope) : null;
  const dirty = Boolean(draft && fingerprint !== baseline);
  const sent = Boolean(draft && draft === sentDraft?.draft && sentDraft.context === variableContext.current.generation && sentDraft.session === session.current.generation);

  useEffect(() => () => { ++validationRun.current; }, []);

  useEffect(() => {
    if (!dictionary || draft) return;
    const message = dictionary.messages.find((item) => item.msgType === "R") || dictionary.messages[0];
    const scope = createScope(message.members, dictionary, message.msgType);
    setDraft({ msgType: message.msgType, scope });
    setBaseline(draftFingerprint(message.msgType, scope));
  }, [dictionary, draft]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  useEffect(() => {
    if (!active || !client.library) return;
    if (client.library.collections.some((collection) => collection.requests.some((request) => request.id === active.id))) return;
    setActive(null);
    setVariableCollectionId(client.library.collections.some((collection) => collection.id === lastParent.current) ? lastParent.current : "");
    setBaseline(null);
    setNotice("The saved request was deleted. Your message remains as an unsaved draft.");
    setConflict(null);
  }, [active, client.library]);

  function report(failure: unknown, content = false) {
    setError(failure instanceof Error ? failure.message : "The library action failed.");
    setConflict(null);
    if (failure instanceof LibraryError && failure.status === 409) {
      setConflict(content ? "content" : "metadata");
      void client.refresh();
    }
  }

  async function execute(action: Replacement) {
    setWorking(true);
    setError(null);
    try { await action(); } catch (failure) { report(failure); }
    finally { setWorking(false); }
  }

  function replace(label: string, action: Replacement) {
    if (working || messagePending.current) return;
    if (dirty) setGuard({ label, action });
    else void execute(action);
  }

  function reset(msgType: string, detach = false) {
    if (!dictionary) return;
    const message = dictionary.messages.find((item) => item.msgType === msgType);
    if (!message) throw new Error("This message type is unavailable in the FIX dictionary.");
    const scope = createScope(message.members, dictionary, msgType);
    setDraft({ msgType, scope });
    if (detach) { setBaseline(draftFingerprint(msgType, scope)); setVariableCollectionId(variableCollectionId); setActive(null); }
    setSentDraft(null);
    setValidation(null);
    setNotice(null);
    setConflict(null);
  }

  async function load(id: string) {
    if (!dictionary) throw new Error("Wait for the FIX dictionary before loading a request.");
    const saved = await client.read(id);
    const message = dictionary.messages.find((item) => item.msgType === saved.message.msgType);
    if (!message) throw new Error("The saved message type is unavailable in this FIX dictionary.");
    const scope = hydrateScope(message.members, dictionary, message.msgType, saved.message);
    setDraft({ msgType: message.msgType, scope });
    setActive(saved);
    lastParent.current = saved.collectionId;
    setVariableCollectionId(saved.collectionId);
    setBaseline(draftFingerprint(message.msgType, scope));
    setSentDraft(null);
    setValidation(null);
    setConflict(null);
    setNotice("Request loaded. Sensitive values are empty and must be re-entered before sending.");
  }

  async function saveExisting(): Promise<boolean> {
    if (!draft || !dictionary || !active) return false;
    setWorking(true);
    setError(null);
    try {
      const result = await client.mutate(`/saved-requests/${encodeURIComponent(active.id)}`, "PUT", {
        expectedRevision: active.revision,
        message: draftMessage(draft.msgType, draft.scope, dictionary, true),
      });
      if (!result.savedRequest) throw new Error("The engine did not return the saved request.");
      setActive(result.savedRequest);
      // Keep memory-only values after a successful save; the API response is sanitized.
      setBaseline(draftFingerprint(draft.msgType, draft.scope));
      setConflict(null);
      setNotice("Saved. Sensitive values remain in memory and are not stored.");
      return true;
    } catch (failure) { report(failure, true); return false; }
    finally { setWorking(false); }
  }

  function save(after?: Replacement) {
    if (!draft || !dictionary || working || messagePending.current) return;
    if (!active) { createdSaveCollection.current = null; setDialog({ kind: "save", after }); setError(null); return; }
    void (async () => { if (await saveExisting()) { if (after) await execute(after); } })();
  }

  function saveAs() { if (draft && !working && !messagePending.current) { createdSaveCollection.current = null; setError(null); setDialog({ kind: "save" }); } }

  function syncMetadata(library: NonNullable<LibraryClient["library"]>, id: string, expectedRevision: number) {
    setActive((current) => {
      if (!current || current.id !== id || current.revision !== expectedRevision) return current;
      const summary = library.collections.flatMap((collection) => collection.requests).find((request) => request.id === current.id);
      return summary ? { ...current, ...summary } : null;
    });
  }

  async function refreshDialog() {
    if (!dialog || working) return;
    const currentDialog = dialog;
    setWorking(true);
    setError(null);
    try {
      const library = await client.refresh();
      if (!library) throw new Error("The request library could not be refreshed. Try again.");
      if (currentDialog.kind === "collection" || currentDialog.kind === "deleteCollection") {
        const id = currentDialog.collection?.id;
        if (id) {
          const collection = library.collections.find((item) => item.id === id);
          if (!collection) throw new Error("This collection was deleted. Cancel this dialog to continue.");
          setDialog({ ...currentDialog, collection });
        }
      } else if (currentDialog.kind === "request" || currentDialog.kind === "deleteRequest") {
        const request = library.collections.flatMap((collection) => collection.requests).find((item) => item.id === currentDialog.request.id);
        if (!request) throw new Error("This request was deleted. Cancel this dialog to continue.");
        setDialog({ ...currentDialog, request });
      }
      setConflict(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The request library could not be refreshed. Try again.");
    } finally { setWorking(false); }
  }

  async function validate(command?: Command): Promise<boolean> {
    if (!draft || !dictionary || working || messagePending.current) return false;
    const submitted = draft;
    const context = variableContext.current.generation;
    const variables = variableCollection?.variables || [];
    const run = ++validationRun.current;
    const sendGeneration = session.current.generation;
    messagePending.current = true;
    setWorking(true);
    setValidating(true);
    setValidation(null);
    if (command) setSentDraft(null);
    try {
      const payload = resolveMessageVariables(draftMessage(submitted.msgType, submitted.scope), variables, dictionary);
      const serialized = JSON.stringify(payload);
      if (new TextEncoder().encode(serialized).length > 65_536) throw new Error("Resolved message exceeds 64 KiB.");
      const response = await fetch("/api/messages/validate", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: serialized, cache: "no-store",
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "The message could not be validated.");
      if (result.valid !== true && !(result.valid === false && typeof result.issue?.message === "string")) throw new Error("The engine returned an invalid validation response.");
      if (run !== validationRun.current || currentDraft.current !== submitted || context !== variableContext.current.generation) return false;
      if (!command && sendGeneration !== session.current.generation) return false;
      setValidation({ draft: submitted, context, session: sendGeneration, result });
      setValidating(false);
      if (!command || !result.valid) return result.valid;
      if (sendGeneration !== session.current.generation) {
        setValidation({ draft: submitted, context, session: session.current.generation, result: { valid: false, issue: { message: "The session changed while validating. Send again when the intended session is logged on." } } });
        return false;
      }
      const accepted = await command("/messages", payload);
      if (accepted && run === validationRun.current && currentDraft.current === submitted &&
          context === variableContext.current.generation && sendGeneration === session.current.generation) {
        setSentDraft({ draft: submitted, context, session: sendGeneration });
        return true;
      }
    } catch (failure) {
      if (run === validationRun.current && currentDraft.current === submitted && context === variableContext.current.generation && sendGeneration === session.current.generation) setValidation({ draft: submitted, context, session: sendGeneration, result: { valid: false, issue: failure instanceof VariableResolutionError ? failure.issue : { message: failure instanceof Error ? failure.message : "The message could not be validated." } } });
    } finally {
      if (run === validationRun.current) { messagePending.current = false; setValidating(false); setWorking(false); }
    }
    return false;
  }

  async function runLibraryAction<T>(action: () => Promise<T>): Promise<T> {
    if (working || messagePending.current) throw new Error("Wait for the current editor action to finish.");
    messagePending.current = true;
    setWorking(true);
    try { return await action(); }
    finally { messagePending.current = false; setWorking(false); }
  }

  async function submitDialog(values: DialogValues) {
    if (!dialog || working || messagePending.current) return;
    const currentDialog = dialog;
    setWorking(true);
    setError(null);
    try {
      if (currentDialog.kind === "save") {
        if (!draft || !dictionary) throw new Error("The message draft is unavailable.");
        let collectionId = values.collectionId;
        if (!collectionId) {
          if (createdSaveCollection.current?.name === values.newCollectionName) collectionId = createdSaveCollection.current.id;
          else {
            const created = await client.mutate("/collections", "POST", { name: values.newCollectionName });
            collectionId = created.collection?.id || "";
            if (!collectionId) throw new Error("The engine did not return the new collection.");
            createdSaveCollection.current = { id: collectionId, name: values.newCollectionName };
          }
        }
        const result = await client.mutate("/saved-requests", "POST", { name: values.name, collectionId, message: draftMessage(draft.msgType, draft.scope, dictionary, true) });
        if (!result.savedRequest) throw new Error("The engine did not return the saved request.");
        setActive(result.savedRequest);
        lastParent.current = result.savedRequest.collectionId;
        setVariableCollectionId(result.savedRequest.collectionId);
        setBaseline(draftFingerprint(draft.msgType, draft.scope));
        setConflict(null);
        setNotice("Saved. Sensitive values remain in memory and are not stored.");
        setDialog(null);
        if (currentDialog.after) await execute(currentDialog.after);
      } else if (currentDialog.kind === "collection") {
        const collection = currentDialog.collection;
        await client.mutate(collection ? `/collections/${encodeURIComponent(collection.id)}` : "/collections", collection ? "PUT" : "POST", collection ? { name: values.name, expectedRevision: collection.revision } : { name: values.name });
        setDialog(null);
      } else if (currentDialog.kind === "request") {
        const request = currentDialog.request;
        if (currentDialog.duplicate) {
          const source = await client.read(request.id);
          await client.mutate("/saved-requests", "POST", { name: values.name, collectionId: values.collectionId, message: source.message });
        } else {
          const result = await client.mutate(`/saved-requests/${encodeURIComponent(request.id)}`, "PUT", { name: values.name, collectionId: values.collectionId, expectedRevision: request.revision });
          syncMetadata(result.library, request.id, request.revision);
        }
        setDialog(null);
      } else {
        const collection = currentDialog.kind === "deleteCollection" ? currentDialog.collection : null;
        const request = currentDialog.kind === "deleteRequest" ? currentDialog.request : null;
        await client.mutate(collection ? `/collections/${encodeURIComponent(collection.id)}` : `/saved-requests/${encodeURIComponent(request!.id)}`, "DELETE", { expectedRevision: collection?.revision ?? request!.revision });
        if (collection?.id === variableCollectionId) setVariableCollectionId("");
        setDialog(null);
      }
    } catch (failure) {
      report(failure, currentDialog.kind === "save");
      // A failed save must never carry out its pending draft replacement.
      if (currentDialog.kind === "save" && currentDialog.after) setDialog({ kind: "save" });
    } finally { setWorking(false); }
  }

  return {
    draft, active, dirty, sent, working, error, notice, conflict, dialog, guard, validating,
    collections, variableCollection, variableCollectionId, variables: variableCollection?.variables || [], runLibraryAction,
    changeVariableCollection: (id: string) => { if (active || working || messagePending.current) return; setVariableCollectionId(id); setValidation(null); setSentDraft(null); },
    validation: validation?.draft === draft && validation.context === variableContext.current.generation && validation.session === session.current.generation ? validation.result : null,
    validate: () => validate(),
    send: (command: Command) => validate(command),
    changeScope: (scope: DraftScope) => { if (working || messagePending.current) return; setDraft((current) => current ? { ...current, scope } : current); setSentDraft(null); setNotice(null); setValidation(null); },
    requestLoad: (id: string) => replace("Load another request", () => load(id)),
    requestNew: () => replace("Create a new request", () => reset("R", true)),
    requestReset: () => { if (draft) replace("Reset this draft", () => reset(draft.msgType)); },
    requestType: (msgType: string) => { if (draft?.msgType !== msgType) replace("Change message type", () => reset(msgType)); },
    reload: () => { if (active) replace("Reload the saved request", () => load(active.id)); },
    save, saveAs, submitDialog, refreshDialog,
    openDialog: (next: LibraryDialog) => { if (working || messagePending.current) return; setError(null); setConflict(null); setDialog(next); },
    closeDialog: () => { if (!working && !messagePending.current) { setDialog(null); setError(null); setConflict(null); } },
    cancelGuard: () => { if (!messagePending.current) setGuard(null); },
    discardGuard: () => { if (working || messagePending.current) return; const current = guard; setGuard(null); if (current) void execute(current.action); },
    saveGuard: () => { if (working || messagePending.current) return; const current = guard; setGuard(null); if (current) save(current.action); },
    clearError: () => { setError(null); setConflict(null); },
  };
}

export type RequestEditor = ReturnType<typeof useRequestEditor>;
