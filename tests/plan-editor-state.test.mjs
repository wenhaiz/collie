import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const LIGHT_THEME = {
  background: "#ffffff",
  foreground: "#111827",
  chrome: "#f3f4f6",
  surface: "#ffffff",
  raised: "#e5e7eb",
  border: "#d1d5db",
  hover: "#e5e7eb",
  selected: "#dbeafe",
  accent: "#2563eb",
  solid: "#2563eb",
  solid_foreground: "#ffffff",
  muted: "#4b5563",
  dim: "#6b7280",
  done: "#16a34a",
  ansi1: "#dc2626",
  ansi2: "#16a34a",
  ansi3: "#ca8a04",
  ansi4: "#2563eb",
  ansi5: "#9333ea",
  ansi6: "#0891b2",
};

const DARK_THEME = {
  ...LIGHT_THEME,
  background: "#111827",
  foreground: "#f9fafb",
  chrome: "#1f2937",
  surface: "#111827",
  raised: "#374151",
  border: "#374151",
  hover: "#374151",
  selected: "#1e3a8a",
};

function makeElementProxy() {
  const el = new Proxy(() => el, {
    get(_target, prop) {
      if (prop === "when") {
        return (cond, fn) => {
          if (cond) fn(el);
          return el;
        };
      }
      if (prop === "then") return undefined;
      return () => el;
    },
  });
  return el;
}

const env = {
  inRender: false,
  currentTheme: LIGHT_THEME,
  sharedMap: new Map(),
  storageMap: new Map(),
  filesMap: new Map(),
  nextEditorId: 1,
  liveEditors: new Set(),
  releasedEditors: new Set(),
  createdEditorOpts: [],
  failNextEditorNew: false,
  failNextSetValue: false,
  notifyDuringRenderErrors: [],
  pendingSpawns: [],
  pendingTimers: [],
  nextCommandQueue: [],
  activePanel: true,
};

function resetEnv() {
  env.inRender = false;
  env.currentTheme = LIGHT_THEME;
  env.sharedMap.clear();
  env.storageMap.clear();
  env.filesMap.clear();
  env.nextEditorId = 1;
  env.liveEditors.clear();
  env.releasedEditors.clear();
  env.createdEditorOpts.length = 0;
  env.failNextEditorNew = false;
  env.failNextSetValue = false;
  env.notifyDuringRenderErrors.length = 0;
  env.pendingSpawns.length = 0;
  env.pendingTimers.length = 0;
  env.nextCommandQueue.length = 0;
  env.activePanel = true;
}

function createMockContext(opts = {}) {
  const cx = {
    focus_handle() {
      return { focus() {}, is_focused() { return false; }, release() { return true; } };
    },
    notify() {
      if (env.inRender) {
        const err = new Error("cx.notify() called during render");
        env.notifyDuringRenderErrors.push(err);
        throw err;
      }
    },
    spawn(body) {
      let resolveSleep;
      const spawnedCx = createMockContext({
        sleep() {
          return new Promise((resolve) => {
            resolveSleep = resolve;
            env.pendingSpawns.push(() => {
              resolve();
            });
          });
        },
      });
      const promise = Promise.resolve().then(() => body(spawnedCx));
      promise._flushSleep = async () => {
        if (resolveSleep) resolveSleep();
        await promise;
      };
      return promise;
    },
    sleep(ms = 0) {
      if (opts.sleep) return opts.sleep(ms);
      return Promise.resolve();
    },
    timer: {
      every(ms, fn) {
        const handle = { cancel() {} };
        env.pendingTimers.push({ ms, fn, handle });
        return handle;
      },
    },
    write_to_clipboard() {},
  };
  return cx;
}

async function flushSpawns() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    while (env.pendingSpawns.length > 0) {
      const batch = env.pendingSpawns.splice(0, env.pendingSpawns.length);
      for (const resume of batch) {
        resume();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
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

const gpuiKitSource = `
export class View {}
export const div = () => globalThis.__PLAN_MOCK__.makeElementProxy();
export const svg = () => globalThis.__PLAN_MOCK__.makeElementProxy();
`;

const gpuiBaseSource = `
export const v_flex = () => globalThis.__PLAN_MOCK__.makeElementProxy();
export const h_flex = () => globalThis.__PLAN_MOCK__.makeElementProxy();
export const TextView = { markdown: () => globalThis.__PLAN_MOCK__.makeElementProxy() };
export const InputState = {
  new: () => ({
    _val: "",
    on() { return true; },
    value() { return this._val; },
    set_value(v) { this._val = v; },
    release() { return true; },
  }),
};
export const Input = { new: () => globalThis.__PLAN_MOCK__.makeElementProxy() };
export const EditorState = {
  new: (opts) => globalThis.__PLAN_MOCK__.createEditorState(opts),
};
export const Editor = { new: () => globalThis.__PLAN_MOCK__.makeElementProxy() };
`;

const herdrSource = `
export const theme = () => globalThis.__PLAN_MOCK__.env.currentTheme;
export const settings = () => ({ font_family: "Menlo", font_size: 13 });
export const window = () => ({ visible: true, active: true });
export const layout = () => ({
  id: "root",
  children: [
    { id: "panel", hidden: !globalThis.__PLAN_MOCK__.env.activePanel, children: [{ id: "panel-body", active: "plan" }] },
  ],
});
export const props = () => ({});
export const checking = () => false;
export const home = () => "/tmp/home";
export const appHome = () => "/tmp/herdr";
export const run = () => {};
export const notify = () => {};
export const readTextFile = async (path) => {
  return globalThis.__PLAN_MOCK__.env.filesMap.has(path)
    ? globalThis.__PLAN_MOCK__.env.filesMap.get(path)
    : null;
};
export const watchFolder = () => {
  const p = new Promise(() => {});
  p.cancel = () => {};
  return p;
};
export const openOverlay = () => "ov-1";
export const closeOverlay = () => {};
export const pickFiles = async () => null;
export const nextCommand = () => new Promise(() => {});
export const spaces = () => [{ id: "sp-1", active: true, folder: "/tmp/proj", machine: null, tabs: [{ id: "tb-1", active: true }] }];
export const panes = () => [{ pane: "pn-1", tab: "tb-1", terminal: "t1", cwd: "/tmp/proj" }];
export const terminals = () => [{ address: "t1" }];
export const focused = () => ({ space: "sp-1", pane: "pn-1", terminal: "t1", cwd: "/tmp/proj" });
export const shared = (key) => globalThis.__PLAN_MOCK__.env.sharedMap.get(key);
export const setShared = (key, value) => globalThis.__PLAN_MOCK__.env.sharedMap.set(key, value);
export const exec = async (cmd, args) => {
  if (cmd === "git") return { code: 0, stdout: "/tmp/proj\\n", stderr: "" };
  if (cmd === "sh") {
    const out = ["ROOT\\t/tmp/proj"];
    for (const p of globalThis.__PLAN_MOCK__.env.filesMap.keys()) {
      out.push(\`FILE\\t1000\\t\${p}\`);
    }
    return { code: 0, stdout: out.join("\\n") + "\\n", stderr: "" };
  }
  return { code: 0, stdout: "", stderr: "" };
};
`;

globalThis.__PLAN_MOCK__ = {
  env,
  makeElementProxy,
  createEditorState(opts) {
    if (env.inRender) {
      throw new Error("EditorState.new() is illegal during render");
    }
    if (env.failNextEditorNew) {
      env.failNextEditorNew = false;
      throw new Error("Simulated EditorState.new failure");
    }
    const id = env.nextEditorId++;
    let released = false;
    let value = opts?.value ?? "";
    env.liveEditors.add(id);
    env.createdEditorOpts.push(opts);
    return {
      id,
      value() {
        if (released) throw new TypeError("this editor state has been released");
        return value;
      },
      set_value(next) {
        if (env.failNextSetValue) {
          env.failNextSetValue = false;
          released = true;
          env.liveEditors.delete(id);
          env.releasedEditors.add(id);
          throw new TypeError("this editor state has been released");
        }
        if (released) {
          throw new TypeError("this editor state has been released");
        }
        value = next;
      },
      release() {
        if (released) return false;
        released = true;
        env.liveEditors.delete(id);
        env.releasedEditors.add(id);
        return true;
      },
    };
  },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
      return { url: `mock:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:gpui-kit") return { format: "module", source: gpuiKitSource, shortCircuit: true };
    if (url === "mock:gpui-base") return { format: "module", source: gpuiBaseSource, shortCircuit: true };
    if (url === "mock:herdr") return { format: "module", source: herdrSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { default: PlanView } = await import("../mods/plan/main.js");

async function makeViewWithFile(mode = "raw") {
  resetEnv();
  env.storageMap.set("plan.viewModeBySpace", JSON.stringify({ "sp-1": mode }));
  env.filesMap.set("/tmp/proj/PLAN.md", "# Plan\n\n- [ ] Step 1\n");
  const view = new PlanView();
  const cx = createMockContext();
  view.init({}, cx);
  await flushSpawns();
  return { view, cx };
}

test("theme change during render() does not create or release EditorState synchronously and recovers cleanly", async () => {
  const { view, cx } = await makeViewWithFile("raw");

  assert.ok(view.editorState, "raw mode should create editorState");
  const firstId = view.editorState.id;
  assert.equal(view.editorDark, false);

  env.currentTheme = DARK_THEME;
  env.inRender = true;
  view.render(cx);
  env.inRender = false;

  assert.equal(env.notifyDuringRenderErrors.length, 0);
  assert.equal(view.editorState.id, firstId, "render() must not synchronously replace editorState");

  await flushSpawns();
  assert.notEqual(view.editorState.id, firstId, "deferred task should rebuild editorState after render()");
  assert.equal(view.editorDark, true);
  assert.equal(env.releasedEditors.has(firstId), true);
  assert.equal(env.liveEditors.size, 1);

  env.filesMap.set("/tmp/proj/PLAN.md", "# Plan\n\n- [x] Step 1\n");
  await view.loadFileContent(view.activeFile, cx, { resetMeta: false, silent: true });
  assert.equal(view.loadError, null);
  assert.equal(view.editorState.value(), "# Plan\n\n- [x] Step 1\n");

  view.close();
});

test("syncEditorValue clears state atomically on EditorState.new failure and preserves editorDark", async () => {
  const { view } = await makeViewWithFile("raw");
  const oldId = view.editorState.id;

  env.currentTheme = DARK_THEME;
  env.failNextEditorNew = true;
  assert.throws(() => view.syncEditorValue(), /Simulated EditorState\.new failure/);
  assert.equal(view.editorState, null);
  assert.equal(view.editorDark, false, "editorDark must stay unchanged when EditorState.new throws");
  assert.equal(env.releasedEditors.has(oldId), true);

  view.syncEditorValue();
  assert.ok(view.editorState);
  assert.equal(view.editorDark, true);
  assert.equal(view.editorState.value(), view.rawText);

  view.close();
});

test("syncEditorValue self-heals when underlying EditorState throws released on set_value", async () => {
  const { view } = await makeViewWithFile("raw");
  const oldId = view.editorState.id;

  env.failNextSetValue = true;
  view.rawText = "# Updated Plan\n";
  view.syncEditorValue();

  assert.ok(view.editorState);
  assert.notEqual(view.editorState.id, oldId);
  assert.equal(view.editorState.value(), "# Updated Plan\n");

  view.close();
});

test("loadFileContent isolates editor sync errors from loadError", async () => {
  const { view, cx } = await makeViewWithFile("doc");
  view.syncEditorValue = () => {
    throw new TypeError("this editor state has been released");
  };

  env.filesMap.set("/tmp/proj/PLAN.md", "# Plan\n\n- [x] Done\n");
  await view.loadFileContent(view.activeFile, cx, { resetMeta: true, silent: false });

  assert.equal(view.loadError, null);
  assert.equal(view.rawText, "# Plan\n\n- [x] Done\n");
  assert.equal(view.parsed.doneTasks, 1);

  view.close();
});

test("EditorState is created lazily only in raw mode and released on close or mode switch", async () => {
  const { view, cx } = await makeViewWithFile("steps");

  assert.equal(view.editorState, null, "steps mode should not allocate EditorState");
  assert.equal(env.liveEditors.size, 0);

  view.setMode("doc", cx);
  assert.equal(view.editorState, null, "doc mode should not allocate EditorState");

  view.setMode("raw", cx);
  assert.ok(view.editorState, "switching to raw mode should allocate EditorState");
  assert.equal(env.liveEditors.size, 1);

  view.setMode("doc", cx);
  assert.equal(view.editorState, null, "leaving raw mode should release EditorState");
  assert.equal(env.liveEditors.size, 0);

  env.currentTheme = DARK_THEME;
  view.setMode("raw", cx);
  assert.ok(view.editorState);
  const idBeforeClose = view.editorState.id;

  env.currentTheme = LIGHT_THEME;
  env.inRender = true;
  view.render(cx);
  env.inRender = false;
  view.close();

  await flushSpawns();
  assert.equal(view.editorState, null);
  assert.equal(env.liveEditors.size, 0);
  assert.equal(env.releasedEditors.has(idBeforeClose), true);
});
