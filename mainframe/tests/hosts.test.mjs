import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const H = require("../lib/hosts.js");
const M = require("../lib/metrics.js");
const Slots = require("../lib/slotbind.js");

test("an alias stays reserved until its leader exits and its group is gone", () => {
  assert.equal(Slots.reserve("test-alias", 11), true);
  Slots.stopping("test-alias", 11);
  assert.equal(Slots.reserve("test-alias", 12), false);
  assert.equal(Slots.release("test-alias", 11, true, false), false);
  assert.equal(Slots.release("test-alias", 11, false, true), false);
  assert.equal(Slots.release("test-alias", 12, true, true), false);
  assert.equal(Slots.release("test-alias", 11, true, true), true);
  assert.equal(Slots.reserve("test-alias", 12), true);
  assert.equal(Slots.release("test-alias", 12, true, true), true);
});

test("cleanup kills a TERM-resistant group member after its leader exits", { skip: process.platform !== "linux" }, () => {
  const helper = H.groupCleanupCommand(123, false);
  const script = `
import ctypes, os, signal, subprocess, sys, time
ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)
leader = subprocess.Popen([sys.executable, '-c', '''
import os, signal, time
os.setpgid(0, 0)
child = os.fork()
if child == 0:
 signal.signal(signal.SIGTERM, signal.SIG_IGN)
 print(os.getpid(), flush=True)
 while True: time.sleep(1)
while True: time.sleep(1)
'''], stdout=subprocess.PIPE, text=True)
child = int(leader.stdout.readline())
cleaner = subprocess.Popen([sys.executable, '-c', sys.argv[1], str(leader.pid), '0'])
leader.wait(timeout=2)
deadline = time.monotonic() + 4
while time.monotonic() < deadline:
 try:
  got, status = os.waitpid(child, os.WNOHANG)
 except ChildProcessError:
  got = 0
 if got:
  assert os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL
  break
 time.sleep(.02)
else: raise AssertionError('group member survived')
assert cleaner.wait(timeout=2) == 0
`;
  const result = spawnSync("python3", ["-c", script, helper[2]], { encoding: "utf8", timeout: 8000 });
  assert.equal(result.status, 0, result.stderr || String(result.error));
});

function ticks(user, system, idle, nice) {
  return {
    user, nice: nice || 0, system: system || 0, idle,
    iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0, guestNice: 0,
  };
}

test("hosts.json drops bad aliases and keeps the rest", () => {
  assert.equal(H.hostsPath("/tmp/cfg", "/home/a"), "/tmp/cfg/mainframe/hosts.json");
  assert.equal(H.hostsPath("  ", "/home/a"), "/home/a/.config/mainframe/hosts.json");
  assert.equal(H.hostsPath("", "/home/a"), "/home/a/.config/mainframe/hosts.json");

  const missing = H.parseHosts("", true);
  assert.equal(missing.ok, false);
  assert.equal(missing.hint, true);
  assert.equal(missing.hosts.length, 0);

  const broken = H.parseHosts("{", false);
  assert.equal(broken.hint, true);
  assert.equal(broken.hosts.length, 0);

  const shape = H.parseHosts('{"machines":[]}', false);
  assert.equal(shape.hint, true);

  const empty = H.parseHosts('{"hosts":[]}', false);
  assert.equal(empty.ok, true);
  assert.equal(empty.hint, false);
  assert.equal(empty.hosts.length, 0);

  const raw = JSON.stringify({
    hosts: [
      { name: "Host A", ssh: "host-a" },
      { name: "Nope", ssh: "host-a;rm" },
      { name: "Inject", ssh: "$(id)" },
      { name: "Space", ssh: "a b" },
      { name: "Piped", ssh: "host-b|sh" },
      { name: "Newline", ssh: "host-c\nid" },
      { name: "Proxy", ssh: "-oProxyCommand=touch" },
      { name: "Long", ssh: "a".repeat(65) },
      { name: "Slash", ssh: "../x" },
      { name: "", ssh: "host-b" },
      { name: "x".repeat(25), ssh: "host-b" },
      { name: "Bad\nname", ssh: "host-b" },
      { name: "Host B", ssh: "host-b" },
      { name: "Host B again", ssh: "host-b" },
      { name: "user@host", ssh: "user@host" },
      { name: "Host C box", ssh: "host-c.local" },
    ],
  });
  const parsed = H.parseHosts(raw, false);
  assert.equal(parsed.hint, false);
  assert.deepEqual(parsed.hosts.map((host) => host.ssh), ["host-a", "host-b", "user@host", "host-c.local"]);
  assert.equal(parsed.hosts[1].name, "Host B");

  const onlyBad = H.parseHosts('{"hosts":[{"name":"X","ssh":"a;b"}]}', false);
  assert.equal(onlyBad.hosts.length, 0);
  assert.equal(onlyBad.hint, true);

  for (const alias of ["host-a", "host-b", "user@host", "host.example", "a_b-c.d"]) {
    const argv = H.sshArgv(alias);
    assert.ok(argv);
    assert.equal(argv[0], "ssh");
    assert.equal(argv[9], "--");
    assert.equal(argv[10], alias);
    assert.deepEqual(argv.slice(1, 9), [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=15",
      "-o", "ServerAliveInterval=5",
      "-o", "ServerAliveCountMax=2",
    ]);
    assert.deepEqual(argv.slice(11), ["exec", "python3", "-u", "-", "--remote"]);
    const cmd = H.sshCommand(alias);
    assert.equal(cmd[0], "python3");
    assert.equal(cmd.includes("sh"), false);
    assert.equal(cmd[cmd.length - 7], "--");
    assert.equal(cmd[cmd.length - 6], alias);
    assert.equal(cmd.filter((part) => part === alias).length, 1);
  }
  for (const alias of [
    "host-a;id", "a b", "host-a|sh", "host-a\n", "", "a".repeat(65), "../x",
    "-oProxyCommand=x", "-Fpayload", "-J...", "-Jhost",
    "-user@host", "user@-host", "-@", "@-host",
  ]) {
    assert.equal(H.validAlias(alias), false);
    assert.equal(H.sshArgv(alias), null);
    assert.equal(H.sshCommand(alias), null);
    const dropped = H.parseHosts(JSON.stringify({ hosts: [{ name: "X", ssh: alias }] }), false);
    assert.equal(dropped.hosts.length, 0);
  }
});

test("tab state machine connects, lingers one host, and retries", () => {
  const fleet = H.createFleet("here");
  const parsed = H.parseHosts(JSON.stringify({
    hosts: [
      { name: "Host A", ssh: "host-a" },
      { name: "Host B", ssh: "host-b" },
      { name: "Host C", ssh: "host-c" },
    ],
  }), false);
  H.applyConfig(fleet, parsed, 0);
  assert.equal(H.tabModel(fleet).length, 4);
  assert.equal(H.tabModel(fleet)[0].name, "here");
  assert.equal(H.desired(fleet).length, 0);

  H.selectIndex(fleet, 1, 1000);
  assert.equal(fleet.sessions["host-a"].phase, "connecting");
  assert.equal(H.desired(fleet).map((row) => row.ssh).join(","), "host-a");
  const generation = fleet.sessions["host-a"].generation;
  assert.equal(H.noteSample(fleet, "host-a", generation, { host: "host-a" }, 1500), true);
  assert.equal(fleet.sessions["host-a"].phase, "connected");
  assert.equal(H.statusOf(fleet.sessions["host-a"]), "connected");

  H.selectIndex(fleet, 0, 2000);
  assert.equal(fleet.sessions["host-a"].phase, "lingering");
  assert.equal(H.statusOf(fleet.sessions["host-a"]), "connected");
  assert.equal(H.desired(fleet).map((row) => row.ssh).join(","), "host-a");
  assert.equal(fleet.sessions["host-a"].generation, generation);

  H.selectIndex(fleet, 1, 3000);
  assert.equal(fleet.sessions["host-a"].phase, "connected");
  assert.equal(fleet.sessions["host-a"].generation, generation);
  assert.equal(H.desired(fleet).length, 1);

  H.selectIndex(fleet, 2, 4000);
  assert.equal(fleet.sessions["host-a"].phase, "lingering");
  assert.equal(fleet.sessions["host-b"].phase, "connecting");
  assert.deepEqual(H.desired(fleet).map((row) => row.ssh), ["host-a", "host-b"]);

  H.selectIndex(fleet, 3, 5000);
  assert.equal(fleet.sessions["host-a"].phase, "idle");
  assert.equal(fleet.sessions["host-b"].phase, "lingering");
  assert.equal(fleet.sessions["host-c"].phase, "connecting");
  assert.deepEqual(H.desired(fleet).map((row) => row.ssh), ["host-b", "host-c"]);

  H.tick(fleet, 5000 + H.LINGER_MS - 1);
  assert.equal(fleet.sessions["host-b"].phase, "lingering");
  H.tick(fleet, 5000 + H.LINGER_MS);
  assert.equal(fleet.sessions["host-b"].phase, "idle");
  assert.deepEqual(H.desired(fleet).map((row) => row.ssh), ["host-c"]);

  H.noteExit(fleet, "host-c", fleet.sessions["host-c"].generation, 255, "ssh: connect to host host-c port 22: Connection timed out", 6000);
  assert.equal(fleet.sessions["host-c"].phase, "unreachable");
  assert.equal(H.reachMessage(fleet).title, "Can't reach Host C");
  assert.match(H.reachMessage(fleet).detail, /Connection timed out/);
  assert.equal(H.desired(fleet).length, 0);
  H.tick(fleet, 6000 + H.RETRY_MS - 1);
  assert.equal(fleet.sessions["host-c"].phase, "unreachable");
  H.selectIndex(fleet, 0, 7000);
  H.tick(fleet, 6000 + H.RETRY_MS + 10);
  assert.equal(fleet.sessions["host-c"].phase, "unreachable");
  H.selectIndex(fleet, 3, 8000);
  assert.equal(fleet.sessions["host-c"].phase, "connecting");
  const again = fleet.sessions["host-c"].generation;
  H.noteExit(fleet, "host-c", again, 255, "Connection timed out", 8100);
  assert.equal(fleet.sessions["host-c"].phase, "unreachable");
  H.tick(fleet, 8100 + H.RETRY_MS);
  assert.equal(fleet.sessions["host-c"].phase, "connecting");
  assert.notEqual(fleet.sessions["host-c"].generation, again);

  H.noteExit(fleet, "host-c", fleet.sessions["host-c"].generation, 127, "bash: python3: command not found", 90000);
  assert.equal(fleet.sessions["host-c"].phase, "error");
  assert.equal(H.reachMessage(fleet).title, "Problem on Host C");

  const staleGen = fleet.sessions["host-a"].generation;
  fleet.sessions["host-a"].generation = 4;
  fleet.sessions["host-a"].phase = "connected";
  H.noteExit(fleet, "host-a", staleGen, 255, "late", 91000);
  assert.equal(fleet.sessions["host-a"].phase, "connected");

  H.cycle(fleet, 1, 92000);
  assert.equal(fleet.selected, 0);
  H.cycle(fleet, 1, 93000);
  assert.equal(fleet.selected, 1);

  const same = H.parseHosts(JSON.stringify({
    hosts: [
      { name: "Host A", ssh: "host-a" },
      { name: "Host B", ssh: "host-b" },
      { name: "Host C", ssh: "host-c" },
    ],
  }), false);
  const genBefore = fleet.sessions["host-a"].generation;
  H.applyConfig(fleet, same, 94000);
  assert.equal(fleet.sessions["host-a"].generation, genBefore);

  H.selectIndex(fleet, 1, 95000);
  const hostAGen = fleet.sessions["host-a"].generation;
  H.restartSelected(fleet, 95100);
  assert.equal(fleet.selected, 1);
  assert.equal(fleet.sessions["host-a"].phase, "connecting");
  assert.equal(fleet.sessions["host-a"].generation, hostAGen + 1);
});

const hub = {name: "Hub", ssh: "hub", user: "desk", port: 2222, identity: "~/.ssh/hub"};
const atlas = {name: "Atlas", ssh: "atlas", os: "windows", port: 2200};

test("Windows streaming commands use the configured local or via reader", () => {
  const direct = {host: atlas, ssh: atlas.ssh};
  assert.deepEqual(H.streamCommand(direct, "/mainframe/collect.py"), H.sshCommand(atlas));
  const share = {...direct, host: {...atlas, share: true}};
  assert.deepEqual(H.streamCommand({...share, shared: true}, "/mainframe/collect.py").slice(3),
    ["python3", "-u", "/mainframe/collect.py", "--shared", "atlas"]);
  assert.deepEqual(H.streamCommand({...share, shared: false}, "/mainframe/collect.py"), H.sshCommand(atlas));
  const via = {...direct, host: {...atlas, via: "hub"}, via: hub};
  assert.deepEqual(H.streamCommand(via, "/mainframe/collect.py"),
    [...H.sshCommand(hub).slice(0, -1), "--shared", "atlas"]);
  assert.equal(H.streamCommand({...via, via: {...hub, pending: true}}, "/mainframe/collect.py"), null);
  assert.equal(H.streamCommand({...via, ssh: "-oHost"}, "/mainframe/collect.py"), null);
});

test("share and via are validated with the other host options", () => {
  const parse = (...hosts) => H.parseHosts(JSON.stringify({hosts}));
  const via = {...atlas, via: "hub"};
  assert.deepEqual(parse(via, hub).hosts, [via, hub]);
  const missing = {...via, via: "missing"};
  assert.deepEqual(parse(missing, via, hub).hosts, [missing, hub]);
  assert.deepEqual(parse({...via, share: false}, hub).hosts, [{...via, share: false}, hub]);
  assert.deepEqual(parse({...atlas, share: true}).hosts, [{...atlas, share: true}]);
  for (const host of [
    {...atlas, share: "true"}, {...atlas, via: true}, {...via, share: true},
    {...via, via: "-hub"},
  ]) {
    const result = parse(host, hub);
    assert.deepEqual(result.hosts, [hub]);
    assert.equal(result.warning, "Skipped 1 invalid host entry");
    assert.equal(result.rawAliases.atlas, true);
  }
  for (const option of [{share: false}, {share: true}, {via: "desk"}])
    assert.deepEqual(parse({...hub, ...option}).hosts, []);
});

test("an unavailable via host leaves the Windows tab on direct SSH and names it in the warning", () => {
  for (const target of [
    null, {...hub, pending: true}, {...hub, os: "windows"},
    {...hub, os: "windows", via: "desk"}, {...hub, port: 0},
  ]) {
    const host = {...atlas, via: "hub"};
    const fleet = H.createFleet("local");
    const parsed = H.parseHosts(JSON.stringify({hosts: [host, ...(target ? [target] : [])]}));
    assert.deepEqual(parsed.hosts[0], host);
    assert.match(parsed.warning, /Atlas: via host hub unavailable/);
    H.applyConfig(fleet, parsed, 1000);
    H.setOverview(fleet, true, 1000);
    H.tick(fleet, 1000);
    assert.equal(atlasJob(fleet).shared, false);
    assert.deepEqual(H.streamCommand(atlasJob(fleet), "/mainframe/collect.py"), H.sshCommand(atlas));
  }
});

function viaFleet(overview = true, share = false) {
  const fleet = H.createFleet("Desk");
  const hosts = share ? [{...atlas, share: true}] : [{...atlas, via: "hub"}, hub];
  H.applyConfig(fleet, H.parseHosts(JSON.stringify({hosts})), 1000);
  if (overview) H.setOverview(fleet, true, 1000);
  else H.selectIndex(fleet, 1, 1000);
  H.tick(fleet, 1000);
  return fleet;
}

function atlasJob(fleet) {
  return H.desired(fleet).find(job => job.ssh === "atlas");
}

function startShared(fleet, now) {
  const job = atlasJob(fleet);
  assert.equal(job?.shared, true);
  assert.ok(!job.defer);
  H.noteSharedStart(fleet, job.ssh, job.generation, now);
  return job.generation;
}

function atlasSample(fleet, now) {
  const job = atlasJob(fleet);
  assert.equal(H.noteSample(fleet, "atlas", job.generation, {os: "windows"}, now), true);
}

function hubSample(fleet, now) {
  assert.equal(H.noteSample(fleet, "hub", fleet.sessions.hub.generation, {os: "linux"}, now), true);
  H.tick(fleet, now);
}

test("opening the Windows page starts and keeps the via connection with an idle hub", () => {
  const fleet = viaFleet(false);
  assert.equal(fleet.sessions.hub.phase, "idle");
  const job = atlasJob(fleet);
  assert.equal(job?.via.ssh, "hub");
  assert.equal(job.defer, false);
  startShared(fleet, 1000);

  for (let now = 2000; now <= 601000; now += 1000) {
    atlasSample(fleet, now);
    H.tick(fleet, now);
  }
  assert.deepEqual(atlasJob(fleet), job);
});

test("two failed via attempts on the Windows page go direct until cooldown ends", () => {
  const fleet = viaFleet(false);
  const first = atlasJob(fleet);
  assert.equal(first?.via.ssh, "hub");
  startShared(fleet, 1000);
  H.noteExit(fleet, "atlas", first.generation, 255, "offline", 1100);
  H.tick(fleet, 1100);
  assert.equal(atlasJob(fleet), undefined);
  H.tick(fleet, 31100);
  const retry = atlasJob(fleet);
  assert.equal(retry.via.ssh, "hub");
  assert.equal(retry.defer, false);

  startShared(fleet, 31100);
  H.noteExit(fleet, "atlas", retry.generation, 255, "offline", 31200);
  const direct = atlasJob(fleet);
  assert.equal(direct.via, undefined);
  H.tick(fleet, 631199);
  assert.deepEqual(atlasJob(fleet), direct);
  H.tick(fleet, 631200);
  assert.equal(atlasJob(fleet).via.ssh, "hub");
  assert.equal(atlasJob(fleet).defer, false);
  assert.equal(atlasJob(fleet).generation, direct.generation + 1);
});

test("opening the overview with a responding hub keeps the Windows generation", () => {
  const fleet = viaFleet(false);
  const job = atlasJob(fleet);
  assert.equal(job?.via.ssh, "hub");
  fleet.activeSelected = false;
  H.setOverview(fleet, true, 601000);
  H.tick(fleet, 601000);
  assert.equal(atlasJob(fleet).generation, job.generation);
  hubSample(fleet, 630999);
  H.tick(fleet, 631000);
  assert.deepEqual(atlasJob(fleet), job);
});

test("opening the overview starts the away timer for an unanswered hub", () => {
  const fleet = viaFleet(false);
  const job = atlasJob(fleet);
  assert.equal(job?.via.ssh, "hub");
  H.tick(fleet, 601000);
  fleet.activeSelected = false;
  H.setOverview(fleet, true, 601000);
  H.tick(fleet, 601000);
  H.tick(fleet, 630999);
  assert.equal(atlasJob(fleet).via.ssh, "hub");
  assert.equal(atlasJob(fleet).generation, job.generation);
  H.tick(fleet, 631000);
  const direct = atlasJob(fleet);
  assert.equal(direct.via, undefined);
  assert.equal(direct.generation, job.generation + 1);
  assert.equal(fleet.sessions.atlas.shared.failures, 0);

  H.setOverview(fleet, false, 631001);
  fleet.activeSelected = true;
  H.selectIndex(fleet, 0, 631001);
  H.selectIndex(fleet, 1, 631001);
  H.tick(fleet, 691001);
  H.tick(fleet, 751001);
  assert.equal(fleet.sessions.hub.phase, "idle");
  assert.deepEqual(atlasJob(fleet), direct);
});

test("a via switch replaces the generation and keeps the last Windows reading", () => {
  const fleet = viaFleet();
  assert.equal(atlasJob(fleet), undefined);
  hubSample(fleet, 1200);
  const via = atlasJob(fleet);
  assert.equal(via.via.ssh, "hub");
  startShared(fleet, 1200);
  atlasSample(fleet, 1300);
  H.noteExit(fleet, "hub", fleet.sessions.hub.generation, 1, "offline", 1500);
  H.tick(fleet, 1500);
  assert.equal(atlasJob(fleet).defer, true);
  for (let now = 2500; now < 31499; now += 1000) {
    atlasSample(fleet, now);
    H.tick(fleet, now);
  }
  H.tick(fleet, 31499);
  assert.equal(atlasJob(fleet).generation, via.generation);
  H.tick(fleet, 31500);
  const direct = atlasJob(fleet);
  assert.equal(direct.via, undefined);
  assert.equal(direct.generation, via.generation + 1);
  assert.equal(fleet.sessions.atlas.lastGood, 30500);
  assert.equal(fleet.sessions.atlas.shared.failures, 1);
  assert.equal(H.noteSample(fleet, "atlas", via.generation, {}, 31600), false);
  assert.deepEqual(H.tabModel(fleet, 31600).map(tab => tab.ssh), ["", "atlas", "hub"]);
  hubSample(fleet, 32000);
  hubSample(fleet, 91999);
  assert.equal(atlasJob(fleet).generation, direct.generation);
  hubSample(fleet, 92000);
  assert.equal(atlasJob(fleet).via.ssh, "hub");
  assert.equal(atlasJob(fleet).generation, direct.generation + 1);
});

test("a single reading followed by exit fails for share and via", () => {
  for (const share of [false, true]) {
    const fleet = viaFleet(false, share);
    for (const start of [1000, 31200]) {
      H.tick(fleet, start);
      const generation = startShared(fleet, start);
      atlasSample(fleet, start + 100);
      H.noteExit(fleet, "atlas", generation, 0, "", start + 200);
    }
    assert.equal(atlasJob(fleet).shared, false);
    assert.equal(fleet.sessions.atlas.lastGood, 31300);
  }
});

test("shared timeouts wait for a slot and count only accepted readings", () => {
  const fleet = viaFleet(false);
  const shell = readFileSync(new URL("../shell.qml", import.meta.url), "utf8");
  const [handler] = shell.match(/^  function ingestRemote\(mark, line\) \{[\s\S]*?^  }/m);
  let readingAt;
  const mark = {ssh: "atlas", index: 0, token: 1, shared: true};
  const ingestRemote = runInNewContext(handler + "\ningestRemote", {
    fleet, Hosts: H, quitting: false, currentMark: () => mark, Date: {now: () => readingAt},
  });
  function invalidLines(first, last) {
    mark.gen = atlasJob(fleet).generation;
    for (readingAt = first; readingAt <= last; readingAt += 1000) {
      ingestRemote(mark, "not a reading");
      H.tick(fleet, readingAt);
    }
  }
  H.tick(fleet, 100000);
  const first = startShared(fleet, 100000);
  invalidLines(101000, 129000);
  H.tick(fleet, 129999);
  assert.equal(atlasJob(fleet).generation, first);
  H.tick(fleet, 130000);
  assert.equal(atlasJob(fleet), undefined);
  H.tick(fleet, 160000);
  const second = startShared(fleet, 160000);
  atlasSample(fleet, 161000);
  invalidLines(162000, 180000);
  H.tick(fleet, 180999);
  assert.equal(atlasJob(fleet).generation, second);
  H.tick(fleet, 181000);
  assert.equal(atlasJob(fleet).shared, false);
  assert.equal(H.noteSample(fleet, "atlas", second, {}, 181001), false);
});

test("a shared timeout sets the retry pause when the hub outage expires in the same tick", () => {
  const fleet = viaFleet();
  hubSample(fleet, 1000);
  H.noteExit(fleet, "atlas", startShared(fleet, 1000), 1, "offline", 1100);
  hubSample(fleet, 31100);
  startShared(fleet, 31100);
  H.noteExit(fleet, "hub", fleet.sessions.hub.generation, 1, "offline", 31100);
  H.tick(fleet, 31100);

  H.tick(fleet, 61100);
  assert.equal(atlasJob(fleet).shared, false);
  assert.equal(fleet.sessions.atlas.shared.failures, 2);
  assert.equal(fleet.sessions.atlas.shared.retryAt, 661100);

  H.tick(fleet, 61101);
  hubSample(fleet, 61101);
  hubSample(fleet, 121101);
  assert.equal(atlasJob(fleet).shared, false);
  hubSample(fleet, 661100);
  assert.equal(atlasJob(fleet).shared, true);
});

test("ten hub outages during unfinished shared attempts respect the retry pause", () => {
  const fleet = viaFleet();
  const sharedState = () => fleet.sessions.atlas.shared;
  let start = 1000;
  hubSample(fleet, start);
  for (let failure = 1; failure <= 10; failure++) {
    const generation = startShared(fleet, start);
    atlasSample(fleet, start + 1);
    H.noteExit(fleet, "hub", fleet.sessions.hub.generation, 1, "offline", start + 1000);
    H.tick(fleet, start + 1000);
    atlasSample(fleet, start + 10000);
    atlasSample(fleet, start + 20000);
    const awayAt = start + 31000;
    H.tick(fleet, awayAt - 1);
    assert.equal(atlasJob(fleet).generation, generation);
    H.tick(fleet, awayAt);
    assert.equal(atlasJob(fleet).shared, false);
    assert.equal(sharedState().failures, failure);
    const retryAt = failure === 1 ? null : awayAt + 600000;
    assert.equal(sharedState().retryAt, retryAt);
    H.noteExit(fleet, "atlas", generation, 0, "", awayAt + 1);
    assert.equal(sharedState().failures, failure);

    const hubBackAt = awayAt + 30000;
    H.tick(fleet, hubBackAt);
    hubSample(fleet, hubBackAt);
    start = retryAt ?? hubBackAt + 60000;
    hubSample(fleet, start - 1);
    assert.equal(atlasJob(fleet).shared, false);
    hubSample(fleet, start);
    assert.equal(atlasJob(fleet).shared, true);
  }
});

test("both shared routes return within 11 minutes at every wake phase after a 12-hour outage", (t) => {
  for (const share of [false, true]) {
    let worst = 0;
    for (let offset = 0; offset < 600000; offset += 20000) {
      const fleet = viaFleet(false, share);
      const awake = 1000 + 12 * 60 * 60 * 1000 + offset;
      let restoredAt;
      for (let now = 1000; now <= awake + 660000; now += 10000) {
        H.tick(fleet, now);
        const job = atlasJob(fleet);
        if (!job) continue;
        if (job.shared) {
          if (!fleet.sessions.atlas.shared.attempt) startShared(fleet, now);
          if (fleet.sessions.atlas.shared.attempt.startedAt < awake) continue;
          atlasSample(fleet, now);
          restoredAt = now;
          break;
        }
        if (now < awake) H.noteExit(fleet, "atlas", job.generation, 255, "offline", now);
        else atlasSample(fleet, now);
      }
      assert.ok(restoredAt >= awake && restoredAt <= awake + 660000, `share=${share}, offset=${offset}`);
      worst = Math.max(worst, restoredAt - awake);
    }
    t.diagnostic(`${share ? "share" : "via"}: maximum recovery ${worst / 1000}s across 30 wake phases`);
  }
});

test("both shared routes recover after a direct reading before a 12-hour outage", () => {
  for (const share of [false, true]) for (const pauseBeforeNight of [600000, 2400000]) {
    const fleet = viaFleet(false, share);
    let failedAt = 31000;
    for (const now of [1000, failedAt]) {
      H.tick(fleet, now);
      H.noteExit(fleet, "atlas", startShared(fleet, now), 255, "offline", now);
    }
    for (let pause = 600000; ; pause *= 2) {
      assert.equal(fleet.sessions.atlas.shared.retryAt, failedAt + pause);
      if (pause === pauseBeforeNight) break;
      failedAt += pause;
      atlasSample(fleet, failedAt - 1000);
      H.tick(fleet, failedAt);
      H.noteExit(fleet, "atlas", startShared(fleet, failedAt), 255, "offline", failedAt);
    }
    const goneAt = failedAt + 120000;
    atlasSample(fleet, goneAt - 1000);
    H.noteExit(fleet, "atlas", atlasJob(fleet).generation, 255, "offline", goneAt);
    const awake = goneAt + 12 * 60 * 60 * 1000;
    let restoredAt;
    for (let now = goneAt + 1000; now <= awake + 660000; now += 1000) {
      H.tick(fleet, now);
      const job = atlasJob(fleet);
      if (!job) continue;
      if (job.shared) startShared(fleet, now);
      if (now < awake) H.noteExit(fleet, "atlas", job.generation, 255, "offline", now);
      else {
        atlasSample(fleet, now);
        if (job.shared) {
          restoredAt = now;
          break;
        }
      }
    }
    assert.ok(restoredAt >= awake && restoredAt <= awake + 660000, `share=${share}, pause=${pauseBeforeNight}`);
  }
});

test("only an accepted direct reading within 60 seconds before the attempt can double the pause", () => {
  for (const age of [null, 60000, 60001]) for (const clockStep of [0, 100000]) {
    const fleet = viaFleet(false, true);
    for (const now of [1000, 31000]) {
      H.tick(fleet, now);
      H.noteExit(fleet, "atlas", startShared(fleet, now), 1, "offline", now);
    }
    const startedAt = 631000;
    const directGeneration = atlasJob(fleet).generation;
    if (age !== null) atlasSample(fleet, startedAt - age);
    H.tick(fleet, startedAt);
    const generation = startShared(fleet, startedAt);
    H.tick(fleet, startedAt - clockStep);
    const failedAt = startedAt - clockStep + 30000;
    assert.equal(H.noteSample(fleet, "atlas", directGeneration, {os: "windows"}, failedAt - 1), false);
    H.noteExit(fleet, "atlas", generation, 1, "offline", failedAt);
    const retryAt = failedAt + (age === 60000 ? 1200000 : 600000);
    assert.equal(fleet.sessions.atlas.shared.retryAt, retryAt);
    atlasSample(fleet, failedAt + 1);
    assert.equal(fleet.sessions.atlas.shared.retryAt, retryAt);
  }
});

test("permanently broken shared streams interrupt healthy direct streams only at doubling intervals", (t) => {
  for (const share of [false, true]) {
    const fleet = viaFleet(false, share);
    const attempts = [];
    const directGenerations = new Set();
    const end = 1000 + 24 * 60 * 60 * 1000;
    for (let now = 1000; now <= end; now += 1000) {
      H.tick(fleet, now);
      const job = atlasJob(fleet);
      if (job?.shared) {
        attempts.push(now);
        const generation = startShared(fleet, now);
        H.noteExit(fleet, "atlas", generation, 1, "offline", now);
      }
      const direct = atlasJob(fleet);
      if (direct?.shared === false) {
        directGenerations.add(direct.generation);
        atlasSample(fleet, now);
      }
    }
    const expected = [1000, 31000];
    for (let now = 31000, pause = 600000; now + pause <= end; pause = Math.min(pause * 2, 14400000)) {
      now += pause;
      expected.push(now);
    }
    assert.deepEqual(attempts, expected);
    assert.equal(directGenerations.size - 1, expected.length - 2);
    assert.ok(directGenerations.size - 1 <= 9);
    t.diagnostic(`${share ? "share" : "via"}: ${directGenerations.size - 1} interruptions in 24 hours`);
  }
});

test("60 seconds of shared readings reset the failure streak and retry pause", () => {
  const fleet = viaFleet(false, true);
  for (const now of [1000, 31000, 631000]) {
    H.tick(fleet, now);
    H.noteExit(fleet, "atlas", startShared(fleet, now), 1, "offline", now);
    if (atlasJob(fleet)?.shared === false) atlasSample(fleet, now);
  }
  H.tick(fleet, 1831000);
  const generation = startShared(fleet, 1831000);
  for (let now = 1831000; now <= 1891000; now += 1000) {
    atlasSample(fleet, now);
    H.tick(fleet, now);
  }
  H.noteExit(fleet, "atlas", generation, 0, "", 1891000);
  for (const now of [1921000, 1951000]) {
    H.tick(fleet, now);
    H.noteExit(fleet, "atlas", startShared(fleet, now), 1, "offline", now);
  }
  H.tick(fleet, 2550999);
  assert.equal(atlasJob(fleet).shared, false);
  H.tick(fleet, 2551000);
  assert.equal(atlasJob(fleet).shared, true);
});

test("correcting the via host's port clears a shared pause and immediately allows a route switch", () => {
  const fleet = viaFleet(false);
  for (const now of [1000, 31000]) {
    H.tick(fleet, now);
    H.noteExit(fleet, "atlas", startShared(fleet, now), 1, "offline", now);
  }
  const direct = atlasJob(fleet);
  assert.equal(direct.shared, false);
  atlasSample(fleet, 32000);
  H.applyConfig(fleet, {hosts: [direct.host, {...hub, port: 2223}]}, 33000);
  assert.deepEqual(atlasJob(fleet), direct);
  assert.equal(fleet.sessions.atlas.shared.retryAt, null);
  H.tick(fleet, 33000);

  const via = atlasJob(fleet);
  assert.equal(via.via.port, 2223);
  assert.equal(via.generation, direct.generation + 1);
  startShared(fleet, 33000);
  H.applyConfig(fleet, {hosts: [via.host, {...hub, port: 2224}]}, 34000);
  H.tick(fleet, 34000);
  assert.equal(atlasJob(fleet).via.port, 2224);
  assert.equal(atlasJob(fleet).generation, via.generation + 1);
});

test("connection option changes restart selected, overview and lingering streams", () => {
  const options = [{os:"windows"}, {user:"alice"}, {port:2222}, {identity:"~/.ssh/id_test"}, {pending:true}];
  for (const mode of ["selected", "overview", "lingering"]) for (const option of options) {
    const fleet = H.createFleet("local");
    const original = [{name:"A",ssh:"a"},{name:"B",ssh:"b"}];
    H.applyConfig(fleet, {hosts:original}, 1);
    if (mode === "overview") { fleet.activeSelected = false; H.setOverview(fleet, true, 10); }
    else H.selectIndex(fleet, 1, 10);
    const old = fleet.sessions.a.generation;
    assert.equal(H.noteSample(fleet, "a", old, {os:"linux"}, 11), true);
    if (mode === "lingering") H.selectIndex(fleet, 2, 20);
    const deadline = fleet.sessions.a.lingerUntil;
    const otherGeneration = fleet.sessions.b.generation;
    H.applyConfig(fleet, {hosts:[{...original[0],...option},original[1]]}, 30);
    const session = fleet.sessions.a;
    assert.equal(session.generation, old + 1, `${mode} ${JSON.stringify(option)}`);
    assert.equal(session.phase, mode === "lingering" ? "lingering" : "connecting");
    assert.equal(H.noteSample(fleet, "a", old, {}, 31), false);
    const job = H.desired(fleet).find(item => item.ssh === "a");
    assert.ok(job); assert.equal(job.generation, old + 1);
    assert.deepEqual(job.host, {...original[0],...option});
    assert.equal(fleet.sessions.b.generation, otherGeneration);
    if (mode === "lingering") {
      assert.equal(session.lingerUntil, deadline);
      H.tick(fleet, deadline);
      assert.equal(H.desired(fleet).some(item => item.ssh === "a"), false);
    }
  }
});

test("reload keeps the selected ssh alias and stops removed hosts", () => {
  const fleet = H.createFleet("here");
  H.applyConfig(fleet, H.parseHosts(JSON.stringify({
    hosts: [
      { name: "Host A", ssh: "host-a" },
      { name: "Host B", ssh: "host-b" },
    ],
  }), false), 1000);
  H.selectIndex(fleet, 2, 2000);
  const gen = fleet.sessions["host-b"].generation;
  assert.equal(fleet.sessions["host-b"].phase, "connecting");

  H.applyConfig(fleet, H.parseHosts(JSON.stringify({
    hosts: [
      { name: "Host B", ssh: "host-b" },
      { name: "Host C", ssh: "host-c" },
    ],
  }), false), 3000);
  assert.equal(fleet.selected, 1);
  assert.equal(fleet.hosts[0].ssh, "host-b");
  assert.equal(fleet.sessions["host-b"].phase, "connecting");
  assert.equal(fleet.sessions["host-b"].generation, gen);
  assert.equal(fleet.sessions["host-a"].phase, "idle");
  assert.deepEqual(H.desired(fleet).map((row) => row.ssh), ["host-b"]);

  fleet.sessions["host-b"].phase = "idle";
  H.applyConfig(fleet, H.parseHosts(JSON.stringify({
    hosts: [{ name: "Host B box", ssh: "host-b" }],
  }), false), 4000);
  assert.equal(fleet.selected, 1);
  assert.equal(fleet.sessions["host-b"].phase, "connecting");
  assert.equal(fleet.sessions["host-b"].name, "Host B box");

  H.applyConfig(fleet, H.parseHosts(JSON.stringify({
    hosts: [{ name: "Host C", ssh: "host-c" }],
  }), false), 5000);
  assert.equal(fleet.selected, 0);
  assert.equal(fleet.sessions["host-b"].phase, "idle");
  assert.equal(H.desired(fleet).length, 0);
});

test("sanitize keeps the error line plain", () => {
  assert.equal(H.sanitizeError("ssh: timed out\r\nnext"), "ssh: timed out next");
  assert.equal(H.sanitizeError("a\u0000b").indexOf("\u0000"), -1);
  assert.ok(H.sanitizeError("x".repeat(500)).length <= 200);
});

test("remote samples show n/a for sensors the host cannot provide", () => {
  const base = {
    t_ms: 1000,
    mono_ms: 5000,
    host: "host-a",
    os: "darwin",
    kernel: "24.5.0",
    cpu: {
      total: ticks(100, 0, 900),
      cores: [ticks(50, 0, 450), ticks(50, 0, 450)],
      mhz: null,
      core_mhz: [null, null],
    },
    mem: { total: 8e9, used: 4e9, available: 4e9, cached: 1e9, swapUsed: 0, swapTotal: 2e9 },
    disk: { device: "disk0", sectors_read: 1000, sectors_written: 500, root_used: 100, root_total: 1000 },
    net: {
      ifaces: [{ name: "en0", rx: 10000, tx: 2000 }, { name: "lo0", rx: 9e9, tx: 9e9 }],
      virtual: ["lo0"],
      default_iface: "en0",
    },
    gpu: { present: false, na: true },
    temps: { na: true, package_c: null, disk_c: null },
    battery: { capacity: 80, status: "discharging", power_now_uw: null },
    procs: {
      presented: {
        byCpu: [{ name: "Safari ×2", text: "13.5%" }],
        byMem: [{ name: "Safari ×2", text: "4.0%" }],
      },
      sweep_ms: 2,
    },
  };
  const next = {
    ...base,
    t_ms: 2000,
    mono_ms: 6000,
    cpu: {
      total: ticks(200, 0, 1700),
      cores: [ticks(120, 0, 780), ticks(80, 0, 920)],
      mhz: null,
      core_mhz: [null, null],
    },
    disk: { device: "disk0", sectors_read: 3048, sectors_written: 500, root_used: 100, root_total: 1000 },
    net: {
      ifaces: [{ name: "en0", rx: 510000, tx: 2000 }, { name: "lo0", rx: 9e9, tx: 9e9 }],
      virtual: ["lo0"],
      default_iface: "en0",
    },
    procs: null,
  };

  const first = M.step(M.emptyState(), base, 5000);
  assert.equal(first.skip, undefined);
  assert.equal(first.view.gpu.percentText, "n/a");
  assert.equal(first.view.gpu.na, true);
  assert.equal(first.view.cpu.tempText, "n/a");
  assert.equal(first.view.disk.tempText, "n/a");
  assert.equal(first.view.processes.byCpu[0].name, "Safari ×2");
  assert.equal(first.view.battery.percentText, "80%");

  const second = M.step(first.state, next, 6000);
  assert.equal(second.view.cpu.percentText, "11%");
  assert.equal(second.view.cpu.tempText, "n/a");
  assert.equal(second.view.disk.tempText, "n/a");
  assert.equal(second.view.disk.readText, "1.00 MB/s");
  assert.equal(second.view.net.downText, "488 KB/s");
  assert.equal(second.view.net.iface, "en0");
  assert.equal(second.view.gpu.percentText, "n/a");
  assert.ok(second.view.mem.usedText.indexOf("GB") >= 0);

  const partial = M.step(M.emptyState(), {
    t_ms: 1,
    mono_ms: 1,
    cpu: { na: true },
    mem: { na: true },
    disk: { na: true },
    net: { na: true },
    gpu: { na: true, present: false },
    temps: { na: true },
  }, 1000);
  assert.equal(partial.view.cpu.percentText, "n/a");
  assert.equal(partial.view.mem.usedText, "n/a");
  assert.equal(partial.view.disk.readText, "n/a");
  assert.equal(partial.view.disk.writeText, "n/a");
  assert.equal(partial.view.net.downText, "n/a");
  assert.equal(partial.view.gpu.percentText, "n/a");
});

test("darwin-shaped fields and the WSL badge", () => {
  assert.equal(H.sampleWsl({ wsl: true, kernel: "6.6.0" }), true);
  assert.equal(H.sampleWsl({ kernel: "5.15.153.1-microsoft-standard-WSL2" }), true);
  assert.equal(H.sampleWsl({ kernel: "6.8.0-arch1-1" }), false);
  assert.equal(H.sampleWsl({ os: "darwin", kernel: "24.5.0" }), false);

  const fleet = H.createFleet("here");
  H.applyConfig(fleet, H.parseHosts(JSON.stringify({
    hosts: [{ name: "Host B", ssh: "host-b" }, { name: "Host A", ssh: "host-a" }],
  }), false), 0);
  H.selectIndex(fleet, 1, 10);
  const gen = fleet.sessions["host-b"].generation;
  H.noteSample(fleet, "host-b", gen, { wsl: true, kernel: "5.15.0-microsoft-standard-WSL2", os: "linux" }, 20);
  const tabs = H.tabModel(fleet, 20);
  assert.equal(tabs[1].name, "Host B");
  assert.equal(tabs[1].wsl, true);
  assert.equal(tabs[1].status, "connected");
  assert.equal(tabs[2].wsl, false);
  assert.equal(tabs[0].wsl, false);

  H.setLocal(fleet, "box", true);
  assert.equal(H.tabModel(fleet)[0].wsl, true);
  assert.equal(H.tabModel(fleet)[0].name, "box");

  const wslSample = M.step(M.emptyState(), {
    t_ms: 1,
    mono_ms: 1,
    host: "host-b",
    os: "linux",
    kernel: "5.15.0-microsoft-standard-WSL2",
    wsl: true,
    cpu: { total: ticks(1, 0, 9), cores: [ticks(1, 0, 9)], mhz: 1000, core_mhz: [1000] },
    mem: { total: 1000, used: 100, available: 900, cached: 10, swapUsed: 0, swapTotal: 0 },
    disk: { device: "sda", sectors_read: 1, sectors_written: 1, root_used: 1, root_total: 2 },
    net: { ifaces: [], virtual: [], default_iface: null },
    gpu: { present: false, na: true },
    temps: { package_c: null, disk_c: null },
  }, 1000);
  assert.equal(wslSample.view.gpu.percentText, "n/a");
  assert.equal(wslSample.view.gpu.na, true);
});
