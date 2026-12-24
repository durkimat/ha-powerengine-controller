const test = require("node:test");
const assert = require("node:assert");
const { groupOpen } = require("../ha-powerengine-card.js");

test("a one-part settings page is open even if the group was folded away before", () => {
  assert.strictEqual(groupOpen({ show: "tools" }, false, true, false), true);
});

test("the whole Config page remembers what was folded, and opens for a problem", () => {
  assert.strictEqual(groupOpen({}, false, true, false), false);
  assert.strictEqual(groupOpen({}, false, false, false), true);
  assert.strictEqual(groupOpen({}, true, false, false), false);
  assert.strictEqual(groupOpen({}, false, true, true), true);
});
