import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, window, shared, setShared, updates, layout, layoutOptions } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const sidebarMode = () => {
  const mode = layoutOptions().sidebar_button;
  return mode === "hide" || mode === "rail_76" ? mode : "rail_44";
};
const railWidth = () => (sidebarMode() === "rail_76" ? 76 : 44);

// Fold to the configured rail (or hide), or restore the width it had.
function toggleSidebar() {
  const sidebar = find(layout(), "sidebar");
  const width = sidebar?.size?.px;
  if (sidebar?.hidden || narrow()) {
    setShared("sidebar.collapsed", false);
    if (narrow()) run("layout.resize", { id: "sidebar", px: shared("sidebar.width") ?? 280 });
    if (sidebar?.hidden) run("layout.show", { id: "sidebar" });
    return;
  }
  setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", true);
  if (sidebarMode() === "hide") run("layout.hide", { id: "sidebar" });
  else run("layout.resize", { id: "sidebar", px: railWidth() });
}

export default class WorkspaceChrome extends View {
  button(id, label, action) {
    const t = theme();
    return div().id(id).relative().size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(label);
  }
  render() {
    const t = theme();
    const collapsed = narrow();
    const mode = sidebarMode();
    const logo = image("mods/chrome-fold/collie.svg").w(26).h(26).flex_none().rounded(6);
    return h_flex().size_full().bg(t.chrome).pl(collapsed ? 0 : 14).pr(collapsed ? 0 : 10).gap(4).items_center().text_size(13.5)
      .when(collapsed, el => el.justify_center())
      .when(window()?.platform === "macos" && !window()?.fullscreen && !collapsed, el => el.pl(76))
      .when(collapsed, el => el.child(div().id("sidebar-unfold").flex_none().p(2).rounded(6)
        .hover(s => s.bg(t.hover)).tooltip("Show the sidebar")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(toggleSidebar)
        .child(logo)))
      .when(!collapsed, el => el.child(h_flex().flex_1().min_w(0).gap(8).items_center().child(logo).child(
        v_flex().flex_1().min_w(0)
          .child(div().min_w(0).truncate().text_size(13).line_height("15px").font_semibold().text_color(t.foreground).child("Collie"))
          .child(div().min_w(0).truncate().text_size(10).line_height("12px").text_color(t.dim).child("for Herdr"))
      )))
      .when(!collapsed, el => el.child(this.button("search", svg("mods/chrome-fold/search.svg").size(15), () => run("mod.open", { name: "picker" }))))
      .when(!collapsed, el => el.child(this.button("settings", svg("mods/chrome-fold/settings.svg").size(15), () => run("app.settings"))
        .tooltip("Settings")
        .when(Boolean(updates().app.ready), el => el.child(div().absolute().top(4).right(4).size(6).rounded_full().bg(t.accent)))))
      .when(!collapsed, el => el.child(this.button("sidebar-toggle", svg("mods/chrome-fold/sidebar.svg").size(15), toggleSidebar)
        .tooltip(mode === "hide" ? "Hide sidebar" : "Fold sidebar")));
  }
}
