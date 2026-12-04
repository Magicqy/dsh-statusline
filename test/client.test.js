import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
const cwdA = "C:/repo-a";
const cwdB = "C:/repo-b";

// A lightweight slot/React-hook harness, with deterministic timers and no browser/network.
function mount({ actionResults = [], actions = [{ id: "pull", label: "Pull" }, { id: "fetch", label: "Fetch" }] } = {}) {
  const hooks = [];
  let cursor = 0, component, sessionId = "a", rendered;
  const pendingEffects = [];
  const timers = new Map();
  let timerId = 0;
  const requests = [];
  const listeners = new Map();
  const sessions = {
    byId: { a: { cwd: cwdA }, b: { cwd: cwdB } },
    ids: ["a", "b"],
  };
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    Fragment: Symbol("Fragment"),
    useState(initial) {
      const i = cursor++;
      if (!hooks[i]) hooks[i] = { value: typeof initial === "function" ? initial() : initial };
      return [hooks[i].value, (value) => { hooks[i].value = typeof value === "function" ? value(hooks[i].value) : value; }];
    },
    useRef(initial) {
      const i = cursor++;
      if (!hooks[i]) hooks[i] = { current: initial };
      return hooks[i];
    },
    useCallback(callback, deps) {
      const i = cursor++;
      if (!sameDeps(hooks[i]?.deps, deps)) hooks[i] = { deps, callback };
      return hooks[i].callback;
    },
    useEffect(effect, deps) {
      const i = cursor++;
      if (sameDeps(hooks[i]?.deps, deps)) return;
      const previous = hooks[i];
      hooks[i] = { deps };
      pendingEffects.push(() => { previous?.cleanup?.(); hooks[i].cleanup = effect(); });
    },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const fetch = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/git")) {
      const cwd = parsed.searchParams.get("cwd");
      return { ok: true, json: async () => ({ cwd, inRepo: true, branch: "main", actions }) };
    }
    if (parsed.pathname.endsWith("/action")) {
      requests.push(JSON.parse(options.body));
      const result = actionResults.shift();
      if (result instanceof Error) throw result;
      const data = await result;
      return { ok: data.ok, status: data.ok ? 200 : 502, json: async () => data };
    }
    return { ok: true };
  };
  runInNewContext(source, {
    URL,
    fetch,
    window: {
      location: { href: "http://localhost/" },
      __ModuleLoader__: { load({ factory }) {
        const plugin = factory((name) => name === "react" ? react : { jsx, jsxs: jsx });
        plugin.apply({
          sessions: { list: () => {} },
          effect: (fn) => fn(),
          slots: { inject: (_name, fn) => fn(), register: (_options, view) => { component = view; } },
        });
      } },
    },
    document: {
      baseURI: "http://localhost/", hidden: false,
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); },
    },
    setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout: (id) => timers.delete(id),
  });
  function render() {
    cursor = 0;
    rendered = component({ sessionId, useStatusSessions: (selector) => selector(sessions) });
    pendingEffects.splice(0).forEach((effect) => effect());
    return rendered;
  }
  async function flush() {
    render();
    await new Promise((resolve) => setImmediate(resolve));
    return render();
  }
  function* nodes(node = rendered) {
    if (Array.isArray(node)) {
      for (const child of node) yield* nodes(child);
    } else if (node !== null && typeof node === "object" && node.props) {
      if (typeof node.type === "function") yield* nodes(node.type(node.props));
      else { yield node; yield* nodes(node.props.children); }
    }
  }
  function text(node) {
    if (Array.isArray(node)) return node.map(text).join(" ");
    if (node !== null && typeof node === "object" && node.props) return text(typeof node.type === "function" ? node.type(node.props) : node.props.children);
    return typeof node === "string" || typeof node === "number" ? String(node) : "";
  }
  return {
    flush, render, requests,
    find: (id) => [...nodes()].find((node) => node.props["data-dsh-statusline"] === id),
    button: (label) => [...nodes()].find((node) => node.type === "button" && text(node) === label),
    text: () => text(rendered),
    switchTo: (id) => { sessionId = id; },
    expireNotice() {
      for (const [id, timer] of timers) if (timer.delay === 6000) { timers.delete(id); timer.fn(); }
      render();
    },
    escape: () => { listeners.get("keydown")?.({ key: "Escape" }); render(); },
  };
}

const failure = { ok: false, code: 1, command: "git pull", message: "fatal: no tracking information\nOriginal Git output" };
const success = { ok: true, code: 0, command: "git fetch", message: "Already up to date." };

test("failure notice expires but the error details stay accessible until cleared", async () => {
  const view = mount({ actionResults: [failure] });
  await view.flush();
  view.find("pull").props.onClick();
  await view.flush();
  assert.ok(view.find("action-notice"));
  assert.match(view.text(), /Pull failed.*fatal: no tracking information/);
  assert.ok(view.find("last-error"));
  view.expireNotice();
  assert.equal(view.find("action-notice"), undefined);
  view.find("last-error").props.onClick();
  view.render();
  assert.ok(view.find("action-details"));
  assert.match(view.text(), /Exit code: 1/);
  assert.match(view.text(), /git pull/);
  assert.match(view.text(), /Original Git output/);
  view.escape();
  assert.equal(view.find("action-details"), undefined);
  assert.ok(view.find("last-error"));
  view.find("last-error").props.onClick();
  view.render();
  view.button("Clear error").props.onClick();
  view.render();
  assert.equal(view.find("last-error"), undefined);
});

test("disabled actions show their reason and do not send a request", async () => {
  const view = mount({ actions: [{ id: "pull", label: "Pull", disabledReason: "No upstream configured" }] });
  await view.flush();
  const button = view.find("pull");
  assert.equal(button.props.disabled, true);
  assert.equal(button.props.title, "No upstream configured");
  button.props.onClick();
  await view.flush();
  assert.equal(view.requests.length, 0);
});

test("unrelated success keeps the previous error, successful retry clears it", async () => {
  const view = mount({ actionResults: [failure, success, { ...success, command: "git pull" }] });
  await view.flush();
  view.find("pull").props.onClick();
  await view.flush();
  view.find("fetch").props.onClick();
  await view.flush();
  assert.match(view.text(), /Fetch succeeded/);
  assert.ok(view.find("last-error"));
  view.find("pull").props.onClick();
  await view.flush();
  assert.match(view.text(), /Pull succeeded/);
  assert.equal(view.find("last-error"), undefined);
});

test("in-flight action feedback belongs to the initiating session and double clicks are ignored", async () => {
  let resolve;
  const view = mount({ actionResults: [new Promise((done) => { resolve = done; })] });
  await view.flush();
  const start = view.find("pull").props.onClick;
  start(); start();
  assert.equal(view.requests.length, 1);
  view.switchTo("b");
  await view.flush();
  assert.equal(view.find("pull").props.disabled, true);
  resolve(failure);
  await view.flush();
  assert.equal(view.find("action-notice"), undefined);
  assert.equal(view.find("last-error"), undefined);
  assert.equal(view.find("pull").props.disabled, false);
  view.switchTo("a");
  await view.flush();
  assert.ok(view.find("last-error"));
  assert.equal(view.requests[0].cwd, cwdA);
});

test("composite failures show the Git error instead of an earlier step heading", async () => {
  const view = mount({ actionResults: [{ ...failure, command: "git fetch; git pull", message: "[1/2] git fetch\nFetched refs\n[2/2] git pull\nfatal: no tracking information\nstep 2 failed: exit 1" }] });
  await view.flush();
  view.find("pull").props.onClick();
  await view.flush();
  assert.match(view.text(), /Pull failed.*fatal: no tracking information/);
  assert.doesNotMatch(view.text(), /Fetched refs/);
  view.button("Details").props.onClick();
  view.render();
  assert.match(view.text(), /Fetched refs/);
  assert.match(view.text(), /step 2 failed: exit 1/);
});

test("connection errors use the same persistent feedback path", async () => {
  const view = mount({ actionResults: [new Error("Connection lost")] });
  await view.flush();
  view.find("pull").props.onClick();
  await view.flush();
  assert.match(view.text(), /Connection lost/);
  view.button("Details").props.onClick();
  view.render();
  assert.match(view.text(), /Exit code: —/);
  assert.ok(view.find("last-error"));
});
