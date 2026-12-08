"use client";

import { useState } from "react";
import type { Command, SessionStatus } from "../lib/types";
import { Icon, time } from "./ui";

const states: Record<SessionStatus["state"], string> = {
  stopped: "Stopped", connecting: "Connecting", loggedOn: "Logged on", loggedOut: "Logged out", loggingOut: "Logging out", error: "Error",
};

export function SessionActions({ status, command, busy, startBlocked = false }: { status: SessionStatus; command: Command; busy: boolean; startBlocked?: boolean }) {
  return <div className="session-actions">
    <button className={`button ${status.running ? "danger" : "primary"}`} disabled={busy || (!status.running && startBlocked)} title={!status.running && startBlocked ? "Save or resolve configuration edits before starting" : undefined} onClick={() => void command(status.running ? "/session/stop" : "/session/start")}><Icon name={status.running ? "stop" : "play"} />{status.running ? "Stop" : "Start session"}</button>
    <button className="button" disabled={busy || (!status.loggedOn && (!status.running || status.state === "loggingOut"))} onClick={() => void command(status.loggedOn ? "/session/logout" : "/session/logon")}><Icon name={status.loggedOn ? "logout" : "logon"} />{status.loggedOn ? "Logout" : "Logon"}</button>
  </div>;
}

interface SessionPanelProps {
  profileName: string;
  status: SessionStatus;
  command: Command;
  busy: boolean;
  startBlocked: boolean;
}

export function SessionPanel({ profileName, status, command, busy, startBlocked }: SessionPanelProps) {
  const [expanded, setExpanded] = useState(false);
  return <section className="session-region" aria-label="FIX session">
    <div className="session-toolbar">
      <div className="session-profile"><span>Profile</span><strong>{profileName}</strong></div>
      <span className="session-state"><span className={`status-dot ${status.loggedOn ? "online" : status.state === "error" ? "error" : ""}`} />{states[status.state]}</span>
      <button className="session-disclosure" type="button" aria-expanded={expanded} aria-controls="session-details" onClick={() => setExpanded(!expanded)}>
        Session details <Icon name="chevron" size={13} />
      </button>
      <SessionActions status={status} command={command} busy={busy} startBlocked={startBlocked} />
    </div>
    {status.error && <p className="session-error" role="alert">{status.error}</p>}
    <div id="session-details" className="heartbeat-body" hidden={!expanded}>
      <dl>
        <div><dt>Sender sequence</dt><dd>{status.running ? status.senderSequence : "—"}</dd></div>
        <div><dt>Target sequence</dt><dd>{status.running ? status.targetSequence : "—"}</dd></div>
        <div><dt>Heartbeat interval</dt><dd>{status.running ? `${status.heartbeatInterval}s` : "—"}</dd></div>
        <div><dt>Last inbound heartbeat</dt><dd>{time(status.lastInboundHeartbeatAt)}</dd></div>
        <div><dt>Last outbound heartbeat</dt><dd>{time(status.lastOutboundHeartbeatAt)}</dd></div>
        <div><dt>Last received traffic</dt><dd>{time(status.lastInboundAt)}</dd></div>
        <div><dt>Probe response</dt><dd>{status.probe ? status.probe.receivedAt ? `Received ${time(status.probe.receivedAt)}` : `Waiting · ${status.probe.id}` : "No probe sent"}</dd></div>
      </dl>
      <button className="button small" disabled={!status.loggedOn || busy} onClick={() => void command("/session/test-request")}><Icon name="refresh" size={14} />Test heartbeat</button>
    </div>
  </section>;
}
