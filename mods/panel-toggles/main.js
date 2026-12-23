// Files, Git and Plan toggles for the right-hand panel, drawn at the window's
// bottom right. The panel is remembered per space, as the shipped tab bar did:
// switching spaces shows that space's choice, and opening or closing records it.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, layout, run, spaces, panes, focused, settings, checking } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const PANELS = [
  { id: "files", label: "Files", icon: "mods/files/file.svg" },
  { id: "git-panel", label: "Git", icon: "mods/workspace-chrome/branch.svg" },
  { id: "plan", label: "Plan", icon: "mods/plan/plan.svg" },
];

export default class PanelToggles extends View {
  init() {
    const raw = JSON.parse(localStorage.getItem("panels") ?? "{}");
    let migrated = false;
    for (const [k, v] of Object.entries(raw)) {
      if (v === "changes") {
        raw[k] = "git-panel";
        migrated = true;
      }
    }
    this.panels = raw;
    if (migrated) localStorage.setItem("panels", JSON.stringify(this.panels));
    this.space = undefined;
    this.pending = null;
  }

  toggle(id) {
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
    if (!panel || !body?.children?.some((c) => c.id === id)) return;
    if (!panel.hidden && body.active === id) {
      run("layout.hide", { id: "panel" });
    } else {
      run("layout.select", { stack: "panel-body", child: id });
      run("layout.show", { id: "panel" });
    }
  }

  // Until a restore lands (or something else won), the old state isn't a choice.
  sync(space, panel, body) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id;
      this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null;
        const want = PANELS.some((p) => p.id === stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) {
            run("layout.select", { stack: "panel-body", child: want });
            run("layout.show", { id: "panel" });
          } else {
            run("layout.hide", { id: "panel" });
          }
          return;
        }
      }
    }
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  fitBlock(size) {
    if (checking()) return;
    const zoom = Number(settings()?.zoom) || 1;
    const target = Math.max(120, Math.min(280, Math.ceil(size.width / zoom) + 12));
    const node = find(layout(), "panel-toggles");
    if (node && Math.abs((node.size?.px ?? 0) - target) >= 1) {
      run("layout.resize", { id: "panel-toggles", px: target });
    }
  }

  render() {
    const t = theme();
    const space = spaces().find((s) => s.active);
    const branch = panes().find((p) => p.pane === focused()?.pane)?.branch ?? space?.branch;
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
    this.sync(space, panel, body);
    const on = (id) => panel && !panel.hidden && body?.active === id;
    return h_flex().size_full().items_center().justify_end().pl(4).pr(8)
      .bg(t.chrome).border_t(1).border_color(t.border)
      .child(
        h_flex().id("panel-toggles-group").flex_none().max_w(268).min_w(0).items_center().gap(3)
          .on_size_change((size) => this.fitBlock(size))
          .children(PANELS.map((p) => {
            const isGit = p.id === "git-panel";
            const label = isGit ? (branch || p.label) : p.label;
            return h_flex().id(`panel-${p.id}`)
              .h(22).px(7).gap(5).items_center().rounded(5).text_size(11.5)
              .when(isGit, (el) => el.flex_shrink_1().min_w(0))
              .when(!isGit, (el) => el.flex_none())
              .bg(on(p.id) ? t.selected : t.chrome)
              .text_color(on(p.id) ? t.foreground : t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .when(isGit && Boolean(branch), (el) => el.tooltip(`Git (${branch})`))
              .on_click(() => this.toggle(p.id))
              .child(svg(p.icon).size(13).flex_none())
              .child(div().when(isGit, (el) => el.flex_shrink_1().min_w(0).max_w(120).truncate()).child(label));
          })),
      );
  }
}
