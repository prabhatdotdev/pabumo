import type { ReactNode } from "react";

// Feather v4.29.2 geometry; source mapping and MIT grant are in THIRD_PARTY_NOTICES.md.
const paths = {
  play: "M5 3L19 12L5 21Z",
  stop: "M5 3H19A2 2 0 0 1 21 5V19A2 2 0 0 1 19 21H5A2 2 0 0 1 3 19V5A2 2 0 0 1 5 3Z",
  logon: "M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17L15 12L10 7M15 12L3 12",
  logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17L21 12L16 7M21 12L9 12",
  save: "M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2zM17 21L17 13L7 13L7 21M7 3L7 8L15 8",
  send: "M22 2L11 13M22 2L15 22L11 13L2 9Z",
  plus: "M12 5L12 19M5 12L19 12",
  close: "M18 6L6 18M6 6L18 18",
  monitor: "M4 3H20A2 2 0 0 1 22 5V15A2 2 0 0 1 20 17H4A2 2 0 0 1 2 15V5A2 2 0 0 1 4 3ZM8 21L16 21M12 17L12 21",
  refresh: "M23 4L23 10L17 10M20.49 15a9 9 0 1 1-2.12-9.36L23 10",
  chevron: "M6 9L12 15L18 9",
  arrowIn: "M17 7L7 17M17 17L7 17L7 7",
  arrowOut: "M7 17L17 7M7 7L17 7L17 17",
} as const;

export function Icon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill={name === "play" || name === "stop" ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <label className="field"><span>{label}</span>{children}{hint ? <small>{hint}</small> : null}</label>;
}

export function time(value: string | null | undefined) {
  if (!value) return "—";
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}
