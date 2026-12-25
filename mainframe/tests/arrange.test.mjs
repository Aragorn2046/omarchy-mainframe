import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const Arrange = require("../lib/arrange.js");
const Agents = require("../lib/agents.js");
const none = { order: [], hidden: [], expanded: [] };
const items = ["a", "b", "c", "d"];

test("arrange keeps the input order without a usable saved value", () => {
  for (const saved of [undefined, null, 5, "a", [], {}, none, { order: "b", hidden: 1 }, { order: [null, 7, ""] }, { order: ["gone"] }]) {
    assert.deepEqual(Arrange.apply(items, saved), items);
    assert.deepEqual(Arrange.visible(items, saved), items);
  }
  assert.deepEqual(Arrange.apply([], { order: ["a"], hidden: [] }), []);
});

test("arrange cleans stored data", () => {
  assert.deepEqual(Arrange.clean({ order: ["a", "a", "", 3, "x".repeat(129), "n\n", "b"], hidden: ["b", {}, "b"], expanded: ["a", 2, "a", ""], other: 1 }), { order: ["a", "b"], hidden: ["b"], expanded: ["a"] });
  assert.deepEqual(Arrange.clean({ order: ["a"], hidden: ["b"] }), { order: ["a"], hidden: ["b"], expanded: [] });
  assert.equal(Arrange.clean({ order: Array.from({ length: 300 }, (_, i) => "i" + i) }).order.length, 200);
  assert.deepEqual(Arrange.clean(null), none);
});

test("arrange follows the saved order and uses idOf", () => {
  assert.deepEqual(Arrange.apply(items, { order: ["d", "b", "a", "c"] }), ["d", "b", "a", "c"]);
  const objects = [{ key: "x" }, { key: "y" }];
  assert.deepEqual(Arrange.apply(objects, { order: ["y", "x"] }, item => item.key), [objects[1], objects[0]]);
  assert.deepEqual(Arrange.visible(objects, { order: [], hidden: ["x"] }, item => item.key), [objects[1]]);
  assert.deepEqual(Arrange.apply(["__proto__", "constructor"], { order: ["constructor", "__proto__"] }), ["constructor", "__proto__"]);
});

test("new items stay beside their usual neighbours and are visible", () => {
  const saved = { order: ["d", "b"], hidden: [] };
  assert.deepEqual(Arrange.visible(["n0", "n1", "b", "n2", "d", "n3"], saved), ["d", "n3", "n0", "n1", "b", "n2"]);
});

test("an item that is away returns to its place", () => {
  const saved = { order: ["d", "c", "b", "a"], hidden: ["c"] };
  assert.deepEqual(Arrange.apply(["a", "b", "d"], saved), ["d", "b", "a"]);
  const moved = Arrange.move(saved, ["a", "b", "d"], "a", -1);
  assert.deepEqual(moved, { order: ["d", "c", "a", "b"], hidden: ["c"], expanded: [] });
  assert.deepEqual(Arrange.apply(items, moved), ["d", "c", "a", "b"]);
  assert.deepEqual(Arrange.setHidden(moved, ["a"], "a", true).hidden, ["c", "a"]);
});

test("move clamps, ignores unknown items and equals repeated steps", () => {
  assert.deepEqual(Arrange.move(none, items, "a", -1), none);
  assert.deepEqual(Arrange.move(none, items, "zz", 1), none);
  assert.deepEqual(Arrange.move(none, items, "a", 99).order, ["b", "c", "d", "a"]);
  const twice = Arrange.move(Arrange.move(none, items, "a", 1), items, "a", 1);
  assert.deepEqual(twice, Arrange.move(none, items, "a", 2));
  assert.deepEqual(Arrange.move(twice, items, "a", -2).order, items);
});

test("hide and show leave the order and the input alone", () => {
  const saved = Object.freeze({ order: Object.freeze(["b", "a"]), hidden: Object.freeze([]), expanded: Object.freeze(["c"]) });
  const hidden = Arrange.setHidden(saved, items, "a", true);
  assert.deepEqual(hidden, { order: ["b", "a"], hidden: ["a"], expanded: ["c"] });
  assert.deepEqual(Arrange.visible(items, hidden), ["b", "c", "d"]);
  assert.deepEqual(Arrange.setHidden(hidden, items, "a", false), saved);
});

test("open lists are kept apart from the order and the hidden cards", () => {
  const group = { id: "a", ids: ["a", "z"] }, page = [group, { id: "b" }];
  const open = Arrange.setExpanded({ order: ["b"], hidden: ["b"] }, page, "a", true);
  assert.deepEqual(open, { order: ["b"], hidden: ["b"], expanded: ["a", "z"] });
  assert.ok(Arrange.isExpanded({ id: "z" }, open));
  assert.ok(!Arrange.isExpanded({ id: "b" }, open));
  assert.ok(!Arrange.isExpanded(group, { order: ["a"], hidden: ["a"] }));
  assert.deepEqual(Arrange.move(open, page, "a", 1).expanded, ["a", "z"]);
  assert.deepEqual(Arrange.reset(open), { order: [], hidden: [], expanded: ["a", "z"] });
  assert.deepEqual(Arrange.setExpanded(open, page, "z", false).expanded, []);
});

test("present items win when the saved list is full", () => {
  const away = Array.from({ length: 200 }, (_, i) => "away" + i);
  const moved = Arrange.move({ order: away, hidden: away }, items, "a", 1);
  assert.equal(moved.order.length, 200);
  assert.deepEqual(Arrange.apply(items, moved), ["b", "a", "c", "d"]);
  assert.ok(Arrange.setHidden(moved, items, "a", true).hidden.includes("a"));
});

test("a grouped item moves and hides with all its reports", () => {
  const group = { id: "a", ids: ["a", "z"] }, b = { id: "b" }, flipped = { id: "z", ids: ["z", "a"] };
  const hidden = Arrange.setHidden(none, [group, b], "a", true);
  assert.deepEqual(hidden.hidden, ["a", "z"]);
  assert.deepEqual(Arrange.visible([flipped, b], hidden), [b]);
  assert.deepEqual(Arrange.visible([{ id: "a" }, { id: "z" }, b], hidden), [b]);
  const moved = Arrange.move(none, [group, b], "a", 1);
  assert.deepEqual(Arrange.apply([flipped, b], moved), [b, flipped]);
  // A visible report never disappears into a card that was hidden without it.
  assert.deepEqual(Arrange.visible([group], { order: [], hidden: ["a"] }), [group]);
});

test("the arrangement of folded agent cards survives a change of the shown report", () => {
  const now = Date.now();
  const record = (id, age) => Agents.parse(JSON.stringify({ id, name: "Grok " + id, provider: "grok", updatedAt: new Date(now).toISOString(),
    limitsFetchedAt: now - age, hasLocalStats: false, limits: [{ label: "Weekly", percent: 30, resetsAt: new Date(now + 86400000).toISOString() }] }), id, now);
  const page = ages => Agents.arrangeItems(Agents.sections(Agents.fold([record("one", ages[0]), record("two", ages[1])]), [], {}));
  const first = page([1000, 2000]), second = page([2000, 1000]);
  assert.deepEqual(first[1].ids, ["account:one", "account:two"]);
  assert.deepEqual(second[1].ids, ["account:two", "account:one"]);
  assert.equal(second[1].card.alsoReportedAs.length, 1);
  assert.deepEqual(Arrange.visible(second, Arrange.setHidden(none, first, "account:one", true)).map(i => i.id), ["live"]);
});

test("card runs equal the default sections and split where the provider changes", () => {
  const cards = [{ name: "A", provider: "claude" }, { name: "B", provider: "claude", billing: "api" }, { name: "C", provider: "codex" }];
  const sections = Agents.sections(cards, [], {}), page = Agents.arrangeItems(sections);
  assert.deepEqual(Agents.sectionRuns(page, false), { sections, liveIndex: 0 });
  const order = ["account:A", "account:C", "live", "account:B"];
  const runs = Agents.sectionRuns(Arrange.apply(page, { order }), true);
  assert.deepEqual(runs.sections.map(s => s.heading), ["Anthropic", "OpenAI", "Anthropic"]);
  assert.equal(runs.liveIndex, 2);
});

test("an unreadable report keeps its card ID", () => {
  const good = Agents.parse(JSON.stringify({ id: "acct-a", name: "Alpha", provider: "claude", todayPrompts: 1 }), "acct-a.json", Date.now(), "acct-a");
  const bad = Agents.parse("{", "acct-a.json", Date.now(), "acct-a");
  const id = card => Agents.arrangeItems(Agents.sections([card], [], {}))[1].id;
  assert.equal(id(bad), id(good));
});
