import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const layoutPath = path.resolve(import.meta.dirname, "../layouts/collie.json");
const layout = JSON.parse(fs.readFileSync(layoutPath, "utf8"));

function collectIds(node, out = new Set()) {
  if (node?.id) out.add(node.id);
  for (const child of node?.children ?? []) collectIds(child, out);
  return out;
}

test("collie.json declares valid Herdr layout options and set targets", () => {
  const options = layout.options;
  assert.ok(options && typeof options === "object" && !Array.isArray(options));

  const expectedKeys = [
    "pane_gaps",
    "sidebar_button",
    "space_tabs",
    "idle_cleanup",
    "system_notifications",
    "auto_tab_names",
    "helpers",
  ];
  assert.deepEqual(Object.keys(options), expectedKeys);

  const nodeIds = collectIds(layout);
  for (const [key, opt] of Object.entries(options)) {
    assert.match(key, /^[a-z_][a-z0-9_]*$/);
    assert.notEqual(key, "__proto__");
    assert.equal(typeof opt.label, "string");
    assert.ok(opt.label.length > 0);

    if (opt.kind === "switch") {
      assert.equal(typeof opt.default, "boolean");
      if (opt.set) {
        for (const k of Object.keys(opt.set)) {
          assert.ok(k === "on" || k === "off", `invalid switch set key: ${k}`);
        }
      }
    } else if (opt.kind === "choice") {
      assert.ok(Array.isArray(opt.choices));
      assert.ok(opt.choices.length >= 2 && opt.choices.length <= 6, `${key} choices count out of 2..6`);
      const values = opt.choices.map((c) => c.value);
      assert.equal(new Set(values).size, values.length, `${key} choices must be distinct`);
      for (const c of opt.choices) {
        assert.equal(typeof c.value, "string");
        assert.ok(c.value.length > 0);
        assert.equal(typeof c.label, "string");
        assert.ok(c.label.length > 0);
      }
      assert.ok(values.includes(opt.default), `${key} default must match a choice`);
      if (opt.set) {
        for (const [val, patch] of Object.entries(opt.set)) {
          assert.ok(values.includes(val), `${key}.set references undeclared value ${val}`);
          for (const targetId of Object.keys(patch)) {
            assert.ok(nodeIds.has(targetId), `${key}.set.${val} references unknown node ${targetId}`);
          }
        }
      }
    } else {
      assert.fail(`unsupported option kind: ${opt.kind}`);
    }
  }
});
