"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import pabumoLogo from "../public/pabumo-logo.png";
import { useConfigProfiles } from "../lib/use-config-profiles";
import { ProfileDialogs, ProfileError } from "./profile-controls";
import { useConsole } from "../lib/use-console";
import { useDictionary } from "../lib/use-dictionary";
import { useLibrary } from "../lib/use-library";
import { useRequestEditor } from "../lib/use-request-editor";
import { ConnectionPanel } from "./connection-panel";
import { CollectionsPanel } from "./collections-panel";
import { LibraryDialogs } from "./library-dialogs";
import { SessionPanel } from "./session-panel";
import { MessagePanel } from "./message-panel";
import { RequestHistory, useResultsPane } from "./request-history";
import { TrafficPanel } from "./traffic-panel";
import { SettingsPanel } from "./settings-panel";
import { Icon } from "./ui";

export function Console() {
  const { snapshot, connected, error, busy, command, execute, refresh, clearError } = useConsole();
  const configEditor = useConfigProfiles(snapshot, connected, execute, refresh);
  const { dictionary, error: dictionaryError } = useDictionary(connected);
  const library = useLibrary(connected);
  const editor = useRequestEditor(dictionary, library, snapshot ? JSON.stringify([snapshot.activeProfile.id, snapshot.activeProfile.revision, snapshot.status.running, snapshot.status.loggedOn, snapshot.status.state]) : "");
  const [page, setPage] = useState<"console" | "settings">("console");
  const [rail, setRail] = useState<"connection" | "collections">("connection");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const results = useResultsPane(snapshot ? snapshot.requests.length > 0 : undefined);
  const initializedRail = useRef(false);
  useEffect(() => {
    if (!library.library || initializedRail.current) return;
    initializedRail.current = true;
    setRail(library.library.collections.length ? "collections" : "connection");
  }, [library.library]);
  const collectionName = library.library?.collections.find((collection) => collection.id === editor.active?.collectionId)?.name;

  return <div className="app-shell">
    <header className="app-header"><a className="brand" href="/" aria-label="Pabumo console"><Image className="brand-mark" src={pabumoLogo} width={32} height={32} alt="" loading="eager" /><span>Pabumo</span></a><nav aria-label="Main navigation"><button type="button" aria-current={page === "console" ? "page" : undefined} onClick={() => setPage("console")}>Console</button><button type="button" aria-current={page === "settings" ? "page" : undefined} onClick={() => setPage("settings")}>Settings</button></nav><span className="protocol-label">FIX 4.4</span></header>
    {error ? <div className="error-banner" role="alert"><span>{error}</span><button className="icon-button" aria-label="Dismiss error" onClick={clearError}><Icon name="close" /></button></div> : null}
    {snapshot && configEditor.draft ? <div className="workspace">
      <aside className="connection-rail" aria-label="Workspace sidebar">
        <button className="sidebar-toggle" aria-expanded={sidebarOpen} aria-controls="sidebar-content" onClick={() => setSidebarOpen(!sidebarOpen)}>
          {rail === "connection" ? "Connection" : "Collections"}<Icon name="chevron" size={14} />
        </button>
        <div id="sidebar-content" className={sidebarOpen ? "sidebar-content expanded" : "sidebar-content"}>
          <div className="pane-switch rail-tabs" role="group" aria-label="Workspace rail">
            <button type="button" aria-pressed={rail === "collections"} onClick={() => setRail("collections")}>Collections</button>
            <button type="button" aria-pressed={rail === "connection"} onClick={() => setRail("connection")}>Connection</button>
          </div>
          <div hidden={rail !== "connection"}><ConnectionPanel editor={configEditor} running={snapshot.status.running} busy={Boolean(busy)} /></div>
          <div hidden={rail !== "collections"}><CollectionsPanel client={library} editor={editor}
            onLoad={(id) => { editor.requestLoad(id); setPage("console"); setSidebarOpen(false); }}
            onNew={() => { editor.requestNew(); setPage("console"); setSidebarOpen(false); }} /></div>
        </div>
      </aside>
      <main id="main-content" className="main-content">
        <SessionPanel profileName={snapshot.activeProfile.name} status={snapshot.status} command={command}
          busy={Boolean(busy) || configEditor.working} startBlocked={configEditor.dirty || configEditor.conflict} />
        {page === "console" ? <>
          <div className="editor-pane">{dictionary
            ? <MessagePanel dictionary={dictionary} enabled={snapshot.status.loggedOn} busy={Boolean(busy)} command={command} editor={editor} collectionName={collectionName} onSent={results.onSent} />
            : <section className="panel message-panel"><h2>Message builder</h2><p className="form-note" role="status">{dictionaryError ? "Dictionary unavailable. Retrying automatically…" : "Loading the FIX 4.4 dictionary…"}</p></section>}
          </div>
          <div className={results.pane ? "results-pane open" : "results-pane"}>
            <div className="pane-switch result-switch" role="group" aria-label="Results">
              <button type="button" aria-expanded={results.pane === "history"} aria-controls="history-output" onClick={() => results.toggle("history")}>Message history</button>
              <button type="button" aria-expanded={results.pane === "traffic"} aria-controls="traffic-output" onClick={() => results.toggle("traffic")}>Traffic</button>
            </div>
            <div id="history-output" className="result-output" hidden={results.pane !== "history"}><RequestHistory key={results.historyKey} requests={snapshot.requests} dictionary={dictionary} /></div>
            <div id="traffic-output" className="result-output" hidden={results.pane !== "traffic"}><TrafficPanel events={snapshot.events} dictionary={dictionary} /></div>
          </div>
        </> : <div className="settings-pane"><h1>Settings</h1><ProfileError editor={configEditor} /><SettingsPanel config={snapshot.config} editor={configEditor} running={snapshot.status.running} busy={Boolean(busy)} command={command} /></div>}
      </main>
    </div> : <main id="main-content" className="engine-loading"><span className="loading-mark" /><h1>Connecting to the local engine</h1><p>{error ? "Start the FIX engine to load your session and configuration. This console will reconnect automatically." : "Loading your session and saved configuration…"}</p></main>}
    <ProfileDialogs editor={configEditor} />
    <LibraryDialogs client={library} editor={editor} />
    <footer className="app-footer"><div><Icon name="monitor" size={19} /><span>Local engine</span><span className="footer-divider" /><span className={`status-dot ${connected ? "online" : ""}`} /><span>{connected ? "Connected" : snapshot ? "Reconnecting" : "Disconnected"}</span></div><span>Pabumo v0.1.0</span></footer>
  </div>;
}
