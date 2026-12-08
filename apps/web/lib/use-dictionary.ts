"use client";

import { useEffect, useState } from "react";
import type { FixDictionary } from "./types";

export function useDictionary(connected: boolean) {
  const [dictionary, setDictionary] = useState<FixDictionary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (dictionary) return;
    const abort = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const response = await fetch("/api/dictionary", { cache: "no-store", signal: abort.signal });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || "The FIX dictionary is unavailable.");
        if (!abort.signal.aborted) {
          setDictionary(body as FixDictionary);
          setError(null);
        }
      } catch (failure) {
        if (abort.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : "The FIX dictionary is unavailable.");
        retry = setTimeout(load, 3000);
      }
    }
    void load();
    return () => { abort.abort(); clearTimeout(retry); };
  }, [connected, dictionary]);

  return { dictionary, error };
}
