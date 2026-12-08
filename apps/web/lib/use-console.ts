"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Command, Mutation, Snapshot } from "./types";

export class CommandError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export function useConsole() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const streamRevision = useRef(0);
  const latestSnapshot = useRef<Snapshot | null>(null);
  const receive = useCallback((next: Snapshot) => { latestSnapshot.current = next; setSnapshot(next); }, []);

  useEffect(() => {
    const abort = new AbortController();
    let receivedSnapshot = false;
    let stream: EventSource;
    let retry: ReturnType<typeof setTimeout> | undefined;
    function connect() {
      if (abort.signal.aborted) return;
      const nextStream = new EventSource("/api/events");
      stream = nextStream;
      nextStream.addEventListener("snapshot", (event: MessageEvent<string>) => {
        if (abort.signal.aborted) return;
        try {
          const next = JSON.parse(event.data) as Snapshot;
          receivedSnapshot = true;
          streamRevision.current += 1;
          receive(next);
          setConnected(true);
          setConnectionError(null);
        } catch {
          setConnected(false);
        }
      });
      nextStream.onerror = () => {
        if (abort.signal.aborted) return;
        setConnected(false);
        if (nextStream.readyState === EventSource.CLOSED && retry === undefined) {
          retry = setTimeout(() => { retry = undefined; connect(); }, 3000);
        }
      };
    }
    connect();
    void fetch("/api/session", { cache: "no-store", signal: abort.signal })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || "FIX engine is unavailable.");
        if (!receivedSnapshot) receive(body as Snapshot);
      })
      .catch((failure: Error) => {
        if (!abort.signal.aborted && !receivedSnapshot) setConnectionError(failure.message);
      });
    return () => {
      abort.abort();
      clearTimeout(retry);
      stream.close();
    };
  }, [receive]);

  const refresh = useCallback(async () => {
    const revision = streamRevision.current;
    const response = await fetch("/api/session", { cache: "no-store" });
    const body = await response.json();
    if (!response.ok) throw new CommandError(body.error || "FIX engine is unavailable.", response.status);
    if (streamRevision.current === revision) { receive(body as Snapshot); return body as Snapshot; }
    return latestSnapshot.current!;
  }, [receive]);

  const execute: Mutation = useCallback(async (path: string, body: unknown = {}, method: "POST" | "PUT" | "DELETE" = "POST") => {
    const revision = streamRevision.current;
    setBusy(path);
    setError(null);
    try {
      const response = await fetch(`/api${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new CommandError(result.error || "The command could not be completed.", response.status);
      // A command response can arrive after a newer live snapshot.
      if (streamRevision.current === revision) receive(result as Snapshot);
      return result as Snapshot;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The command could not be completed.");
      throw failure;
    } finally {
      setBusy(null);
    }
  }, [receive]);

  const command: Command = useCallback(async (...args) => {
    try { await execute(...args); return true; } catch { return false; }
  }, [execute]);

  return { snapshot, connected, error: error || connectionError, busy, command, execute, refresh, clearError: () => { setError(null); setConnectionError(null); } };
}
