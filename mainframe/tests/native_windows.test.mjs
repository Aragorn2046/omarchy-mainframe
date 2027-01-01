import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const require = createRequire(import.meta.url);
const H = require('../lib/hosts.js');
const M = require('../lib/metrics.js');
const Live = require('../lib/live_agents.js');
const Jev = require('../lib/jev.js');
const Value = require('../lib/usage_value.js');
const Activity = require('../lib/account_activity.js');

const host = {name:'Future PC', ssh:'future', os:'windows', pending:true, user:'mainframe', port:2222,
  identity:'~/.config/mainframe/ssh/key', agentCap:2, agentAccounts:{'~/.codex':'work'}};

test('host options survive parsing and invalid values are rejected independently', () => {
  const parsed = H.parseHosts(JSON.stringify({hosts:[host]}));
  assert.deepEqual(parsed.hosts, [host]);
  for (const [field, values] of Object.entries({os:['linux', null], pending:[1, 'true', null],
    user:['-root', 'x y', '', 'a'.repeat(65), 'user\n'], port:[true, 0, 65536, 1.5, '22'],
    identity:['key', '~/../key', '/a/../key', '/bad key', '/', '/key\n']})) {
    for (const value of values) assert.equal(H.parseHosts(JSON.stringify({hosts:[{...host, [field]:value}]})).hosts.length, 0, `${field}=${value}`);
  }
  assert.deepEqual(H.sshArgv(host).slice(-12), ['-p','2222','-l','mainframe','-i','~/.config/mainframe/ssh/key','-o','IdentitiesOnly=yes','--','future','mainframe','stream']);
  assert.deepEqual(H.sshArgv('future').slice(-7), ['--','future','exec','python3','-u','-','--remote']);
  assert.equal(H.sshArgv('future', {port:0}), null);
  assert.equal(H.validAlias('alias\n'), false);
  const special = H.createFleet('Local');
  H.setActivated(special, {});
  H.applyConfig(special, {hosts:[{name:'Special',ssh:'constructor',pending:true}]}, 1);
  assert.equal(H.tabModel(special)[1].status, 'pending');
  assert.deepEqual(H.parseHosts(JSON.stringify({hosts:[{name:'PC',ssh:'one'}, {name:'pc',ssh:'two'}]})).hosts,
    [{name:'PC',ssh:'one'}, {name:'pc',ssh:'two'}]);
});

test('JavaScript and Python skip the same invalid host entries', () => {
  const entries = [{name:'Same',ssh:'first'}, {name:'same',ssh:'second'},
    {name:'Broken',ssh:'retry',port:0}, {name:'Fixed',ssh:'retry',port:22.0},
    {name:'Bad',ssh:'-x'}, {name:'No',ssh:'good',pending:1},
    {name:'😀'.repeat(13),ssh:'long'}, {name:'Okay',ssh:'third',agentCap:2.0},
    {name:'Bad map',ssh:'fourth',agentAccounts:{'/home/a':'bad\n'}}, null,
    {name:'Hub',ssh:'hub'}, {name:'Atlas',ssh:'atlas',os:'windows',via:'hub'},
    {name:'Desk',ssh:'desk',os:'windows',share:true},
    {name:'Wrong hub',ssh:'wrong-hub',os:'windows',via:'atlas'},
    {name:'Direct',ssh:'wrong-hub',os:'windows'},
    {name:'Both routes',ssh:'both',os:'windows',share:true,via:'hub'}];
  const input = JSON.stringify({hosts:entries});
  const result = spawnSync('python3', ['-c',
    'import importlib.util,json,sys; s=importlib.util.spec_from_file_location("cfg",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); p,raw,n=m.parsed_hosts(json.loads(sys.argv[2])); print(json.dumps({"aliases":[h["ssh"] for h in p["hosts"]],"dropped":n}))',
    fileURLToPath(new URL('../config_manager.py', import.meta.url)), input], {encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe']});
  assert.equal(result.status, 0, result.stderr);
  const python = JSON.parse(result.stdout), js = H.parseHosts(input);
  assert.deepEqual(python.aliases, js.hosts.map(item => item.ssh));
  assert.equal(python.dropped, entries.length - js.hosts.length);
  assert.match(js.warning, /invalid host entries/);
});

test('pending state stays neutral until a valid sample, then survives reload', () => {
  const fleet = H.createFleet('Local');
  H.applyConfig(fleet, {hosts:[host]}, 1000);
  H.selectIndex(fleet, 1, 1000);
  const session = fleet.sessions.future, generation = session.generation;
  H.noteStderr(fleet, 'future', 'permission denied');
  assert.equal(session.error, 'permission denied');
  assert.equal(H.noteSample(fleet, 'future', generation, {os:'windows'}, 1100), false);
  H.noteExit(fleet, 'future', generation, 1, 'permission denied', 1200);
  assert.equal(session.retryAt, 121200);
  assert.equal(H.tabModel(fleet)[1].status, 'pending');
  assert.equal(H.reachMessage(fleet).title, 'Future PC is not set up yet');
  assert.equal(H.overviewRows(fleet, null, {})[1].pending, true);
  H.selectIndex(fleet, 0, 1300);
  H.selectIndex(fleet, 1, 1400);
  assert.equal(session.generation, generation);
  H.tick(fleet, 121200);
  const valid = {t_ms:121300, os:'windows', cpu:{total:{user:1,system:2,idle:3}}, mem:{total:1024}};
  for (const sample of [null, {}, {cpu:{}}, {mem:{}}, {t_ms:1,cpu:{na:true},mem:{na:true}},
    {t_ms:'1',cpu:{total:{user:1,system:2,idle:3}}}, {t_ms:1,cpu:{na:true},mem:{total:0}},
    {t_ms:1,cpu:{total:{na:true,user:1,system:2,idle:3}}},
    {t_ms:1,cpu:{total:{user:'1',system:2,idle:3}}},
    {t_ms:1,cpu:{total:{user:1.5,system:2,idle:3}}}, {t_ms:1,mem:{total:'1024'}}]) {
    assert.equal(H.noteSample(fleet, 'future', session.generation, sample, 121300), false);
    assert.equal(H.tabModel(fleet)[1].status, 'pending');
    assert.equal(fleet.activated.future, undefined);
  }
  const beforeValid = H.createFleet('Local');
  H.setActivated(beforeValid, fleet.activated);
  H.applyConfig(beforeValid, {hosts:[host]}, 121301);
  assert.equal(H.tabModel(beforeValid)[1].status, 'pending');
  assert.equal(H.noteSample(fleet, 'future', session.generation, valid, 121300), true);
  assert.equal(H.tabModel(fleet, 121300)[1].status, 'connected');
  assert.equal(H.tabModel(fleet)[1].os, 'Windows');
  assert.equal(H.sampleWsl({os:'windows', kernel:'Microsoft'}), false);
  const restarted = H.createFleet('Local');
  H.setActivated(restarted, {future:{os:'windows',at:121300}});
  H.applyConfig(restarted, {hosts:[host]}, 200000);
  H.selectIndex(restarted, 1, 200000);
  H.noteExit(restarted, 'future', restarted.sessions.future.generation, 1, '', 200100);
  assert.equal(restarted.sessions.future.retryAt, 230100);
  assert.equal(H.tabModel(restarted)[1].status, 'unreachable');
});

test('activation follows the configured alias and OS across changes', () => {
  const fleet = H.createFleet('Local');
  H.setActivated(fleet, {future:{os:'windows',at:10}});
  H.applyConfig(fleet, {hosts:[host]}, 11);
  assert.equal(fleet.sessions.future.activated, true);
  H.applyConfig(fleet, {hosts:[{...host, os:undefined}]}, 12);
  assert.equal(H.tabModel(fleet)[1].status, 'pending');
  assert.equal(fleet.activated.future, undefined);
  H.applyConfig(fleet, {hosts:[]}, 13);
  H.applyConfig(fleet, {hosts:[host]}, 14);
  assert.equal(H.tabModel(fleet)[1].status, 'pending');
  const mismatch = H.createFleet('Local');
  H.setActivated(mismatch, {future:{os:'linux',at:10}});
  H.applyConfig(mismatch, {hosts:[host]}, 11);
  assert.equal(H.tabModel(mismatch)[1].status, 'pending');
});

test('activation failure uses the overview status without changing the configured name', () => {
  const fleet = H.createFleet('Local'); H.applyConfig(fleet, {hosts:[host]}, 1);
  const row = H.overviewRows(fleet, null, {}, {future:true})[1];
  assert.equal(row.name, 'Future PC'); assert.equal(row.statusText, 'could not save activation');
  assert.equal(fleet.hosts[0].name, 'Future PC');
});

test('changing SSH options restarts an active session with the new options', () => {
  const fleet = H.createFleet('Local');
  H.applyConfig(fleet, {hosts:[{name:'PC',ssh:'pc',port:22}]}, 1);
  H.selectIndex(fleet, 1, 2);
  const previous = fleet.sessions.pc.generation;
  H.applyConfig(fleet, {hosts:[{name:'PC',ssh:'pc',port:2222}]}, 3);
  assert.equal(fleet.sessions.pc.generation, previous + 1);
  assert.equal(H.desired(fleet)[0].host.port, 2222);
  H.noteSample(fleet, 'pc', fleet.sessions.pc.generation, {os:'linux',wsl:true}, 4);
  H.applyConfig(fleet, {hosts:[{name:'PC',ssh:'pc',port:2222,os:'windows'}]}, 5);
  assert.equal(H.tabModel(fleet)[1].wsl, false);
  assert.equal(H.overviewRows(fleet, null, {})[1].badge, 'Windows');
});

test('a pending connection stops when its tab and overview are closed', () => {
  const fleet = H.createFleet('Local');
  H.applyConfig(fleet, {hosts:[host]}, 1);
  H.selectIndex(fleet, 1, 2);
  assert.equal(H.desired(fleet).length, 1);
  H.selectIndex(fleet, 0, 3);
  assert.equal(H.desired(fleet).length, 0);
  H.setOverview(fleet, true, 4);
  assert.equal(H.desired(fleet).length, 1);
  H.setOverview(fleet, false, 5);
  assert.equal(H.desired(fleet).length, 0);
});

test('pending and unsupported hosts are excluded from agent and Jev splits', () => {
  const hosts = [{name:'Pending',ssh:'p',pending:true}, {name:'Windows',ssh:'w',os:'windows'},
    {name:'Unsupported',ssh:'u'}, {name:'Online',ssh:'ok'}];
  const sessions = {p:{activated:false}, w:{}, u:{agentsSupported:false}, ok:{phase:'connected',generation:1}};
  const remote = {u:{live:{supported:false}}, ok:{generation:1,receivedMs:10,live:{supported:true,sessions:[]}}};
  const entries = Live.buildEntries(hosts, sessions, [], {}, null, remote, false);
  assert.deepEqual(entries.map(row => row.host), ['this machine','Online']);
  assert.equal(Live.summarize(entries, [], 10).hostsTotal, 2);
  assert.deepEqual(Jev.entriesFor('Local', null, hosts, {}, {sessions,remoteLive:remote}).map(row => row.name), ['Local','Online']);
  assert.deepEqual(Live.buildEntries([], {}, [], {}, {live:{supported:false}}, {}, false), []);
  assert.deepEqual(Jev.entriesFor('Local', null, [], {}, {localLive:{live:{supported:false}}}), []);
  assert.deepEqual(Activity.entriesFor('Local', null, hosts, {}, sessions, {}).map(row => row.host), ['Local','Unsupported','Online']);
});

test('cached usage is used when a host has no report in its current session', () => {
  const date = '2026-12-10', now = Date.parse('2026-12-12T12:00:00Z');
  const account = 'codex:id:aaaaaaaaaaaaaaaa';
  const usage = {scanned_at:'2026-12-10T12:00:00Z', days:{[date]:{'codex/model':{input:1000000}}},
    accounts:{'2026-12-10T12':{[account]:{input:25}}}};
  const hosts = [{name:'Away',ssh:'a'}, {name:'Waiting',ssh:'p',pending:true}];
  const sessions = {a:{phase:'unreachable',generation:2}, p:{activated:false}};
  const remote = {a:{generation:1,usage:{days:{}}}}, cache = {a:{at:now,usage}};
  const entries = Value.entriesFor(null, hosts, sessions, remote, cache, now);
  assert.equal(entries.length, 2);
  assert.equal(entries[1].cached, true);
  assert.equal(entries[1].status, 'offline');
  const prices = {codex:{models:{model:{input:1,cached_input:1,output:1}}}};
  const before = Value.calculate(Value.entriesFor(null, hosts, sessions, remote, {}, now), prices, now);
  const after = Value.calculate(entries, prices, now);
  assert.equal(before.hosts[1].status, 'offline');
  assert.equal(after.hosts[1].status, before.hosts[1].status);
  assert.equal(after.partial, before.partial); assert.equal(after.excluded, before.excluded - 1);
  assert.equal(after.stale, true); assert.equal(after.totals.seven, 1);
  assert.equal(Value.calculate([entries[1]], prices, now).partial, true);
  assert.equal(Value.entriesFor(null, [{name:'Renamed',ssh:'a'}], sessions, remote, cache, now)[1].usage, usage);
  assert.equal(Value.calculate(entries, prices, now + 8 * 86400000).totals.seven, 0);
  assert.equal(Value.entriesFor(null, hosts, sessions, remote, cache, now + 8 * 86400000 + 1)[1].usage, null);
  const accountEntries = Activity.entriesFor('Local', null, hosts, remote, sessions, cache, now);
  assert.equal(accountEntries[1].usage, usage);
  assert.equal(accountEntries.length, 2);
  const cards = [{provider:'codex',name:'Account',accountKeys:[account]}];
  assert.equal(Activity.build(accountEntries, cards, now).cards[0].total, 25);
  assert.equal(Activity.build(accountEntries, cards, now).scope.partial, true);
  assert.equal(Activity.entriesFor('Local', null, hosts, remote, sessions, cache, now + 8 * 86400000 + 1)[1].usage, null);
  assert.equal(Activity.build(accountEntries, cards, now + 15 * 86400000).cards[0], undefined);
});

test('pending host activates on a valid envelope with memory while CPU is unavailable', () => {
  for (const sample of [
    {t_ms:1, cpu:{na:true}, mem:{total:1024,used:512,available:512}},
    {t_ms:1, cpu:{total:{user:1,system:2,idle:3}}, mem:{na:true}}
  ]) {
    const fleet = H.createFleet('Local'); H.applyConfig(fleet, {hosts:[host]}, 1); H.selectIndex(fleet, 1, 2);
    assert.equal(H.noteSample(fleet, 'future', fleet.sessions.future.generation, sample, 3), true);
    const view = M.step(M.emptyState(), sample, 1000).view;
    assert.equal(H.tabModel(fleet, 3)[1].status, 'connected');
    if (sample.cpu.na) { assert.equal(view.cpu.percentText, 'n/a'); assert.notEqual(view.mem.usedText, 'n/a'); }
    else assert.equal(view.mem.usedText, 'n/a');
  }
  const fleet = H.createFleet('Local'); H.applyConfig(fleet, {hosts:[host]}, 1); H.selectIndex(fleet, 1, 2);
  let state = M.emptyState();
  for (const [index, t] of [1000,2000].entries()) {
    const sample = {t_ms:t,cpu:{na:true},mem:{total:1024,used:512,available:512}};
    assert.equal(H.noteSample(fleet, 'future', fleet.sessions.future.generation, sample, t), true);
    const next = M.step(state, sample, t); state = next.state;
    assert.equal(next.view.cpu.percentText, 'n/a'); assert.equal(fleet.sessions.future.activated, true, String(index));
  }
});

test('pending diagnosis appears after three failures and stays neutral', () => {
  const fleet = H.createFleet('Local'); H.applyConfig(fleet, {hosts:[host]}, 1); H.selectIndex(fleet, 1, 2);
  const session = fleet.sessions.future;
  for (let attempt = 1; attempt <= 3; attempt++) {
    H.noteStderr(fleet, 'future', 'host key\nverification failed');
    H.noteExit(fleet, 'future', session.generation, 1, '', attempt * 10);
    const detail = H.reachMessage(fleet).detail;
    if (attempt < 3) assert.equal(detail, 'Mainframe will show it as soon as it answers over SSH.');
    else assert.equal(detail, 'last try: host key verification failed');
    assert.equal(H.overviewRows(fleet, null, {})[1].detail, detail);
    assert.equal(H.tabModel(fleet)[1].status, 'pending');
    H.tick(fleet, session.retryAt);
  }
  assert.equal(H.noteSample(fleet, 'future', session.generation, {t_ms:1,mem:{total:1}}, 999999), true);
  assert.equal(session.failures, 0);
});

test('Windows cache remains history without affecting counts or partial flags', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  const account = 'codex:id:aaaaaaaaaaaaaaaa';
  const usage = {scanned_at:'2026-12-12T12:00:00Z', days:{'2026-12-12':{'codex/model':{input:1000000}}}, accounts:{'2026-12-12T12':{[account]:{input:25}}}};
  const local = {scanned_at:usage.scanned_at, days:{}, accounts:{}};
  const hosts = [{name:'Windows',ssh:'win',os:'windows',pending:true}];
  const sessions = {win:{activated:true,phase:'connected',generation:1}};
  const report = {win:{generation:1,usage}}, prices = {codex:{models:{model:{input:1,cached_input:1,output:1}}}};
  assert.equal(Value.entriesFor(local, hosts, sessions, report, {}, now).length, 1);
  assert.equal(Activity.entriesFor('Local', local, hosts, report, sessions, {}, now).length, 1);
  const cache = {win:{at:now,usage}}, entries = Value.entriesFor(local, hosts, sessions, report, cache, now);
  const previousLinux = Value.entriesFor(local, [{name:'Windows',ssh:'win'}], sessions, {}, cache, now);
  assert.equal(previousLinux[1].cached, true); assert.equal(previousLinux[1].historyOnly, undefined);
  const value = Value.calculate(entries, prices, now);
  assert.equal(value.totals.today, 1); assert.equal(value.excluded, 0); assert.equal(value.partial, false);
  assert.match(value.hosts[1].status, /^history · \$1\.00/);
  const activity = Activity.build(Activity.entriesFor('Local', local, hosts, report, sessions, cache, now), [{provider:'codex',name:'A',accountKeys:[account]}], now);
  assert.equal(activity.cards[0].total, 25); assert.deepEqual(activity.scope.reported, ['Local']);
  assert.deepEqual(activity.scope.missing, []); assert.equal(activity.scope.partial, false);
  assert.equal(Value.entriesFor(local, hosts, sessions, report, cache, now + 31 * 86400000).length, 2);
  assert.equal(Value.entriesFor(local, hosts, sessions, report, cache, now + 31 * 86400000 + 1).length, 1);
  sessions.win.activated = false;
  assert.equal(Value.entriesFor(local, hosts, sessions, report, cache, now)[1].historyOnly, true);
  assert.equal(Activity.entriesFor('Local', local, hosts, report, sessions, cache, now)[1].historyOnly, true);
});

test('two real Windows samples follow the remote parsing and rendering contract', () => {
  const lines = readFileSync(new URL('./fixtures/windows-real-2samples.jsonl', import.meta.url), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const fleet = H.createFleet('Local'); H.applyConfig(fleet, {hosts:[host]}, 1); H.selectIndex(fleet, 1, 2);
  const session = fleet.sessions.future; let state = M.emptyState(), view;
  const samples = lines.map(H.parseSampleLine);
  for (const sample of samples) {
    assert.ok(sample); assert.equal(H.noteSample(fleet, 'future', session.generation, sample, sample.t_ms), true);
    const next = M.step(state, sample, sample.t_ms); assert.notEqual(next.skip, true); state = next.state; view = next.view;
  }
  assert.equal(session.activated, true);
  const [a,b] = samples.map(sample => sample.cpu.total);
  const expected = 100 * ((b.user-a.user) + (b.system-a.system)) / ((b.user-a.user) + (b.system-a.system) + (b.idle-a.idle));
  assert.ok(Math.abs(view.cpu.percent - expected) < 1e-8);
  assert.match(view.mem.usedText, /GB/); assert.match(view.gpu.vramText, /VRAM/);
  assert.equal(view.filesystems.length, 3); assert.equal(view.net.iface, 'Ethernet');
  assert.match(view.net.downText, /\/s/); assert.ok(view.processes.byCpu.length); assert.match(view.uptimeText, /^up /);
  const remote = {future:{generation:session.generation,live:samples[1].agents_live}};
  assert.deepEqual(Live.buildEntries([host], fleet.sessions, [], {}, null, remote, false).map(e => e.host), ['this machine']);
  assert.equal(Value.entriesFor(null, [host], fleet.sessions, {}, {}, samples[1].t_ms).length, 1);
  assert.equal(Activity.entriesFor('Local', null, [host], {}, fleet.sessions, {}, samples[1].t_ms).length, 1);
});

test('Windows metrics show native GPU, uptime, memory and no WSL split', () => {
  const ticks = {user:1,nice:0,system:1,idle:98,iowait:0,irq:0,softirq:0,steal:0,guest:0,guestNice:0};
  const sample = {os:'windows', uptime_s:273600, cpu:{total:ticks,cores:Array(16).fill(ticks),mhz:4700},
    mem:{total:128 * 1024**3,used:64 * 1024**3,available:64 * 1024**3,cached:0,swapTotal:0,swapUsed:0},
    gpu:{present:true,busy_pct:3,vram_used:6 * 1024**3,vram_total:32 * 1024**3,temp_c:40},
    temps:{package_c:null,disk_c:null}, wsl:true};
  const view = M.step(M.emptyState(), sample, 1000).view;
  assert.equal(view.osBadge, 'Windows'); assert.equal(view.uptimeText, 'up 3d 4h');
  assert.equal(view.cpu.cores.length, 16); assert.equal(view.cpu.tempText, 'n/a');
  assert.match(view.mem.usedText, /128 GB/); assert.equal(view.mem.wslText, undefined);
  assert.equal(view.cpu.windowsText, undefined); assert.equal(view.gpu.vramText, 'VRAM 6.0 / 32.0 GB');
  assert.equal(view.gpu.tempText, '40°C'); assert.equal(view.gpu.percentText, '3%');
  const generic = M.step(M.emptyState(), {os:'linux',gpu:{temp_c:44,vram_total:4*1024**3,vram_used:1024**3}}, 1000).view;
  assert.equal(generic.gpu.tempText, '44°C'); assert.equal(generic.gpu.vramText, 'VRAM 1.0 / 4.0 GB');
  assert.equal(M.formatUptime(18720), 'up 5h 12m'); assert.equal(M.formatUptime(840), 'up 14m');
  assert.equal(M.formatUptime(null), '');
});
