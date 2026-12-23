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
  renames: [],
  execHandler: async () => ({ code: 0, stdout: "" }),
  spawns: [],
};

function resetEnv() {
  env.spaces = [];
  env.panes = [];
  env.terminals = [];
  env.machines = [{ name: null, layout: "ready" }];
  env.layoutOptions = {};
  env.storageMap.clear();
  env.renames.length = 0;
  env.execHandler = async () => ({ code: 0, stdout: "" });
  env.spawns.length = 0;
}

function applyRename(id, name) {
  env.renames.push({ id, name });
  for (const space of env.spaces) {
    for (const tab of space.tabs ?? []) {
      if (tab.id === id) {
        tab.name = name;
        tab.named = true;
      }
    }
  }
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

globalThis.__VT_MOCK__ = {
  spaces: () => env.spaces,
  panes: () => env.panes,
  terminals: () => env.terminals,
  machines: () => env.machines,
  run: (cmd, args) => {
    if (cmd === "tab.rename") applyRename(args.id, args.name);
  },
  exec: (...args) => env.execHandler(...args),
  hc: async () => ({ code: 0, stdout: JSON.stringify({ machines: [] }) }),
  layoutOptions: () => env.layoutOptions,
};

const gpuiKitSource = `
export class View {}
export const div = () => ({});
export const svg = () => ({});
export const image = () => ({});
`;

const gpuiBaseSource = `
export const v_flex = () => ({});
export const h_flex = () => ({});
export const ScrollHandle = { new: () => ({}) };
`;

const herdrSource = `
export const spaces = () => globalThis.__VT_MOCK__.spaces();
export const panes = () => globalThis.__VT_MOCK__.panes();
export const terminals = () => globalThis.__VT_MOCK__.terminals();
export const machines = () => globalThis.__VT_MOCK__.machines();
export const theme = () => ({});
export const settings = () => ({});
export const run = (cmd, args) => globalThis.__VT_MOCK__.run(cmd, args);
export const openOverlay = () => {};
export const hc = (...args) => globalThis.__VT_MOCK__.hc(...args);
export const exec = (...args) => globalThis.__VT_MOCK__.exec(...args);
export const checking = () => true;
export const shared = () => undefined;
export const setShared = () => {};
export const layoutOptions = () => globalThis.__VT_MOCK__.layoutOptions();
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
      return { url: `mock:///${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:///gpui-kit") return { format: "module", source: gpuiKitSource, shortCircuit: true };
    if (url === "mock:///gpui-base") return { format: "module", source: gpuiBaseSource, shortCircuit: true };
    if (url === "mock:///herdr") return { format: "module", source: herdrSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { default: SpaceTree } = await import("../mods/vertical-tabs/main.js");

function createCx() {
  return {
    notify() {},
    spawn(body) {
      const p = Promise.resolve().then(() => body());
      env.spawns.push(p);
      return p;
    },
    timer: { every() {} },
  };
}

async function flushSpawns() {
  while (env.spawns.length > 0) {
    const batch = env.spawns.splice(0, env.spawns.length);
    await Promise.all(batch);
  }
}

function makeView() {
  const view = new SpaceTree();
  const cx = createCx();
  view.init({}, cx);
  return { view, cx };
}

function setupAgyTab({ tabId = "tb1", addr = "t1", pid = 1001, name = "tb1", named = false } = {}) {
  env.spaces = [{ id: "sp1", name: "collie", machine: null, tabs: [{ id: tabId, name, named }] }];
  env.panes = [{ tab: tabId, pane: "p1", terminal: addr, focused: true, app: "antigravity", status: "idle", title: "agy", program: { key: "antigravity", name: "Antigravity", agent: true } }];
  env.terminals = [{ address: addr, state: "live", pid: 500, foreground: { name: "agy", pid } }];
}

test("exiting agy to shell and launching a new agy does not reuse previous session title", async () => {
  resetEnv();
  setupAgyTab({ pid: 1001 });
  const { view, cx } = makeView();

  env.execHandler = async (_cmd, args) => {
    const script = args[1];
    if (script.includes("lsof")) {
      return { code: 0, stdout: "p1001\nn/Users/u/.gemini/antigravity-cli/presence/11111111-1111-1111-1111-111111111111.lock\n" };
    }
    return { code: 0, stdout: JSON.stringify([{ conversation_id: "11111111-1111-1111-1111-111111111111", title: "Old Session", preview: "" }]) };
  };

  view.refreshAgyTitles(cx);
  await flushSpawns();
  // Confirm autoNames records the applied title on the next tick.
  view.followTitles();
  assert.equal(env.spaces[0].tabs[0].name, "Old Session");

  // Exit agy back to zsh.
  env.panes[0] = { tab: "tb1", pane: "p1", terminal: "t1", focused: true, app: null, status: null, title: "~/collie", program: { key: "zsh", name: "zsh", agent: false } };
  env.terminals[0] = { address: "t1", state: "live", pid: 500, foreground: { name: "zsh", pid: 500 } };
  view.followTitles();
  view.followTitles();
  assert.equal(env.spaces[0].tabs[0].name, "zsh");
  assert.equal(view.agyTitles.has("t1"), false);

  // Launch a brand new agy session with no lock/summary yet.
  env.panes[0] = { tab: "tb1", pane: "p1", terminal: "t1", focused: true, app: "antigravity", status: "idle", title: "agy", program: { key: "antigravity", name: "Antigravity", agent: true } };
  env.terminals[0] = { address: "t1", state: "live", pid: 500, foreground: { name: "agy", pid: 2002 } };
  env.execHandler = async (_cmd, args) => {
    const script = args[1];
    if (script.includes("lsof")) return { code: 0, stdout: "" };
    return { code: 0, stdout: "" };
  };

  view.followTitles();
  assert.equal(env.spaces[0].tabs[0].name, "Antigravity");

  view.refreshAgyTitles(cx);
  await flushSpawns();
  assert.equal(env.spaces[0].tabs[0].name, "Antigravity");
});

test("restarting agy with a new PID immediately invalidates cached title", async () => {
  resetEnv();
  setupAgyTab({ pid: 1001 });
  const { view, cx } = makeView();

  env.execHandler = async (_cmd, args) => {
    const script = args[1];
    if (script.includes("lsof")) {
      return { code: 0, stdout: "p1001\nn/Users/u/.gemini/antigravity-cli/presence/11111111-1111-1111-1111-111111111111.lock\n" };
    }
    return { code: 0, stdout: JSON.stringify([{ conversation_id: "11111111-1111-1111-1111-111111111111", title: "Old Session", preview: "" }]) };
  };

  view.refreshAgyTitles(cx);
  await flushSpawns();
  view.followTitles();
  assert.equal(env.spaces[0].tabs[0].name, "Old Session");

  // New agy process starts before followTitles ever observes zsh.
  env.terminals[0] = { address: "t1", state: "live", pid: 500, foreground: { name: "agy", pid: 2002 } };
  view.followTitles();
  assert.equal(env.spaces[0].tabs[0].name, "Antigravity");
  assert.equal(view.agyTitles.has("t1"), false);
});

test("starting a new session inside the same agy process resets auto-named tab to Antigravity", async () => {
  resetEnv();
  setupAgyTab({ pid: 1001 });
  const { view, cx } = makeView();

  env.execHandler = async (_cmd, args) => {
    const script = args[1];
    if (script.includes("lsof")) {
      return { code: 0, stdout: "p1001\nn/Users/u/.gemini/antigravity-cli/presence/11111111-1111-1111-1111-111111111111.lock\n" };
    }
    return { code: 0, stdout: JSON.stringify([{ conversation_id: "11111111-1111-1111-1111-111111111111", title: "Old Session", preview: "" }]) };
  };

  view.refreshAgyTitles(cx);
  await flushSpawns();
  view.followTitles();
  assert.equal(env.spaces[0].tabs[0].name, "Old Session");

  // Same PID switches to a brand-new conversation not yet in conversation_summaries.db.
  env.execHandler = async (_cmd, args) => {
    const script = args[1];
    if (script.includes("lsof")) {
      return { code: 0, stdout: "p1001\nn/Users/u/.gemini/antigravity-cli/presence/22222222-2222-2222-2222-222222222222.lock\n" };
    }
    return { code: 0, stdout: "" };
  };

  view.refreshAgyTitles(cx);
  await flushSpawns();
  assert.equal(env.spaces[0].tabs[0].name, "Antigravity");
  assert.equal(view.agyTitles.has("t1"), false);

  // Once the new session gets a summary title, tab updates to it.
  view.followTitles();
  env.execHandler = async (_cmd, args) => {
    const script = args[1];
    if (script.includes("lsof")) {
      return { code: 0, stdout: "p1001\nn/Users/u/.gemini/antigravity-cli/presence/22222222-2222-2222-2222-222222222222.lock\n" };
    }
    return { code: 0, stdout: JSON.stringify([{ conversation_id: "22222222-2222-2222-2222-222222222222", title: "New Session", preview: "" }]) };
  };

  view.refreshAgyTitles(cx);
  await flushSpawns();
  assert.equal(env.spaces[0].tabs[0].name, "New Session");
});

test("hand-set tab name is preserved even when agy session title clears", async () => {
  resetEnv();
  setupAgyTab({ pid: 1001, name: "My Custom Tab", named: true });
  const { view, cx } = makeView();

  env.execHandler = async (_cmd, args) => {
    const script = args[1];
    if (script.includes("lsof")) {
      return { code: 0, stdout: "p1001\nn/Users/u/.gemini/antigravity-cli/presence/11111111-1111-1111-1111-111111111111.lock\n" };
    }
    return { code: 0, stdout: "" };
  };

  view.refreshAgyTitles(cx);
  await flushSpawns();
  assert.equal(env.spaces[0].tabs[0].name, "My Custom Tab");
  assert.equal(env.renames.length, 0);
});

test("transient sqlite error or foreground child command does not wipe active agy title", async () => {
  resetEnv();
  setupAgyTab({ pid: 1001 });
  const { view, cx } = makeView();

  env.execHandler = async (_cmd, args) => {
    const script = args[1];
    if (script.includes("lsof")) {
      return { code: 0, stdout: "p1001\nn/Users/u/.gemini/antigravity-cli/presence/11111111-1111-1111-1111-111111111111.lock\n" };
    }
    return { code: 0, stdout: JSON.stringify([{ conversation_id: "11111111-1111-1111-1111-111111111111", title: "Active Session", preview: "" }]) };
  };

  view.refreshAgyTitles(cx);
  await flushSpawns();
  view.followTitles();
  assert.equal(env.spaces[0].tabs[0].name, "Active Session");

  // Foreground temporarily switches to a child command while pane.program is still antigravity.
  env.terminals[0] = { address: "t1", state: "live", pid: 500, foreground: { name: "git", pid: 3003 } };
  view.refreshAgyTitles(cx);
  await flushSpawns();
  view.followTitles();
  assert.equal(env.spaces[0].tabs[0].name, "Active Session");

  // Restore foreground to agy, simulate transient sqlite busy error.
  env.terminals[0] = { address: "t1", state: "live", pid: 500, foreground: { name: "agy", pid: 1001 } };
  env.execHandler = async (_cmd, args) => {
    const script = args[1];
    if (script.includes("lsof")) {
      return { code: 0, stdout: "p1001\nn/Users/u/.gemini/antigravity-cli/presence/11111111-1111-1111-1111-111111111111.lock\n" };
    }
    return { code: 5, stdout: "" };
  };
  view.refreshAgyTitles(cx);
  await flushSpawns();
  assert.equal(env.spaces[0].tabs[0].name, "Active Session");
});

test("auto_tab_names: false skips agy polling and tab renaming", async () => {
  resetEnv();
  env.layoutOptions = { auto_tab_names: false };
  setupAgyTab({ pid: 1001, named: false });
  env.panes[0].title = "Manual Title Candidate";
  const { view, cx } = makeView();

  let execCalls = 0;
  env.execHandler = async () => {
    execCalls += 1;
    return { code: 0, stdout: "" };
  };

  view.refreshAgyTitles(cx);
  await flushSpawns();
  view.followTitles();
  assert.equal(execCalls, 0);
  assert.equal(env.renames.length, 0);
  assert.equal(env.spaces[0].tabs[0].name, "tb1");
});