// The shipped toast, plus a macOS notification for agent alerts while Herdr
// is not the active app. Clicking the system notification opens that agent.
// The in-app toast looks and behaves exactly like the shipped one.

import { checking, exec, layoutOptions, props, window } from "herdr";
import Toast from "./toast.js";

const APP_ID = "dev.herdr.app";

export default class SysToast extends Toast {
  init(initProps, cx) {
    super.init?.(initProps, cx);
    if (checking()) return;
    if (layoutOptions().system_notifications === false) return;
    const w = window();
    if (w?.platform !== "macos" || w.active) return;
    const p = props() ?? {};
    const terminal = p.action?.name === "agent.focus" ? p.action.args?.terminal : null;
    if (!terminal) return;
    cx.spawn(async () => {
      try {
        await notifySystem(p, terminal);
      } catch (error) {
        console.log(`sys-toast: system notification failed: ${error}`);
      }
    });
  }
}

async function notifySystem(p, terminal) {
  const title = String(p.title ?? "");
  const message = String(p.body || title || "Agent update");
  const herdrApp = (await exec("which", ["herdr-app"]).catch(() => ({ stdout: "" }))).stdout.trim();
  const args = ["-title", "Herdr"];
  if (title) args.push("-subtitle", tnValue(title));
  args.push(
    "-message", tnValue(message),
    "-group", `herdr-agent-${terminal}`,
    "-activate", APP_ID,
  );
  if (herdrApp) args.push("-execute", `${shellQuote(herdrApp)} do agent.focus --terminal ${shellQuote(terminal)}`);
  try {
    const res = await exec("terminal-notifier", args);
    if (res.code !== 0) {
      console.log(`sys-toast: terminal-notifier exited ${res.code}: ${res.stderr.trim()}`);
    }
  } catch {
    // Without terminal-notifier: shown as Script Editor, and a click can't open the agent.
    const script = title
      ? `display notification ${appleQuote(message)} with title "Herdr" subtitle ${appleQuote(title)}`
      : `display notification ${appleQuote(message)} with title "Herdr"`;
    const res = await exec("osascript", ["-e", script]);
    if (res.code !== 0) {
      console.log(`sys-toast: osascript exited ${res.code}: ${res.stderr.trim()}`);
    }
  }
}

// terminal-notifier reads option values through NSUserDefaults (plist parser),
// so a leading plist/flag character or backslash must be escaped with `\`.
const tnValue = (s) => (/^[\[({"<\\-]/.test(s) ? `\\${s}` : s);
const shellQuote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
const appleQuote = (s) => `"${String(s).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replace(/\r\n|\r|\n/g, "\\n")}"`;
