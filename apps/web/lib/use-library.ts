"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { LibraryMutation, RequestLibrary, SavedRequest } from "./types";

export class LibraryError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function jsonRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, { cache: "no-store", ...options });
  const body = await response.json();
  if (!response.ok) throw new LibraryError(body.error || "The request library is unavailable.", response.status);
  return body as T;
}

export function useLibrary(connected: boolean) {
  const [library, setLibrary] = useState<RequestLibrary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const refresh = useCallback(async () => {
    clearTimeout(retry.current);
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const current = ++generation.current;
    try {
      const result = await jsonRequest<RequestLibrary>("/collections", { signal: abort.signal });
      if (alive.current && current === generation.current) { setLibrary(result); setError(null); return result; }
    } catch (failure) {
      if (!alive.current || abort.signal.aborted || current !== generation.current) return;
      setError(failure instanceof Error ? failure.message : "The request library is unavailable.");
      retry.current = setTimeout(() => void refresh(), 3000);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => { alive.current = false; controller.current?.abort(); clearTimeout(retry.current); window.removeEventListener("focus", onFocus); };
  }, [connected, refresh]);

  const read = useCallback((id: string) => jsonRequest<SavedRequest>(`/saved-requests/${encodeURIComponent(id)}`), []);
  const mutate = useCallback(async (path: string, method: "POST" | "PUT" | "DELETE", body: unknown) => {
    const result = await jsonRequest<LibraryMutation>(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    // A late GET must not overwrite the newer library returned by a mutation.
    ++generation.current;
    controller.current?.abort();
    clearTimeout(retry.current);
    if (alive.current) { setLibrary(result.library); setError(null); }
    return result;
  }, []);

  return { library, error, refresh, read, mutate };
}

export type LibraryClient = ReturnType<typeof useLibrary>;
