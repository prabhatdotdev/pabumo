"use client";

import { useEffect, useRef, useState } from "react";
import type { ActiveProfile, Config, ConfigUpdate } from "./types";

export type SecretKey = "password" | "tlsTrustStorePassword" | "tlsKeyStorePassword";
type Secrets = Partial<Record<SecretKey, string>>;
type Draft = { config: Config; baseline: Config; profile: ActiveProfile; secrets: Secrets; conflict: boolean };

export function configPayload(config: Config, secrets: Secrets = {}): ConfigUpdate {
  const { hasPassword, hasTrustStorePassword, hasKeyStorePassword, ...values } = config;
  return { ...values, ...secrets };
}
function fingerprint(config: Config) {
  const values = configPayload(config);
  return JSON.stringify(Object.keys(values).sort().map((key) => [key, values[key as keyof ConfigUpdate]]));
}
function edited(state: Draft) {
  return fingerprint(state.config) !== fingerprint(state.baseline) || Object.keys(state.secrets).length > 0;
}
function fresh(config: Config, profile: ActiveProfile): Draft {
  return { config, baseline: config, profile, secrets: {}, conflict: false };
}

export function useConfigDraft(config: Config | null, profile: ActiveProfile | null) {
  const [state, setState] = useState<Draft | null>(() => config && profile ? fresh(config, profile) : null);
  const incoming = useRef({ config, profile });
  incoming.current = { config, profile };
  const key = JSON.stringify({ config, profile });

  useEffect(() => {
    const next = JSON.parse(key) as { config: Config | null; profile: ActiveProfile | null };
    if (!next.config || !next.profile) return;
    setState((current) => {
      if (!current) return fresh(next.config!, next.profile!);
      if (JSON.stringify(current.baseline) === JSON.stringify(next.config) && JSON.stringify(current.profile) === JSON.stringify(next.profile)) return current;
      // Freeze the entire edited profile; mixing live fields can change its destination.
      if (edited(current) || current.conflict) return { ...current, conflict: true };
      return fresh(next.config!, next.profile!);
    });
  }, [key]);

  function update<K extends keyof Config>(name: K, value: Config[K]) {
    setState((current) => current ? { ...current, config: { ...current.config, [name]: value } } : current);
  }
  function secret(name: SecretKey, value: string) {
    setState((current) => current ? { ...current, secrets: { ...current.secrets, [name]: value } } : current);
  }
  function accept(nextConfig: Config, nextProfile: ActiveProfile, preserveEdits = false, submitted?: ConfigUpdate): boolean {
    const latest = incoming.current;
    const superseded = latest.profile && state && latest.profile.id !== state.profile.id && latest.profile.id !== nextProfile.id
      || latest.profile?.id === nextProfile.id && latest.profile.revision > nextProfile.revision;
    if (superseded) { setState((current) => current ? { ...current, conflict: true } : current); return false; }
    setState((current) => {
      if (preserveEdits && current?.profile.id === nextProfile.id) return { ...current, baseline: nextConfig, profile: nextProfile, conflict: false };
      const next = fresh(nextConfig, nextProfile);
      if (submitted && current?.profile.id === nextProfile.id) {
        next.config = { ...next.config };
        for (const key of Object.keys(configPayload(current.config)) as (keyof Config)[]) {
          if (current.config[key] !== submitted[key]) Object.assign(next.config, { [key]: current.config[key] });
        }
        for (const key of Object.keys(current.secrets) as SecretKey[]) {
          if (current.secrets[key] !== submitted[key]) next.secrets[key] = current.secrets[key];
        }
      }
      return next;
    });
    return true;
  }
  function reload() {
    if (incoming.current.config && incoming.current.profile) setState(fresh(incoming.current.config, incoming.current.profile));
  }

  return { draft: state?.config ?? null, profile: state?.profile ?? null, secrets: state?.secrets ?? {}, dirty: Boolean(state && edited(state)), conflict: Boolean(state?.conflict), update, secret, accept, reload, replace: (config: Config, profile: ActiveProfile) => setState(fresh(config, profile)), markConflict: () => setState((current) => current ? { ...current, conflict: true } : current) };
}
