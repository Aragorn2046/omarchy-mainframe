import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const H = require("../lib/hosts.js");
const Live = require("../lib/live_agents.js");
const Usage = require("../lib/usage_value.js");
const Jev = require("../lib/jev.js");
const Activity = require("../lib/account_activity.js");

const START = 1000000;
const HOST = { name: "Host A", ssh: "host-a" };
const TIMEOUT = "ssh: connect to host host-a port 22: Connection timed out";

function open(sampled = true) {
  const fleet = H.createFleet("here");
  H.applyConfig(fleet, { hosts: [HOST] }, START);
  H.selectIndex(fleet, 1, START);
  const session = fleet.sessions["host-a"];
  if (sampled) assert.equal(H.noteSample(fleet, "host-a", session.generation, {}, START), true);
  return { fleet, session };
}
function fail(fleet, at, line = TIMEOUT, code = 255) {
  const session = fleet.sessions["host-a"];
  if (session.phase === "unreachable" || session.phase === "error") {
    H.tick(fleet, session.retryAt);
    assert.equal(session.phase, "connecting");
  }
  H.noteExit(fleet, "host-a", session.generation, code, line, at);
}
const row = (fleet, now, buckets) => H.overviewRows(fleet, null, buckets, {}, now)[1];

test("one and two failures, exit code 255 included, are a slow answer", () => {
  const { fleet, session } = open();
  const view = { cpu: { percent: 8 } };
  fail(fleet, START + 10000);
  assert.equal(session.retryAt, START + 10000 + H.RETRY_MS);
  let shown = row(fleet, START + 10000, { "host-a": { view } });
  assert.equal(shown.status, "delayed");
  assert.equal(shown.statusText, "Slow answer · last seen under 1 min ago");
  assert.equal(shown.view, view);
  assert.equal(H.reachMessage(fleet, START + 10000).title, "");
  fail(fleet, START + 55000);
  shown = row(fleet, START + 125000);
  assert.equal(shown.statusText, "Slow answer · last seen 2 min ago");
  // Two failures stay a slow answer, however old the reading is.
  assert.equal(row(fleet, START + 600000).status, "delayed");
});

test("unreachable needs three failures and 180 seconds, whichever is later", () => {
  const { fleet, session } = open();
  fail(fleet, START + 1000); fail(fleet, START + 40000); fail(fleet, START + 80000);
  assert.equal(row(fleet, START + 179999).status, "delayed");
  const shown = row(fleet, START + 180000);
  assert.equal(shown.status, "unreachable");
  assert.equal(shown.statusText, "Unreachable · last seen 3 min ago");
  assert.deepEqual(H.reachMessage(fleet, START + 180000), { title: "Can't reach Host A", detail: TIMEOUT + " · last seen 3 min ago" });
  // The next attempt does not make it look better until a reading arrives.
  H.tick(fleet, session.retryAt);
  assert.equal(session.phase, "connecting");
  assert.equal(row(fleet, START + 240000).status, "unreachable");
  assert.match(H.reachMessage(fleet, START + 240000).detail, /last seen 4 min ago/);
});

test("a reading clears the failures", () => {
  const { fleet, session } = open();
  fail(fleet, START + 1000); fail(fleet, START + 100000); fail(fleet, START + 200000);
  H.tick(fleet, session.retryAt);
  H.noteSample(fleet, "host-a", session.generation, {}, START + 240000);
  assert.equal(row(fleet, START + 240000).status, "connected");
  assert.equal(row(fleet, START + 240000).statusText, "");
  fail(fleet, START + 500000);
  assert.equal(row(fleet, START + 500000).status, "delayed");
});

test("a silent connection is a slow answer after five seconds", () => {
  const { fleet, session } = open();
  assert.equal(row(fleet, START + 5000).status, "connected");
  assert.equal(row(fleet, START + 5001).status, "delayed");
  assert.equal(session.phase, "connected");
});

test("a reopened machine is connecting first and still tells the age", () => {
  const { fleet, session } = open();
  H.selectIndex(fleet, 0, START + 1000);
  H.tick(fleet, START + 1000 + H.LINGER_MS);
  assert.equal(H.statusOf(session, START + 100000), "");
  H.selectIndex(fleet, 1, START + 600000);
  assert.equal(H.statusOf(session, START + 600001), "connecting");
  assert.equal(H.reachText(session, START + 600001), "Connecting · last seen 10 min ago");
  assert.equal(H.statusOf(session, START + 605000), "delayed");
});

test("a host without a reading since the start or a new address is never shown as up", () => {
  const { fleet, session } = open(false);
  session.activated = true;
  fail(fleet, START + 1000);
  assert.equal(row(fleet, START + 1000).status, "unreachable");
  assert.equal(row(fleet, START + 1000).statusText, "");
  assert.equal(H.reachMessage(fleet, START + 1000).detail, TIMEOUT);
  const changed = open();
  H.applyConfig(changed.fleet, { hosts: [{ ...HOST, port: 2222 }] }, START + 1000);
  fail(changed.fleet, START + 2000);
  assert.equal(row(changed.fleet, START + 2000).status, "unreachable");
});

test("an invalid host key or refused login is an error at once, also during the retry", () => {
  for (const line of ["Host key verification failed.", "user@host-a: Permission denied (publickey)."]) {
    const { fleet, session } = open();
    fail(fleet, START + 1000, line);
    assert.equal(row(fleet, START + 1000).status, "error");
    assert.equal(row(fleet, START + 1000).statusText, "Error · last seen under 1 min ago");
    H.tick(fleet, session.retryAt);
    assert.equal(session.phase, "connecting");
    assert.equal(row(fleet, START + 32000).status, "error");
    assert.equal(H.reachMessage(fleet, START + 32000).title, "Problem on Host A");
  }
});

test("fleet cards name the slow machine and do not count its old agents", () => {
  const { fleet, session } = open();
  const live = { supported: true, sessions: [{ provider: "codex" }] };
  const remote = Live.remember({}, "host-a", live, START, session.generation);
  const agents = (now) => Live.summarize(Live.buildEntries(fleet.hosts, H.reachSessions(fleet, now), [], {}, null, remote), [], now);
  assert.equal(agents(START + 1000).total, 1);
  assert.equal(agents(START + 6000).total, 0);
  fail(fleet, START + 10000);
  const summary = agents(START + 10000);
  assert.equal(summary.total, 0);
  assert.equal(summary.hosts[1].status, "not reporting");
  assert.equal(summary.hosts[1].note, "Slow answer · last seen under 1 min ago");

  const usage = { days: { "2026-01-01": {} }, scanned_at: new Date(START).toISOString() };
  const value = (now) => Usage.calculate(Usage.entriesFor(null, fleet.hosts, H.reachSessions(fleet, now), {}, { "host-a": { at: START, usage } }, now), {}, now);
  assert.equal(value(START + 10000).hosts[1].status, "Slow answer · last seen under 1 min ago");
  assert.equal(value(START + 10000).stale, true);
  const jev = (now) => Jev.entriesFor("here", null, fleet.hosts, {}, { sessions: H.reachSessions(fleet, now) });
  assert.equal(Jev.build(jev(START + 10000), START + 10000, true, false).hosts[1].state_word, "Slow answer · last seen under 1 min ago");
  fail(fleet, START + 50000); fail(fleet, START + 90000);
  assert.equal(value(START + 180000).hosts[1].status, "Unreachable · last seen 3 min ago");
  assert.equal(Jev.build(jev(START + 180000), START + 180000, true, false).hosts[1].state_word, "Unreachable · last seen 3 min ago");
});

test("a clean exit after a good reading is one missed round", () => {
  const { fleet } = open();
  const view = { cpu: { percent: 8 } };
  fail(fleet, START + 10000, "", 0);
  const shown = row(fleet, START + 10000, { "host-a": { view } });
  assert.equal(shown.status, "delayed");
  assert.equal(shown.view, view);
  assert.equal(H.reachMessage(fleet, START + 10000).title, "");
  fail(fleet, START + 50000, "", 0); fail(fleet, START + 90000, "", 0);
  assert.equal(row(fleet, START + 180000).status, "unreachable");
});

test("an open but silent connection shows live usage and Jev values as old, with the age", () => {
  const { fleet, session } = open();
  const late = START + 125000, text = "Slow answer · last seen 2 min ago";
  const day = new Date(START).toISOString().slice(0, 10);
  const usage = { days: { [day]: {} }, scanned_at: new Date(START).toISOString() };
  const jev = { v: 1, present: true, status: "ok", scanned_at: START / 1000, day_utc: day, month_utc: day.slice(0, 7),
    complete: true, monthly_cap_usd: 10, cap_source: "config", month_to_date_usd: 5,
    today: { decisions: 3, provider_calls: 2, cached: 1, denied: 0, cost_usd: 0.1 },
    days: Array.from({ length: 7 }, (_, i) => ({ date: new Date(START - (6 - i) * 86400000).toISOString().slice(0, 10), decisions: i })), error: null };
  const report = { "host-a": { generation: session.generation, at: START, usage, jev } };
  const value = (now, cache) => Usage.calculate(Usage.entriesFor(null, fleet.hosts, H.reachSessions(fleet, now), report, cache, now), {}, now);
  const fleetJev = (now) => Jev.build(Jev.entriesFor("here", null, fleet.hosts, report, { sessions: H.reachSessions(fleet, now) }), now, true, false);
  assert.equal(value(START + 1000, {}).hosts[1].status, "ready");
  assert.equal(fleetJev(START + 1000).hosts[1].state, "ok");
  assert.equal(session.phase, "connected");
  for (const cache of [{}, { "host-a": { at: START, usage } }]) {
    assert.equal(value(late, cache).hosts[1].status, text);
    assert.equal(value(late, cache).stale, true);
  }
  const shown = fleetJev(late);
  assert.equal(shown.hosts[1].state_word, text);
  assert.equal(shown.hosts[1].month_usd, 5);
  assert.equal(shown.month_usd, null);
  assert.equal(shown.reporting, 0);
});

test("old usage keeps its age when the host is unreachable or refuses the login", () => {
  const usage = { days: { "2026-01-01": {} }, scanned_at: new Date(START).toISOString() };
  const status = (fleet, now) => Usage.calculate(Usage.entriesFor(null, fleet.hosts, H.reachSessions(fleet, now), {}, { "host-a": { at: START, usage } }, now), {}, now).hosts[1].status;
  const gone = open().fleet;
  fail(gone, START + 1000); fail(gone, START + 40000); fail(gone, START + 80000);
  assert.equal(status(gone, START + 240000), "Unreachable · last seen 4 min ago");
  const refused = open().fleet;
  fail(refused, START + 1000, "Host key verification failed.");
  assert.equal(status(refused, START + 120000), "Error · last seen 2 min ago");
});

test("a clock that moved back does not hide a silent host or delay its retry", () => {
  const back = START - 500000;
  const silent = open();
  H.tick(silent.fleet, back);
  assert.equal(silent.session.lastGood, back);
  assert.equal(silent.session.since, back);
  assert.equal(row(silent.fleet, back + 5001).status, "delayed");
  const failed = open();
  fail(failed.fleet, START + 1000);
  H.tick(failed.fleet, back);
  assert.equal(failed.session.phase, "connecting");
  // A retry inside the normal wait stays where it is.
  const normal = open();
  fail(normal.fleet, START + 1000);
  H.tick(normal.fleet, START + 1000);
  assert.equal(normal.session.retryAt, START + 1000 + H.RETRY_MS);
});

test("a late machine keeps its amount in the value row, next to the age", () => {
  const { fleet, session } = open();
  const day = Usage.localDay(new Date(START));
  const usage = { days: { [day]: { "codex/model": { input: 1000000 } } }, scanned_at: new Date(START).toISOString() };
  const prices = { codex: { models: { model: { input: 1, cached_input: 1, output: 1 } } } };
  const report = { "host-a": { generation: session.generation, usage } };
  const value = (now) => Usage.calculate(Usage.entriesFor(null, fleet.hosts, H.reachSessions(fleet, now), report, {}, now), prices, now);
  assert.equal(value(START + 1000).hosts[1].note, undefined);
  const late = value(START + 125000);
  assert.equal(late.hosts[1].note, "Slow answer · last seen 2 min ago");
  assert.equal(late.hosts[1].totals.today, 1);
  assert.equal(late.totals.today, 1);
});

test("account activity marks a silent or failed machine as incomplete, with the age", () => {
  const { fleet, session } = open();
  const usage = { accounts: { "1970-01-01T00": { "codex:id:0123456789abcdef": { input: 5 } } } };
  const report = { "host-a": { generation: session.generation, usage } };
  const cache = { "host-a": { at: START, usage } };
  const scope = (now, cached) => Activity.build(Activity.entriesFor("here", { accounts: {} }, fleet.hosts, report, H.reachSessions(fleet, now), cached, now), [], now).scope;
  assert.equal(scope(START + 1000, {}).partial, false);
  assert.equal(session.phase, "connected");
  for (const cached of [{}, cache]) {
    const silent = scope(START + 125000, cached);
    assert.equal(silent.partial, true);
    assert.deepEqual(silent.partialHosts, ["Host A (Slow answer · last seen 2 min ago)"]);
  }
  fail(fleet, START + 130000);
  assert.deepEqual(scope(START + 190000, cache).partialHosts, ["Host A (Slow answer · last seen 3 min ago)"]);
  fail(fleet, START + 200000); fail(fleet, START + 240000);
  assert.deepEqual(scope(START + 240000, cache).partialHosts, ["Host A (Unreachable · last seen 4 min ago)"]);
});

test("a late machine without Jev stays out of the Jev count", () => {
  const { fleet, session } = open();
  const day = new Date(START).toISOString().slice(0, 10);
  const local = { v: 1, present: true, status: "ok", scanned_at: START / 1000, day_utc: day, month_utc: day.slice(0, 7),
    complete: true, monthly_cap_usd: 10, cap_source: "config", month_to_date_usd: 5,
    today: { decisions: 3, provider_calls: 2, cached: 1, denied: 0, cost_usd: 0.1 },
    days: Array.from({ length: 7 }, (_, i) => ({ date: new Date(START - (6 - i) * 86400000).toISOString().slice(0, 10), decisions: i })), error: null };
  const report = { "host-a": { generation: session.generation, at: START, jev: { v: 1, present: false, status: "absent" } } };
  const build = (now, live, last) => Jev.build(Jev.entriesFor("here", local, fleet.hosts, live, { sessions: H.reachSessions(fleet, now), last }), now, true, false);
  const check = (shown) => {
    assert.equal(shown.scope, "ALL MACHINES");
    assert.equal(shown.counted, 1);
    assert.equal(shown.hosts[1].state, "absent");
    assert.deepEqual(shown.markers, []);
  };
  check(build(START + 1000, report, {}));
  check(build(START + 125000, report, {}));
  fail(fleet, START + 130000);
  check(build(START + 130000, {}, report));
});

test("refused login words from a remote program are one missed round", () => {
  for (const code of [1, 126]) {
    const { fleet } = open();
    fail(fleet, START + 1000, "sh: collect.py: Permission denied", code);
    assert.equal(row(fleet, START + 1000).statusText, "Slow answer · last seen under 1 min ago");
    fail(fleet, START + 40000, "sh: collect.py: Permission denied", code);
    fail(fleet, START + 80000, "sh: collect.py: Permission denied", code);
    assert.equal(row(fleet, START + 180000).status, "unreachable");
  }
});

test("a clock that moved back keeps the age of a dead machine", () => {
  const hour = 3600000, late = START + hour, back = late - 1800000;
  const other = { name: "Host B", ssh: "host-b" };
  const steps = {
    tick: (fleet) => H.tick(fleet, back),
    exit: (fleet) => H.noteExit(fleet, "host-a", fleet.sessions["host-a"].generation, 255, TIMEOUT, back),
    sample: (fleet) => H.noteSample(fleet, "host-b", fleet.sessions["host-b"].generation, {}, back),
  };
  for (const [name, step] of Object.entries(steps)) {
    const { fleet, session } = open();
    H.applyConfig(fleet, { hosts: [HOST, other] }, START);
    H.setOverview(fleet, true, START);
    fail(fleet, START + 1000); fail(fleet, START + 40000); fail(fleet, START + 80000);
    H.tick(fleet, late);
    assert.equal(row(fleet, late).statusText, "Unreachable · last seen 60 min ago");
    step(fleet);
    assert.equal(row(fleet, back).statusText, "Unreachable · last seen 60 min ago", name);
    H.tick(fleet, back + 60000);
    assert.equal(row(fleet, back + 60000).statusText, "Unreachable · last seen 61 min ago", name);
    // A good reading on the new clock is fresh and stays fresh.
    H.noteSample(fleet, "host-a", session.generation, {}, back + 61000);
    H.tick(fleet, back + 62000);
    assert.equal(row(fleet, back + 62000).status, "connected", name);
  }
});

test("the slow answer line shows only on the page of its machine", () => {
  const source = readFileSync(new URL("../shell.qml", import.meta.url), "utf8");
  const label = source.match(/visible: shell\.(\w+)\n\s*text: shell\.staleNote \|\| "stale"/)[1];
  const rule = source.match(new RegExp(`readonly property bool ${label}: (.+)`));
  const shown = new Function("stale", "page", "selectedIndex", `return ${rule ? rule[1] : label}`);
  assert.equal(shown(true, "overview", 1), false);
  assert.equal(shown(true, "machine", 1), true);
  assert.equal(shown(false, "machine", 1), false);
  // The local "stale" line stays as it was.
  assert.equal(shown(true, "overview", 0), true);
  assert.match(source, new RegExp(`visible: shell\\.themeMissing \\|\\| shell\\.${label}\\n`));
});
