"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { configPayload, useConfigDraft } from "./use-config-draft";
import { CommandError } from "./use-console";
import type { ConfigProfile, Mutation, Snapshot } from "./types";

export type ProfileDialog = "saveAs" | "rename" | "delete";

export function useConfigProfiles(snapshot: Snapshot | null, connected: boolean, execute: Mutation, refreshSession: () => Promise<Snapshot>) {
  const draft = useConfigDraft(snapshot?.config ?? null, snapshot?.activeProfile ?? null);
  const [profiles, setProfiles] = useState<ConfigProfile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [dialog, setDialog] = useState<ProfileDialog | null>(null);
  const [guard, setGuard] = useState<ConfigProfile | null>(null);
  const alive = useRef(true);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const locked = Boolean(snapshot?.status.running || working);

  const refresh = useCallback(async () => {
    clearTimeout(retry.current);
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const current = ++generation.current;
    try {
      const response = await fetch("/api/config-profiles", { cache: "no-store", signal: abort.signal });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Configurations are unavailable.");
      if (alive.current && current === generation.current) { setProfiles(body.profiles); setListError(null); }
    } catch (failure) {
      if (!alive.current || abort.signal.aborted || current !== generation.current) return;
      setListError(failure instanceof Error ? failure.message : "Configurations are unavailable.");
      retry.current = setTimeout(() => void refresh(), 3000);
    }
  }, []);
  const profileKey = JSON.stringify(snapshot?.activeProfile);
  useEffect(() => {
    alive.current = true;
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => { alive.current = false; controller.current?.abort(); clearTimeout(retry.current); window.removeEventListener("focus", onFocus); };
  }, [connected, profileKey, refresh]);
  useEffect(() => {
    if (!draft.dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft.dirty]);

  function report(failure: unknown) {
    setError(failure instanceof Error ? failure.message : "The configuration action failed.");
    if (failure instanceof CommandError && failure.status === 409) { draft.markConflict(); void refresh(); }
  }
  async function save(): Promise<boolean> {
    if (locked || !draft.draft || !draft.profile || draft.conflict) return false;
    setWorking(true); setError(null); setNotice(null);
    try {
      const submitted = configPayload(draft.draft, draft.secrets);
      const result = await execute(`/config-profiles/${draft.profile.id}`, {
        expectedRevision: draft.profile.revision, config: submitted,
      }, "PUT");
      if (!draft.accept(result.config, result.activeProfile, false, submitted)) return false;
      setNotice("Configuration saved. Passwords remain in engine memory.");
      void refresh();
      return true;
    } catch (failure) { report(failure); return false; }
    finally { setWorking(false); }
  }
  async function activate(profile: ConfigProfile) {
    if (snapshot?.status.running || !draft.profile) return;
    setWorking(true); setError(null); setNotice(null);
    try {
      const result = await execute(`/config-profiles/${profile.id}/activate`, { expectedRevision: profile.revision });
      draft.accept(result.config, result.activeProfile);
      void refresh();
    } catch (failure) { report(failure); }
    finally { setWorking(false); }
  }
  function select(id: string) {
    if (locked || id === draft.profile?.id) return;
    const next = profiles.find((item) => item.id === id);
    if (!next) return;
    if (draft.dirty || draft.conflict) setGuard(next);
    else void activate(next);
  }
  async function submit(name: string, id: string) {
    if (locked || !dialog || !draft.draft) return;
    const kind = dialog;
    setWorking(true); setError(null); setNotice(null);
    try {
      if (kind === "saveAs") {
        const result = await execute("/config-profiles", { name: name.trim(), config: configPayload(draft.draft, draft.secrets) });
        draft.accept(result.config, result.activeProfile);
      } else {
        const target = profiles.find((item) => item.id === id);
        if (!target) throw new Error("Choose an existing configuration.");
        if (kind === "delete" && id === snapshot?.activeProfile.id) throw new Error("Switch away before deleting the active configuration.");
        const result = await execute(`/config-profiles/${id}`, { expectedRevision: target.revision, ...(kind === "rename" ? { name: name.trim() } : {}) }, kind === "delete" ? "DELETE" : "PUT");
        if (kind === "rename" && id === draft.profile?.id) draft.accept(result.config, result.activeProfile, true);
      }
      setDialog(null); void refresh();
      setNotice(kind === "saveAs" ? "Configuration saved with separate sequence history." : kind === "rename" ? "Configuration renamed." : "Configuration deleted. Replay files were retained.");
    } catch (failure) { report(failure); }
    finally { setWorking(false); }
  }
  async function reload() {
    if (locked) return;
    setWorking(true); setError(null);
    try {
      const result = await refreshSession();
      draft.replace(result.config, result.activeProfile);
      setNotice("Loaded the active configuration. Local edits were discarded."); void refresh();
    } catch (failure) { report(failure); }
    finally { setWorking(false); }
  }

  return {
    ...draft, profiles, activeId: snapshot?.activeProfile.id, activeName: snapshot?.activeProfile.name, activeRevision: snapshot?.activeProfile.revision, error: error || listError, notice, working, locked, dialog, guard, save, submit, select, refresh, reload,
    update: ((...args: Parameters<typeof draft.update>) => { draft.update(...args); setNotice(null); }) as typeof draft.update,
    secret: (...args: Parameters<typeof draft.secret>) => { draft.secret(...args); setNotice(null); },
    open: (kind: ProfileDialog) => { if (!locked) { setError(null); setDialog(kind); } },
    close: () => { if (!working) setDialog(null); },
    cancelGuard: () => setGuard(null),
    discardGuard: async () => { const next = guard; setGuard(null); if (next) await activate(next); },
    saveGuard: async () => { const next = guard; setGuard(null); if (next && await save()) await activate(next); },
  };
}

export type ConfigEditor = ReturnType<typeof useConfigProfiles>;
