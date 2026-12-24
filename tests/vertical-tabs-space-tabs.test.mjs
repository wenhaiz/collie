import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const env = {
  spaces: [],
  panes: [],
  terminals: [],
  machines: [{ name: null, layout: "ready" }],
  layoutOptions: {},
  storageMap: new Map(),
  sharedMap: new Map(),
};

function resetEnv() {
  env.spaces = [];
  env.panes = [];
  env.terminals = [];
  env.machines = [{ name: null, layout: "ready" }];
  env.layoutOptions = {};
  env.storageMap.clear();
  env.sharedMap.clear();
}

globalThis.localStorage = {
  getItem(key) {
    return env.storageMap.has(key) ? env.storageMap.get(key) : null;
  },
  setItem(key, value) {
    env.storageMap.set(key, String(value));
  },
  removeItem(key) {
    env.storageMap.delete(key);
  },
};

globalThis.__VT_SPACE_TABS_MOCK__ = {
  spaces: () => env.spaces,
  panes: () => env.panes,
  terminals: () => env.terminals,
  machines: () => env.machines,
  layoutOptions: () => env.layoutOptions,
  shared: (k) => env.sharedMap.get(k),
  setShared: (k, v) => env.sharedMap.set(k, v),
};

function makeNode(tag, value = null) {
  const node = { tag, value, _id: null, _children: [], _props: {}, _transitions: [] };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop === "_id" || prop === "_children" || prop === "_props" || prop === "_transitions" || prop === "tag" || prop === "value") {
        return target[prop];
      }
      return (...args) => {
        if (prop === "id") {
          target._id = args[0];
        } else if (prop === "when") {
          if (args[0] && typeof args[1] === "function") args[1](proxy);
        } else if (prop === "child") {
          if (args[0] !== undefined && args[0] !== null) target._children.push(args[0]);
        } else if (prop === "children") {
          if (Array.isArray(args[0])) target._children.push(...args[0]);
        } else if (prop === "transition") {
          target._transitions.push(args[0]);
        } else if (prop === "h" || prop === "opacity") {
          target._props[prop] = args[0];
        }
        return proxy;
      };
    },
  });
  return proxy;
}

function collectNodes(node, out = new Map()) {
  if (!node || typeof node !== "object") return out;
  if (node._id) out.set(node._id, node);
  for (const child of node._children ?? []) collectNodes(child, out);
  return out;
}

globalThis.__VT_MAKE_NODE__ = makeNode;

const gpuiKitSource = `
export class View {}
export const div = () => globalThis.__VT_MAKE_NODE__("div");
export const svg = (p) => globalThis.__VT_MAKE_NODE__("svg", p);
export const image = (p) => globalThis.__VT_MAKE_NODE__("image", p);
`;

const gpuiBaseSource = `
export const v_flex = () => globalThis.__VT_MAKE_NODE__("v_flex");
export const h_flex = () => globalThis.__VT_MAKE_NODE__("h_flex");
export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
`;

const herdrSource = `
export const spaces = () => globalThis.__VT_SPACE_TABS_MOCK__.spaces();
export const panes = () => globalThis.__VT_SPACE_TABS_MOCK__.panes();
export const terminals = () => globalThis.__VT_SPACE_TABS_MOCK__.terminals();
export const machines = () => globalThis.__VT_SPACE_TABS_MOCK__.machines();
export const theme = () => ({ chrome: "#181818", background: "#1e1e1e", foreground: "#eee", muted: "#aaa", dim: "#666", border: "#333", hover: "#2a2a2a", selected: "#333" });
export const settings = () => ({ zoom: 1 });
export const run = () => {};
export const openOverlay = () => {};
export const hc = async () => ({ code: 0, stdout: JSON.stringify({ machines: [] }) });
export const exec = async () => ({ code: 0, stdout: "" });
export const checking = () => true;
export const shared = (k) => globalThis.__VT_SPACE_TABS_MOCK__.shared(k);
export const setShared = (k, v) => globalThis.__VT_SPACE_TABS_MOCK__.setShared(k, v);
export const layoutOptions = () => globalThis.__VT_SPACE_TABS_MOCK__.layoutOptions();
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
      return { url: `mock:///space-tabs/${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:///space-tabs/gpui-kit") return { format: "module", source: gpuiKitSource, shortCircuit: true };
    if (url === "mock:///space-tabs/gpui-base") return { format: "module", source: gpuiBaseSource, shortCircuit: true };
    if (url === "mock:///space-tabs/herdr") return { format: "module", source: herdrSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { default: SpaceTree } = await import("../mods/vertical-tabs/main.js");

function createView() {
  const view = new SpaceTree();
  view.init({}, { notify() {}, spawn() {}, timer: { every() {} } });
  return view;
}

test("compact mode hides lone idle shell even on active space and auto-expands when busy or multi-tab", () => {
  resetEnv();
  env.layoutOptions = { space_tabs: "compact" };
  env.spaces = [
    { id: "s1", name: "collie", active: true, tabs: [{ id: "t1", name: "zsh", active: true, status: "idle" }] },
    { id: "s2", name: "sorcery", active: false, tabs: [
      { id: "t2", name: "agent task", active: true, status: "working" },
      { id: "t3", name: "zsh", active: false, status: "idle" },
    ] },
  ];
  env.panes = [
    { tab: "t1", terminal: "term-1", program: { name: "zsh", agent: false } },
    { tab: "t2", terminal: "term-2", program: { name: "Antigravity", agent: true } },
    { tab: "t3", terminal: "term-3", program: { name: "zsh", agent: false } },
  ];
  env.terminals = [
    { address: "term-1", state: "live", pid: 1001, foreground: { pid: 1001, name: "zsh" } },
    { address: "term-2", state: "live", pid: 1002, foreground: { pid: 2002, name: "agy" } },
    { address: "term-3", state: "live", pid: 1003, foreground: { pid: 1003, name: "zsh" } },
  ];

  const view = createView();
  let nodes = collectNodes(view.render());

  assert.equal(view.isSpaceExpanded(env.spaces[0]), false);
  assert.equal(view.isSpaceExpanded(env.spaces[1]), false);
  assert.equal(nodes.get("space-tabs-s1")?._props.h, 0);
  assert.equal(nodes.get("space-tabs-s1")?._props.opacity, 0);
  assert.ok(nodes.get("space-tabs-s1")?._transitions.includes("height"));
  assert.equal(nodes.get("space-tabs-s2")?._props.h, 0);
  assert.equal(nodes.has("chevron-s1"), false);
  assert.equal(nodes.has("chevron-s2"), true);
  assert.equal(nodes.has("space-count-s2"), false);

  // Starting a foreground command in s1's lone shell auto-expands s1.
  env.terminals[0].foreground = { pid: 2001, name: "vim" };
  nodes = collectNodes(view.render());
  assert.equal(view.isSpaceExpanded(env.spaces[0]), true);
  assert.equal(nodes.get("space-tabs-s1")?._props.h, 28);
  assert.equal(nodes.get("space-tabs-s1")?._props.opacity, 1);
  assert.equal(nodes.has("tab-t1"), true);
  assert.equal(nodes.has("chevron-s1"), true);

  // Returning to idle collapses s1 again; adding a 2nd tab expands it again.
  env.terminals[0].foreground = { pid: 1001, name: "zsh" };
  nodes = collectNodes(view.render());
  assert.equal(view.isSpaceExpanded(env.spaces[0]), false);
  assert.equal(nodes.get("space-tabs-s1")?._props.h, 0);

  env.spaces[0].tabs.push({ id: "t1b", name: "zsh", active: false, status: "idle" });
  nodes = collectNodes(view.render());
  assert.equal(view.isSpaceExpanded(env.spaces[0]), true);
  assert.equal(nodes.get("space-tabs-s1")?._props.h, 56);
  assert.equal(nodes.has("tab-t1"), true);
  assert.equal(nodes.has("tab-t1b"), true);
});

test("compact and active modes collapse previous space on switch, while all mode keeps both open", () => {
  resetEnv();
  env.layoutOptions = { space_tabs: "active" };
  env.spaces = [
    { id: "s1", name: "collie", active: true, tabs: [{ id: "t1", name: "zsh", active: true, status: "idle" }] },
    { id: "s2", name: "sorcery", active: false, tabs: [{ id: "t2", name: "zsh", active: true, status: "idle" }] },
  ];
  env.panes = [
    { tab: "t1", terminal: "term-1", program: { name: "zsh", agent: false } },
    { tab: "t2", terminal: "term-2", program: { name: "zsh", agent: false } },
  ];
  env.terminals = [
    { address: "term-1", state: "live", pid: 1001, foreground: { pid: 1001, name: "zsh" } },
    { address: "term-2", state: "live", pid: 1002, foreground: { pid: 1002, name: "zsh" } },
  ];

  const view = createView();
  view.render();
  assert.equal(view.isSpaceExpanded(env.spaces[0]), true);
  assert.equal(view.isSpaceExpanded(env.spaces[1]), false);

  // Switch to s2 in active mode: s1 collapses, s2 opens.
  env.spaces[0].active = false;
  env.spaces[1].active = true;
  view.render();
  assert.equal(view.isSpaceExpanded(env.spaces[0]), false);
  assert.equal(view.isSpaceExpanded(env.spaces[1]), true);

  // Switch to all mode and switch back to s1: both stay open.
  env.layoutOptions = { space_tabs: "all" };
  env.spaces[0].active = true;
  env.spaces[1].active = false;
  view.render();
  assert.equal(view.isSpaceExpanded(env.spaces[0]), true);
  assert.equal(view.isSpaceExpanded(env.spaces[1]), true);

  // Switching from all to compact immediately collapses s2 and hides s1's lone idle shell.
  env.layoutOptions = { space_tabs: "compact" };
  view.render();
  assert.equal(view.isSpaceExpanded(env.spaces[0]), false);
  assert.equal(view.isSpaceExpanded(env.spaces[1]), false);
});

test("hand-named lone tab or split-pane lone tab is not treated as a lone idle shell in compact mode", () => {
  resetEnv();
  env.layoutOptions = { space_tabs: "compact" };
  env.spaces = [
    { id: "s1", name: "collie", active: true, tabs: [{ id: "t1", name: "server logs", named: true, active: true, status: "idle" }] },
    { id: "s2", name: "firebolt", active: false, tabs: [{ id: "t2", name: "zsh", active: true, status: "idle" }] },
  ];
  env.panes = [
    { tab: "t1", terminal: "term-1", program: { name: "zsh", agent: false } },
    { tab: "t2", terminal: "term-2a", program: { name: "zsh", agent: false } },
    { tab: "t2", terminal: "term-2b", program: { name: "zsh", agent: false } },
  ];
  env.terminals = [
    { address: "term-1", state: "live", foreground: null },
    { address: "term-2a", state: "live", foreground: null },
    { address: "term-2b", state: "live", foreground: null },
  ];

  const view = createView();
  view.render();
  assert.equal(view.isSpaceExpandable(env.spaces[0]), true);
  assert.equal(view.isSpaceExpanded(env.spaces[0]), true);
  assert.equal(view.isSpaceExpandable(env.spaces[1]), true);
});
