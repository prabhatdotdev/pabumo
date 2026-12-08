"use client";

import { useLayoutEffect, useRef, useState } from "react";
import type { FixDictionary, SentMessage } from "../lib/types";
import { MessageDetails } from "./message-details";
import { time } from "./ui";

const responseLabels: Record<SentMessage["status"], string> = {
  accepted: "See Traffic", sent: "Awaiting quote", quoted: "Quote received", rejected: "Rejected", partial: "Partial quotes", closed: "Closed", failed: "—",
};

type Pane = "history" | "traffic";

export function useResultsPane(hasHistory: boolean | undefined) {
  const [view, setView] = useState<{ pane: Pane | null | undefined; historyKey: number }>({ pane: undefined, historyKey: 0 });
  if (view.pane === undefined && hasHistory !== undefined) {
    setView({ ...view, pane: hasHistory ? "history" : null });
  }

  function toggle(pane: Pane) {
    setView(current => ({ ...current, pane: current.pane === pane ? null : pane }));
  }
  function onSent() {
    // Restart the list at the newest row only when Send reopens the closed dock.
    setView(current => current.pane ? current : { pane: "history", historyKey: current.historyKey + 1 });
  }
  return { ...view, toggle, onSent };
}

export function RequestHistory({ requests, dictionary }: { requests: SentMessage[]; dictionary: FixDictionary | null }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = requests.find((request) => request.id === selectedId);
  const opener = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (selectedId) back.current?.focus({ preventScroll: true });
    else opener.current?.focus({ preventScroll: true });
  }, [selectedId]);

  return <section className="panel history-panel">
    <h2 className="sr-only">Message history</h2>
    <div className="history-table-scroll" hidden={Boolean(selected)}><table className="data-table history-table">
      <thead><tr><th>Time</th><th>Message</th><th>Local send</th><th>Response</th></tr></thead>
      <tbody>{requests.map((request) => <tr key={request.id} className={selectedId === request.id ? "selected" : ""}>
        <td className="mono">{time(request.createdAt)}</td><td><button className="table-link" onClick={(event) => {
          opener.current = event.currentTarget;
          setSelectedId(request.id);
        }} aria-label={`Inspect sent ${request.msgType} ${request.quoteReqId || request.id}`}>{dictionary?.messages.find((message) => message.msgType === request.msgType)?.name || request.msgType}<span className="history-message-id mono">{request.quoteReqId || request.id.slice(0, 8)}</span></button></td>
        <td><span className={`request-status ${request.status === "failed" ? "failed" : ""}`}>{request.status === "failed" ? "Failed" : "Sent locally"}</span></td><td><span className={`request-status ${request.status}`}>{request.responseTracking === "quote" ? responseLabels[request.status] : "See Traffic"}</span></td>
      </tr>)}</tbody>
    </table>{requests.length === 0 ? <div className="empty-state history-empty">Your sent messages will appear here.</div> : null}</div>
    {selected ? <div className="request-detail">
      <div className="detail-title"><button type="button" ref={back} className="button small" onClick={() => setSelectedId(null)}>Back to history</button><strong>{dictionary?.messages.find((message) => message.msgType === selected.msgType)?.name || selected.msgType} ({selected.msgType})</strong><span className="mono">{selected.quoteReqId || selected.id}</span></div>
      {selected.quotes.length ? <div className="table-scroll"><table className="data-table quote-result-table"><thead><tr><th>Symbol</th><th>Bid</th><th>Offer</th><th>Bid size</th><th>Offer size</th></tr></thead><tbody>{selected.quotes.map((quote, index) => <tr key={quote.quoteId || index}><td>{quote.symbol}</td><td className="mono">{quote.bid || "—"}</td><td className="mono">{quote.offer || "—"}</td><td className="mono">{quote.bidSize || "—"}</td><td className="mono">{quote.offerSize || "—"}</td></tr>)}</tbody></table></div> : null}
      <MessageDetails body={selected} dictionary={dictionary} />
      {selected.responseTracking === "traffic" ? <p className="form-note">{selected.status === "failed" ? "The message was not accepted for local sending." : "Accepted for local sending. Counterparty messages appear in Traffic; their receipt is not inferred from this send."}</p> : selected.status === "sent" || selected.status === "partial" ? <p className="form-note">{selected.status === "partial" ? "Waiting for remaining instrument quotes." : "Accepted for local sending. Awaiting a counterparty quote response."}</p> : null}
      {selected.text || selected.error ? <p className={selected.error || selected.status === "rejected" ? "request-error" : "form-note"}>{selected.error || selected.text}{selected.rejectionReason ? ` (reason ${selected.rejectionReason})` : ""}</p> : null}
      {selected.status === "closed" ? <p className="form-note">The connection ended. This request is read-only.</p> : null}
    </div> : null}
  </section>;
}
