import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, theme, run, focused, home, layout, shared, setShared } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function showSidebar() {
  const sidebar = find(layout(), "sidebar");
  setShared("sidebar.collapsed", false);
  if ((sidebar?.size?.px ?? Infinity) < 160) {
    run("layout.resize", { id: "sidebar", px: shared("sidebar.width") ?? 280 });
  }
  run("layout.show", { id: "sidebar" });
}

// The focused terminal's folder, abbreviated at home as the pane header does.
function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class WorkspaceStatus extends View {
  render() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const here = folder(focused()?.cwd) || folder(space?.folder);
    const sidebarHidden = Boolean(find(layout(), "sidebar")?.hidden);
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .when(sidebarHidden, el => el.child(
        div().id("sidebar-reveal").h(22).px(5).flex().items_center().justify_center().rounded(5)
          .text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Show sidebar")
          .on_click(showSidebar)
          .child(svg("mods/chrome-fold/sidebar.svg").size(13)),
      ))
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(here), el => el.child(h_flex().gap(6).items_center()
        .child(svg("mods/workspace-chrome/folder.svg").size(13))
        .child(div().max_w(420).truncate().child(here))));
  }
}
