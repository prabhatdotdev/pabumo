import assert from "node:assert/strict";
import test from "node:test";
import { elements, loadModule, renderHook } from "./hook-harness.mjs";

const { TrafficPanel } = loadModule("components/traffic-panel.tsx");
const raw = "  8=FIX.4.4\u000135=R\u000155=EUR/USD\u0001554=[REDACTED]\u0001\r\n  trailing\t ";
const events = [
  { id: 0, timestamp: "2026-10-09T12:00:00Z", direction: "out", msgType: "R", sequence: 1, raw, fields: [{ tag: 55, name: "Symbol", value: "EUR/USD" }, { tag: 554, name: "Password", value: "[REDACTED]" }], category: "application" },
  { id: 1, timestamp: "2026-10-09T12:00:01Z", direction: "in", msgType: "0", sequence: 2, raw: "35=0\u0001", fields: [{ tag: 35, name: "MsgType", value: "0" }], category: "session" },
  { id: 2, timestamp: "2026-10-09T12:00:02Z", direction: "system", msgType: "", sequence: null, raw: "Session started", fields: [], category: "system" },
];
const dictionary = { version: "FIX.4.4", messages: [{ msgType: "R", name: "QuoteRequest", members: [] }], fields: {}, components: {} };
const find = (hook, predicate) => elements(hook.current).find(predicate);
const previews = (hook) => elements(hook.current).filter((item) => item.props.className === "table-link raw-preview");
const textarea = (hook) => find(hook, (item) => item.type === "textarea");
function click(hook, label) {
  const button = find(hook, (item) => item.type === "button" && (item.props.children === label || item.props["aria-label"] === label));
  assert(button, `missing button: ${label}`);
  button.props.onClick();
  hook.render();
}

test("Traffic filters and inspector views preserve selection and the exact redacted raw message", () => {
  const original = structuredClone(events);
  const hook = renderHook(() => TrafficPanel({ events, dictionary }));
  try {
    assert.equal(previews(hook).length, 3);
    assert.deepEqual(elements(hook.current).filter((item) => item.props.role === "group").map((item) => item.props["aria-label"]), ["Traffic filter", "Message view"]);
    click(hook, "Application");
    assert.equal(previews(hook).length, 1);
    assert.equal(find(hook, (item) => item.props.children === "Application").props["aria-pressed"], true);
    click(hook, "Inspect QuoteRequest 0");
    assert.equal(previews(hook)[0].props["aria-expanded"], true);
    assert.equal(textarea(hook).props.value, raw);
    assert.equal(textarea(hook).props.readOnly, true);
    assert.equal(textarea(hook).props.rows, 6);
    assert.equal(textarea(hook).props.wrap, "soft");
    assert.equal(textarea(hook).props["aria-label"], "Raw message");
    click(hook, "Fields");
    assert.equal(textarea(hook), undefined);
    assert.equal(previews(hook)[0].props.children, "Symbol=EUR/USD · Password=[REDACTED]");
    assert(find(hook, (item) => item.type === "td" && item.props.children === "[REDACTED]"));
    click(hook, "Session");
    assert.equal(previews(hook).length, 1);
    assert.equal(previews(hook)[0].props["aria-label"], "Inspect Heartbeat 1");
    assert(find(hook, (item) => item.props.className === "traffic-inspector"), "filter changes retain the existing inspector selection");
    click(hook, "Raw");
    assert.equal(textarea(hook).props.value, raw);
    click(hook, "All");
    assert.equal(previews(hook).length, 3);
    click(hook, "Inspect QuoteRequest 0");
    assert.equal(textarea(hook), undefined, "inspecting the selected row toggles it closed");
    click(hook, "Inspect QuoteRequest 0");
    click(hook, "Close message inspector");
    assert.equal(textarea(hook), undefined);
    assert.equal(previews(hook)[0].props["aria-expanded"], false);
    assert.deepEqual(events, original, "viewing Traffic must not rewrite payloads or redactions");
  } finally { hook.unmount(); }
});

test("Traffic reflects updated events and empty filters without retaining a removed inspector", () => {
  let currentEvents = events;
  const hook = renderHook(() => TrafficPanel({ events: currentEvents, dictionary: null }));
  try {
    click(hook, "Inspect R 0");
    currentEvents = [{ ...events[0], raw: "updated\u0001  " }];
    hook.render();
    assert.equal(textarea(hook).props.value, currentEvents[0].raw);
    click(hook, "Session");
    assert.equal(previews(hook).length, 0);
    assert(find(hook, (item) => item.props.children === "No messages match this filter."));
    currentEvents = [];
    hook.render();
    assert.equal(textarea(hook), undefined);
    assert(find(hook, (item) => item.props.children === "Start a session to see FIX messages here."));
  } finally { hook.unmount(); }
});

test("Traffic search is a trimmed literal match across raw, type and parsed metadata without changing selection", () => {
  let currentEvents = [...events, { ...events[0], id: 3, raw: "Metadata only", fields: [{ tag: 7777, name: "UnusualField", value: "RFQ-123" }] }];
  const original = structuredClone(currentEvents);
  const hook = renderHook(() => TrafficPanel({ events: currentEvents, dictionary }));
  const search = (value) => { find(hook, (item) => item.type === "input" && item.props.type === "search").props.onChange({ target: { value } }); hook.render(); };
  try {
    click(hook, "Inspect QuoteRequest 0");
    for (const [query, count] of [["  eur/usd  ", 1], ["QuoteRequest", 2], ["35=R", 1], ["7777", 1], ["unusualfield", 1], ["rfq-123", 1], [".*", 0]]) {
      search(query); assert.equal(previews(hook).length, count, query);
      assert.equal(textarea(hook).props.value, raw, "search preserves the inspected event");
    }
    search("heartbeat"); click(hook, "Application"); assert.equal(previews(hook).length, 0);
    click(hook, "Session"); assert.equal(previews(hook).length, 1);
    click(hook, "All"); search("RFQ-123");
    currentEvents = [...currentEvents, { ...events[0], id: 4, raw: "RFQ-123 update" }]; hook.render();
    assert.equal(previews(hook).length, 2, "incoming events respect the active search");
    search("  "); assert.equal(previews(hook).length, 5);
    assert.deepEqual(currentEvents.slice(0, 4), original);
  } finally { hook.unmount(); }
});

test("Copy raw preserves exact redacted text in both views and reports clipboard failures", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const copied = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { async writeText(value) { copied.push(value); } } } });
  const hook = renderHook(() => TrafficPanel({ events, dictionary }));
  try {
    click(hook, "Inspect QuoteRequest 0"); click(hook, "Copy raw"); await hook.flush();
    assert.deepEqual(copied, [raw]);
    assert(find(hook, (item) => item.props.role === "status" && item.props.children === "Copied raw message."));
    click(hook, "Fields"); click(hook, "Copy raw"); await hook.flush(); assert.deepEqual(copied, [raw, raw]);
    navigator.clipboard.writeText = async () => { throw new Error("Clipboard denied"); };
    click(hook, "Copy raw"); await hook.flush();
    assert(find(hook, (item) => item.props.role === "alert" && item.props.children.startsWith("Copy failed.")));
    navigator.clipboard = undefined;
    click(hook, "Raw"); click(hook, "Copy raw"); await hook.flush();
    assert.equal(textarea(hook).props.value, raw, "manual copying stays available without Clipboard API");
    assert(find(hook, (item) => item.props.role === "alert" && item.props.children.startsWith("Copy failed.")));
  } finally { hook.unmount(); if (previous) Object.defineProperty(globalThis, "navigator", previous); else delete globalThis.navigator; }
});

test("A delayed copy cannot show feedback after selecting or reopening another inspector", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let complete;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: () => new Promise((resolve) => { complete = resolve; }) } } });
  const hook = renderHook(() => TrafficPanel({ events, dictionary }));
  try {
    click(hook, "Inspect QuoteRequest 0"); click(hook, "Copy raw");
    click(hook, "Inspect Heartbeat 1"); complete(); await hook.flush();
    assert.equal(textarea(hook).props.value, events[1].raw);
    assert(!find(hook, (item) => item.props.className === "form-note traffic-copy-notice"));
    click(hook, "Inspect QuoteRequest 0"); click(hook, "Copy raw");
    click(hook, "Close message inspector"); click(hook, "Inspect QuoteRequest 0"); complete(); await hook.flush();
    assert(!find(hook, (item) => item.props.className === "form-note traffic-copy-notice"));
  } finally { hook.unmount(); if (previous) Object.defineProperty(globalThis, "navigator", previous); else delete globalThis.navigator; }
});
