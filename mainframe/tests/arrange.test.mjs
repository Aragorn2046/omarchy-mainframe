import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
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
  assert.deepEqual(Arrange.visible([group], { order: [], hidden: ["a"] }), [group]);
});

test("the arrangement of folded agent cards survives a change of the shown report", () => {
  const now = Date.now();
  const record = (id, age) => Agents.parse(JSON.stringify({ id, name: "Grok " + id, provider: "grok", updatedAt: new Date(now).toISOString(),
    limitsFetchedAt: now - age, hasLocalStats: false, limits: [{ label: "Weekly", percent: 30, resetsAt: new Date(now + 86400000).toISOString() }] }), id, now);
  const page = ages => Agents.arrangeItems(Agents.sections(Agents.fold([record("one", ages[0]), record("two", ages[1])]), [], {}));
  const first = page([1000, 2000]), second = page([2000, 1000]);
  assert.equal(new Set(first[1].ids).size, 2);
  assert.deepEqual(second[1].ids, first[1].ids.slice().reverse());
  assert.equal(second[1].card.alsoReportedAs.length, 1);
  assert.deepEqual(Arrange.visible(second, Arrange.setHidden(none, first, first[1].id, true)).map(i => i.id), ["live"]);
});

test("default layers put subscriptions first and separate API credits with the API cards", () => {
  const cards = [
    { name: "Claude API", provider: "claude", billing: "api" },
    { name: "Claude plan", provider: "claude" },
    { name: "Codex", provider: "codex", paidAllowance: {} },
    { name: "Gemini", provider: "gemini" },
    { name: "Gemini API", provider: "gemini", billing: "api" },
    { name: "Grok", provider: "grok" },
    { name: "Voice", provider: "other" },
  ];
  const credits = [{ pool: "claude-1" }, { pool: "openai-1" }];
  const page = Agents.arrangeItems(Agents.sections(cards, credits, {}));
  assert.deepEqual(page.map(item => item.name), ["Running now", "Claude plan", "Codex", "Gemini",
    "Grok", "Voice", "API credits", "Claude API", "API credits", "Gemini API"]);
  assert.deepEqual(page.slice(1, 4).map(item => item.rank), [0, 1, 0]);
  assert.strictEqual(page.find(item => item.id === "credits:anthropic").credits[0], credits[0]);
  assert.strictEqual(page.find(item => item.id === "credits:openai").credits[0], credits[1]);
  assert.deepEqual(Agents.layers(page), { cards: page.slice(1), upperCount: 3, liveAt: 0 });
});

test("legacy orders sort within layers and place the bar before filtering hidden cards", () => {
  const cards = [
    { name: "A", provider: "claude" }, { name: "B", provider: "codex" },
    { name: "C", provider: "gemini" }, { name: "D", provider: "grok" }, { name: "E", provider: "other" },
  ];
  const page = Agents.arrangeItems(Agents.sections(cards, [], {}));
  const id = name => page.find(item => item.name === name).id;
  const order = [id("C"), id("E"), "live", id("B"), id("D"), id("A")];
  const layout = (order, hidden = []) => Agents.layers(Arrange.visible(page, { order, hidden }));
  const names = items => items.map(item => item.name);
  const middle = layout(order);
  assert.deepEqual(names(middle.cards.slice(0, middle.upperCount)), ["C", "B", "A"]);
  assert.deepEqual(names(middle.cards.slice(middle.upperCount)), ["E", "D"]);
  assert.deepEqual(names(Arrange.apply(page, { order })), ["C", "B", "A", "Running now", "E", "D"]);
  assert.equal(middle.liveAt, 1);
  assert.equal(layout(["live", ...order.filter(id => id !== "live")]).liveAt, 0);
  assert.equal(layout([...order.filter(id => id !== "live"), "live"]).liveAt, 2);
  assert.equal(layout(order, ["live"]).liveAt, -1);
  const hidden = layout(order, [id("A"), id("E")]);
  assert.equal(hidden.upperCount, 2);
  assert.deepEqual(names(hidden.cards), ["C", "B", "D"]);
  assert.equal(hidden.liveAt, 1);
  assert.equal(layout(order, [id("C"), id("E")]).liveAt, 1);
  assert.equal(layout(order, [id("A"), id("B"), id("D")]).liveAt, 1);
  assert.equal(layout(order, [id("D"), id("E")]).liveAt, 2);
  assert.equal(layout(order, [id("A"), id("B"), id("C")]).liveAt, 0);
  assert.deepEqual(layout(order, cards.map(card => id(card.name))), { cards: [], upperCount: 0, liveAt: 0 });
});

test("Codex credits stay in the subscription layer and other balances stay below it", () => {
  const records = [
    { name: "Claude", provider: "claude", limits: [{ percent: 20 }] },
    { name: "Codex", provider: "codex", ready: false, paidAllowance: { state: "active", balance: "15", fetched_at: now } },
    { name: "Higgsfield", provider: "higgsfield", ready: true, balance: { remaining: 10, currency: "credits" } },
  ];
  const cards = records.map(record => Agents.parse(JSON.stringify(record), record.name, now));
  const page = Agents.arrangeItems(Agents.sections(Agents.visible(cards, false)));
  assert.deepEqual(page.map(item => item.name), ["Running now", "Claude", "Codex", "Higgsfield"]);
  assert.equal(Agents.layers(page).upperCount, 2);

  const saved = Arrange.move(none, page, page[3].id, -2);
  assert.deepEqual(saved, none);
  const layout = Agents.layers(Arrange.visible(page, saved));
  assert.equal(layout.upperCount, 2);
  assert.deepEqual(layout.cards.map(item => item.name), ["Claude", "Codex", "Higgsfield"]);
});

test("grouped moves skip hidden cards and move the bar across whole visible layers", () => {
  const page = [{id:"live", groupBreak:true},
    {id:"a", group:0}, {id:"b", group:0}, {id:"c", group:0}, {id:"d", group:1}, {id:"e", group:1}];
  const visible = saved => Arrange.visible(page, saved).map(item => item.id);
  const move = (saved, id, step) => Arrange.move(saved, page, id, step);
  const saved = {order:["d", "a", "away", "live", "b", "c", "e"], hidden:["b", "d"], expanded:["a"]};
  assert.deepEqual(visible(saved), ["a", "c", "live", "e"]);
  const reordered = move(saved, "a", 1);
  assert.deepEqual(visible(reordered), ["c", "a", "live", "e"]);
  assert.ok(reordered.order.includes("away"));
  assert.deepEqual(reordered.expanded, ["a"]);
  assert.deepEqual(reordered.hidden, ["b", "d"]);
  assert.deepEqual(move(reordered, "a", 1), reordered);
  assert.deepEqual(move(reordered, "b", -1), reordered);
  assert.deepEqual(visible(move(reordered, "live", -1)), ["live", "c", "a", "e"]);
  const bottom = move(reordered, "live", 1);
  assert.deepEqual(visible(bottom), ["c", "a", "e", "live"]);
  assert.deepEqual(visible(move(bottom, "live", -2)), ["live", "c", "a", "e"]);
  const upperOnly = {...saved, hidden:["b", "d", "e"]};
  assert.deepEqual(move(upperOnly, "live", 1), upperOnly);
  assert.deepEqual(visible(move(upperOnly, "live", -1)), ["live", "a", "c"]);
});

test("moving an upper card keeps the bar between layers while the lower layer is hidden", () => {
  const page = [{id:"live", groupBreak:true}, {id:"a", group:0}, {id:"b", group:0}, {id:"d", group:1}];
  const saved = {order:["a", "b", "live", "d"], hidden:["d"]};
  const next = Arrange.move(saved, page, "a", 1);
  assert.deepEqual(next.order, ["b", "a", "live", "d"]);
  const shown = Arrange.setHidden(next, page, "d", false);
  assert.deepEqual(Arrange.visible(page, shown).map(item => item.id), ["b", "a", "live", "d"]);
});

test("moving a lower card keeps the bar between layers while the upper layer is hidden", () => {
  const page = [{id:"live", groupBreak:true}, {id:"a", group:0}, {id:"c", group:1}, {id:"d", group:1}];
  const saved = {order:["a", "live", "c", "d"], hidden:["a"]};
  const next = Arrange.move(saved, page, "d", -1);
  assert.deepEqual(next.order, ["a", "live", "d", "c"]);
  const shown = Arrange.setHidden(next, page, "a", false);
  assert.deepEqual(Arrange.visible(page, shown).map(item => item.id), ["a", "live", "d", "c"]);
});

const now = Date.now();
const cardItems = cards => Agents.arrangeItems(Agents.sections(cards, [], {})).slice(1);
const report = (record, account) => Agents.parse(JSON.stringify({ provider: "claude", todayPrompts: 1, ...record }), record.id + ".json", now, account);

test("a card ID depends only on the card itself", () => {
  const long = "x".repeat(110);
  const pairs = [
    [report({ id: "same", name: "First" }), report({ id: "same", name: "Second" })],
    [report({ id: "same", name: "First" }, "same"), report({ id: "same", name: "First" })],
    [report({ id: "same", name: "First" }), report({ id: "same", name: "First", provider: "codex" })],
    [report({ id: "same", name: "First", dir: "/one" }), report({ id: "same", name: "First", dir: "/two" })],
    [report({ id: long + "1", name: "First" }), report({ id: long + "2", name: "First" })],
    [{ id: long + "1", name: "First", provider: "claude" }, { id: long + "2", name: "First", provider: "claude" }],
  ];
  for (const [a, b] of pairs) {
    const id = (cards, card) => cardItems(cards).find(item => item.card === card).id;
    assert.notEqual(id([a, b], a), id([a, b], b));
    for (const card of [a, b]) {
      assert.equal(id([a, b], card), id([card], card));
      assert.equal(id([b, a], card), id([card], card));
      assert.ok(id([card], card).length <= 128);
      assert.deepEqual(Arrange.clean({ order: [id([card], card)] }).order, [id([card], card)]);
    }
    const hidden = Arrange.setHidden(none, cardItems([a, b]), id([a, b], a), true);
    assert.equal(Arrange.visible(cardItems([b]), hidden).length, 1);
  }
});

test("a new name for an account or a changed display name keeps the card ID", () => {
  const id = card => cardItems([card])[0].id;
  assert.equal(id(report({ id: "a", name: "Old" }, "a")), id(report({ id: "a", name: "New" }, "a")));
  const twins = [report({ id: "a", name: "Same" }), report({ id: "b", name: "Same" })];
  const folded = Agents.fold(twins);
  assert.equal(folded[0].name, "Same (a)");
  assert.deepEqual(folded.map(id), twins.map(id));
});

test("cards that cannot be told apart are one row and move and hide together", () => {
  const twin = () => report({ id: "same", name: "Twin" });
  const items = cardItems([twin(), twin(), report({ id: "z", name: "Z" })]);
  assert.equal(items.length, 3);
  const rows = Arrange.group(items);
  assert.deepEqual(rows.map(row => row.name), ["Twin (2 cards)", "Z"]);
  assert.deepEqual(Arrange.visible(items, Arrange.setHidden(none, rows, rows[0].id, true)).map(item => item.name), ["Z"]);
  assert.deepEqual(Arrange.apply(items, Arrange.move(none, rows, rows[0].id, 1)).map(item => item.name), ["Z", "Twin", "Twin"]);
});

test("a report without ID and name takes its card ID from its file name", () => {
  const files = ["claude-one.json", "claude-two.json"].map(file => Agents.parse(JSON.stringify({ provider: "claude", todayPrompts: 1 }), file, now));
  const alone = files.map(card => cardItems([card])[0].id);
  assert.notEqual(alone[0], alone[1]);
  assert.deepEqual(files.map(card => cardItems(files).find(item => item.card === card).id), alone);
  const named = file => cardItems([Agents.parse(JSON.stringify({ provider: "claude", name: "First", todayPrompts: 1 }), file, now)])[0].id;
  assert.equal(named("a.json"), named("b.json"));
});

test("the desktop host has a new arrangement at once, also while a write runs", () => {
  const source = readFileSync(new URL("../shell.qml", import.meta.url), "utf8");
  const save = source.match(/function saveConfig\(kind, value\) \{[\s\S]*?\n  \}/)[0];
  const state = { settingsLoaded: true, settingsData: { settings: {} }, settingsRevision: 0, Navigation: require("../lib/navigation.js"),
    configWriter: { running: false }, configReader: { running: false }, settingsOverlay: {}, agentsVisible: false,
    Qt: { callLater: callback => later.push(callback) }, Quickshell: { shellDir: "" } }, later = [];
  state.shell = state;
  runInNewContext(save, state);
  const handlers = ["onChanged", "onSaveArrangement"].map(name => source.match(new RegExp(name + ": (function\\(saved\\) \\{.*\\})\\n"))[1]);
  assert.match(source, /arrangement: shell\.settingsData\.settings\.agentArrangement/);
  let saved = none;
  const values = [];
  for (const handler of handlers) {
    saved = Arrange.move(saved, items, "a", 1);
    runInNewContext("(" + handler + ")", state)(saved);
    assert.equal(state.settingsData.settings.agentArrangement, saved);
    assert.equal(state.configWriter.running, true);
    values.push(saved);
  }
  const written = () => JSON.parse(state.configInput).data.agentArrangement;
  assert.notDeepEqual(values[0], values[1]);
  assert.deepEqual(written(), values[0]);
  const exited = source.match(/id: configWriter\n[\s\S]*?onExited: (function\(code, status\) \{[\s\S]*?\n    \})/)[1];
  const finish = () => {
    state.configWriter.running = false;
    runInNewContext("(" + exited + ")", state)(0, 0);
    later.splice(0).forEach(callback => callback());
  };
  finish();
  assert.equal(state.configWriter.running, true);
  assert.deepEqual(written(), values[1]);
  finish();
  assert.equal(state.configWriter.running, false);
  assert.equal(state.configReader.running, true);
});

test("an unreadable report leaves the saved state of its card alone", () => {
  const good = report({ id: "acct-a", name: "Alpha" }, "acct-a"), bad = Agents.parse("{", "acct-a.json", now);
  const hidden = Arrange.setHidden(none, cardItems([good]), cardItems([good])[0].id, true);
  assert.equal(Arrange.visible(cardItems([bad]), hidden).length, 1);
  assert.equal(Arrange.visible(cardItems([good]), hidden).length, 0);
});

test("move leaves the relative order of all other saved IDs", () => {
  const saved = { order: ["live", "A", "C", "B", "D"] };
  const page = [{ id: "live" }, { id: "A", ids: ["A", "B"] }, { id: "C" }, { id: "D" }];
  assert.deepEqual(Arrange.move(saved, page, "D", -1).order, ["live", "A", "D", "C", "B"]);
  assert.deepEqual(Arrange.move(saved, page, "C", -1).order, ["live", "C", "A", "B", "D"]);
  assert.deepEqual(Arrange.move(saved, page, "live", 1).order, ["A", "live", "C", "B", "D"]);
  assert.deepEqual(Arrange.move(saved, page, "A", 1).order, ["live", "C", "A", "B", "D"]);
});

test("move gives the shown result for every item, distance and saved order", () => {
  const page = [{ id: "n" }, { id: "a", ids: ["a", "b"] }, { id: "c" }, { id: "m" }, { id: "d", ids: ["d", "e"] }];
  for (const order of [[], ["x"], ["e", "x", "b", "c", "a"], ["c", "x", "d"], ["x", "m", "a", "y", "n"]])
    for (const item of page) for (let delta = -4; delta <= 4; delta++) {
      const expected = Arrange.apply(page, { order }), from = expected.indexOf(item);
      const next = Arrange.move({ order }, page, item.id, delta);
      expected.splice(Math.max(0, Math.min(4, from + delta)), 0, expected.splice(from, 1)[0]);
      assert.deepEqual(Arrange.apply(page, next), expected);
      const others = ids => ids.filter(id => order.includes(id) && !(item.ids || [item.id]).includes(id));
      assert.deepEqual(others(next.order), others(order));
    }
});
