import assert from "node:assert/strict";
import test from "node:test";
import { elements, loadModule, renderHook } from "./hook-harness.mjs";

const { SessionActions, SessionPanel } = loadModule("components/session-panel.tsx");
const buttons = (status, options = {}) => elements(SessionActions({ status, busy: false, command: async () => true, ...options })).filter((item) => item.type === "button");
const label = (button) => button.props.children.filter((child) => typeof child === "string").join("");

test("two session buttons follow live status and dispatch the existing commands", () => {
  const calls = [];
  const command = async (path) => { calls.push(path); return true; };
  for (const [status, labels, paths, icons, disabled] of [
    [{ running: false, loggedOn: false, state: "stopped" }, ["Start session", "Logon"], ["/session/start", "/session/logon"], ["play", "logon"], [false, true]],
    [{ running: true, loggedOn: false, state: "connecting" }, ["Stop", "Logon"], ["/session/stop", "/session/logon"], ["stop", "logon"], [false, false]],
    [{ running: true, loggedOn: true, state: "loggedOn" }, ["Stop", "Logout"], ["/session/stop", "/session/logout"], ["stop", "logout"], [false, false]],
    [{ running: true, loggedOn: false, state: "loggedOut" }, ["Stop", "Logon"], ["/session/stop", "/session/logon"], ["stop", "logon"], [false, false]],
    [{ running: false, loggedOn: false, state: "error" }, ["Start session", "Logon"], ["/session/start", "/session/logon"], ["play", "logon"], [false, true]],
  ]) {
    const controls = buttons(status, { command });
    assert.equal(controls.length, 2);
    assert.deepEqual(controls.map(label), labels);
    assert.deepEqual(controls.map((button) => button.props.children[0].props.name), icons);
    assert.deepEqual(controls.map((button) => button.props.disabled), disabled);
    assert.equal(controls[0].props.className, `button ${status.running ? "danger" : "primary"}`);
    controls.forEach((button) => button.props.onClick());
    assert.deepEqual(calls.splice(0), paths);
    assert.deepEqual(controls.map(label), labels, "commands do not change labels before a new snapshot");
  }
});

test("session toggles preserve busy, configuration and logout transition guards", () => {
  for (const status of [
    { running: false, loggedOn: false, state: "stopped" },
    { running: true, loggedOn: false, state: "connecting" },
    { running: true, loggedOn: true, state: "loggedOn" },
  ]) assert.deepEqual(buttons(status, { busy: true }).map((button) => button.props.disabled), [true, true]);

  const blocked = buttons({ running: false, loggedOn: false, state: "stopped" }, { startBlocked: true })[0];
  assert.equal(blocked.props.disabled, true);
  assert.match(blocked.props.title, /Save or resolve configuration edits/);
  const stop = buttons({ running: true, loggedOn: true, state: "loggedOn" }, { startBlocked: true })[0];
  assert.equal(stop.props.disabled, false);
  assert.equal(stop.props.title, undefined);

  for (const loggedOn of [false, true]) {
    const control = buttons({ running: true, loggedOn, state: "loggingOut" })[1];
    assert.equal(label(control), loggedOn ? "Logout" : "Logon");
    assert.equal(control.props.disabled, !loggedOn);
  }
});

test("session errors stay visible while monitoring details are collapsed", () => {
  const panel = renderHook(() => SessionPanel({
    profileName: "Test peer", status: { state: "error", error: "Connection failed", running: false },
    busy: false, startBlocked: false, command: async () => true,
  }));
  const find = (test) => elements(panel.current).find(test);
  const details = () => find(node => node.props.id === "session-details");
  const toggle = () => find(node => node.props["aria-controls"] === "session-details");

  assert.equal(details().props.hidden, true);
  const alert = find(node => node.props.role === "alert");
  assert.equal(alert.props.children, "Connection failed");
  assert.ok(!elements(details()).includes(alert));
  toggle().props.onClick();
  panel.render();
  assert.equal(toggle().props["aria-expanded"], true);
  assert.equal(details().props.hidden, false);
});
