import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const H = require("../lib/hosts.js");
const Live = require("../lib/live_agents.js");
const Usage = require("../lib/usage_value.js");
const Jev = require("../lib/jev.js");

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
  assert.equal(Jev.build(jev(START + 10000), START + 10000, true, false).hosts[1].state_word, "slow answer");
  fail(fleet, START + 50000); fail(fleet, START + 90000);
  assert.equal(value(START + 180000).hosts[1].status, "offline");
  assert.equal(Jev.build(jev(START + 180000), START + 180000, true, false).hosts[1].state_word, "offline");
});
