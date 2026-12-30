import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import Agents from '../lib/agents.js';
import Arrange from '../lib/arrange.js';
import Warnings from '../lib/warnings.js';

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

const {cases} = JSON.parse(readFileSync(new URL('./fixtures/warn-cases.json', import.meta.url), 'utf8'));
for (const {name, steps} of cases) {
  test(name, () => {
    let memory;
    for (const [index, step] of steps.entries()) {
      const result = Warnings.evaluate(deepFreeze(step.input), deepFreeze(memory), step.now);
      assert.deepEqual(result.warnings, step.warnings, `step ${index + 1}`);
      memory = JSON.parse(JSON.stringify(result.memory));
    }
  });
}

const hour = 3600000;
const minute = 60000;
const now = new Date(2026, 0, 9, 15).getTime();
const since = new Date(2026, 0, 9, 14, 20).getTime();
const weekly = {account:'example', name:'Example', label:'Weekly', window_hours:168, percent:100,
  resets_at:now + 100 * hour, full_at:null, fresh:true, cardIds:['example']};
const weeklyKey = JSON.stringify([weekly.account, weekly.label]);

test('warning lines use local time and whole units', () => {
  const full = new Date(2026, 0, 11, 8, 3).getTime();
  const host = {kind:'host', since};
  const disk = {kind:'disk', since, drive:'/', free:41.9e9};
  const limit = {kind:'limit', since, full_at:full, resets_at:full + 78 * hour, percent:81};
  assert.deepEqual(Warnings.line(host, now), {text:'does not answer', since:'since 14:20'});
  assert.deepEqual(Warnings.line(disk, now), {text:'41 GB free on /', since:'since 14:20'});
  assert.deepEqual(Warnings.line(limit, now), {text:'runs out Sun 08:03, 3 days before its reset', since:'since 14:20'});
  assert.equal(Warnings.line({...limit, resets_at:full + 47.9 * hour}, now).text,
    'runs out Sun 08:03, 47 hours before its reset');
  assert.equal(Warnings.line({...limit, percent:100, full_at:null, resets_at:new Date(2026, 0, 14, 2, 47).getTime()}, now).text,
    'is full until Wed 02:47');
  assert.equal(Warnings.line({...limit, full_at:null}, now).text, 'is close to its limit');
});

test('a stale reading pauses both qualification and recovery', () => {
  const limit = {account:'example', name:'Example', label:'Weekly', window_hours:168, percent:100, resets_at:now + 20 * hour, full_at:null};
  let memory;
  function read(hours, fresh, percent) {
    const result = Warnings.evaluate({hosts:[], limits:[{...limit, fresh, percent}]}, memory, now + hours * hour);
    memory = JSON.parse(JSON.stringify(result.memory));
    return result.warnings;
  }
  assert.equal(read(0, true, 100).length, 0);
  assert.equal(read(0.5, true, 100).length, 0);
  assert.equal(read(1, false, 100).length, 0);
  assert.equal(read(2, true, 100).length, 0);
  assert.equal(read(2.5, true, 100)[0].since, now);
  assert.equal(read(3, true, 1).length, 1);
  assert.equal(read(3.5, true, 1).length, 1);
  assert.equal(read(4, false, 1).length, 1);
  assert.equal(read(5, true, 1).length, 1);
  assert.equal(read(5.5, true, 1).length, 0);
  assert.deepEqual(memory, {disks:{}, limits:{}});
});

test('a shifted reset preserves a warning across the previous reset time', () => {
  const limit = {account:'example', name:'Example', label:'Weekly', window_hours:168, percent:100,
    resets_at:now + 20 * hour, full_at:null, fresh:true};
  const read = (memory, time, changes) => Warnings.evaluate({hosts:[], limits:[{...limit, ...changes}]}, memory, time);
  const first = read(null, now, {});
  const shown = read(first.memory, now + hour, {});
  const shifted = read(shown.memory, limit.resets_at + 1, {resets_at:limit.resets_at + 60000});
  assert.equal(shifted.warnings[0].id, shown.warnings[0].id);
  const stale = read(shifted.memory, limit.resets_at + 3, {resets_at:limit.resets_at + 24 * hour, fresh:false});
  assert.deepEqual(stale.warnings, shifted.warnings);
  const rolledOver = read(stale.memory, shifted.warnings[0].resets_at, {resets_at:limit.resets_at + 24 * hour, fresh:false});
  assert.deepEqual(rolledOver.warnings, []);
  assert.deepEqual(rolledOver.memory.limits, {});
});

test('limit IDs round up and compare changes with the latest remembered reset', () => {
  const firstReset = weekly.resets_at + 45 * minute;
  const read = (memory, time, reset) => Warnings.evaluate({limits:[{...weekly, resets_at:reset}]}, memory, time);
  const pending = read(null, now, firstReset);
  const shown = read(pending.memory, now + hour, firstReset + 11 * hour);
  const shifted = read(shown.memory, now + 2 * hour, firstReset + 22 * hour);
  assert.equal(shifted.warnings[0].id, `limit:example:Weekly:${weekly.resets_at + hour}`);
  assert.equal(shifted.warnings[0].id, shown.warnings[0].id);
  assert.deepEqual(read(shifted.memory, now + 3 * hour, firstReset + 35 * hour).warnings, []);
});

test('disk warning survives an empty or offline reading until the host is removed', () => {
  const drive = {label:'/', total:64e9, free:41e9};
  const host = {id:'acorn', name:'Acorn', always_on:false, answering:true, last_seen:now, drives:[drive]};
  const first = Warnings.evaluate({hosts:[host], limits:[]}, null, now);
  for (const reading of [{...host, drives:[]}, {...host, answering:false, drives:[{...drive, free:61e9}]}]) {
    assert.deepEqual(Warnings.evaluate({hosts:[reading], limits:[]}, first.memory, now + hour).warnings, first.warnings);
  }
  const gone = Warnings.evaluate({hosts:[], limits:[]}, first.memory, now + hour);
  assert.deepEqual(gone.memory, {disks:{}, limits:{}});
});

test('warnings sort before the cap and damaged memory is discarded', () => {
  const hosts = Array.from({length:22}, (_, index) => ({id:`x${String(index).padStart(2, '0')}`,
    name:'Example', always_on:true, answering:false, last_seen:since, drives:[]}));
  hosts[21].last_seen = since - 1;
  const damaged = {disks:{':x00':{invalid:{since, free:100}}}, limits:{}};
  const input = {hosts:hosts.reverse(), limits:[]};
  const result = Warnings.evaluate(input, damaged, now);
  assert.equal(result.warnings.length, 20);
  assert.equal(result.warnings[0].id, `host:x21:${since - 1}`);
  assert.equal(result.warnings[1].id, `host:x00:${since}`);
  assert.equal(result.warnings[19].id, `host:x18:${since}`);
  assert.deepEqual(result.memory, {disks:{}, limits:{}});
});

test('out-of-range values discard the whole saved memory', () => {
  const host = {id:'acorn', name:'Acorn', answering:true, drives:[{label:'/', total:80e9, free:40e9}]};
  const first = Warnings.evaluate({hosts:[host], limits:[weekly]}, null, now).memory;
  const input = {hosts:[{...host, answering:false}], limits:[]};
  assert.equal(Warnings.evaluate(input, first, now).warnings.length, 1);
  const cases = [
    [['disks', ':acorn', ':/', 'free'], [-1, 60e9]],
    [['disks', ':acorn', ':/', 'since'], [0, now + 1]],
    [['limits', weeklyKey, 'since'], [0, now + 1]],
    [['limits', weeklyKey, 'firstReset'], [0]],
    [['limits', weeklyKey, 'reset'], [0, 1e100]],
    [['limits', weeklyKey, 'full'], [0, weekly.resets_at + 1]],
    [['limits', weeklyKey, 'percent'], [-1, 100.1]],
    [['limits', weeklyKey, 'pending', 'elapsed'], [-1, hour + 1]],
    [['limits', weeklyKey, 'pending', 'checked'], [0, now + 1]],
  ];
  for (const [path, values] of cases) for (const value of values) {
    const invalid = structuredClone(first);
    path.slice(0, -1).reduce((parent, key) => parent[key], invalid)[path.at(-1)] = value;
    assert.deepEqual(Warnings.evaluate(input, invalid, now).memory, {disks:{}, limits:{}}, path.join('.'));
  }
});

test('visible cards share one warning per account limit and an absent reading goes stale', () => {
  const resetsAt = new Date(now + 4 * 24 * hour).toISOString();
  const reports = [
    {id:'example', provider:'claude', name:'Example', limitsFetchedAt:now - hour,
      accountKeys:['claude:id:1111111111111111','claude:email:2222222222222222'],
      limits:[{label:'Weekly', title:'This week', percent:95, resetsAt}]},
    {id:'work', provider:'claude', name:'Work', limitsFetchedAt:now,
      accountKeys:['claude:email:2222222222222222'], limits:[{label:'Weekly', percent:70, resetsAt,
        history:[[(now - 3 * hour) / 1000, 67], [now / 1000, 70]]}]}
  ];
  const cards = Agents.fold(reports.map(report => Agents.parse(JSON.stringify(report), report.id, now, report.id)));
  const items = Agents.arrangeItems(Agents.sections(cards));
  const work = items.find(item => item.name === 'Work');
  const cardIds = items.filter(item => item.card).map(item => item.id);
  const read = hidden => Agents.warningLimits(items, Agents.layers(Arrange.visible(items, {hidden})).cards, now);
  const limits = read([]);
  assert.equal(limits.length, 1);
  assert.equal(limits[0].account, 'claude:id:1111111111111111');
  assert.equal(limits[0].percent, 70);
  assert.equal(limits[0].full_at, now + 30 * hour);
  assert.deepEqual(limits[0].cardIds, cardIds);
  const visible = read(work.ids);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].percent, 95);
  assert.deepEqual(read(cardIds), []);

  const first = Warnings.evaluate({limits}, null, now);
  const absent = Warnings.evaluate({limits:[]}, first.memory, now + hour);
  assert.deepEqual(absent.warnings, []);
  const back = Warnings.evaluate({limits}, absent.memory, now + 2 * hour);
  assert.deepEqual(back.warnings, []);
  const shown = Warnings.evaluate({limits}, back.memory, now + 3 * hour);
  assert.equal(shown.warnings.length, 1);
  const saved = JSON.parse(JSON.stringify(shown.memory));
  const remaining = items.filter(item => !item.card || item === work);
  const migrated = Agents.warningLimits(remaining, [work], now);
  assert.equal(migrated[0].account, 'claude:email:2222222222222222');
  const moved = Warnings.evaluate({limits:migrated}, saved, now + 4 * hour);
  assert.deepEqual(moved.warnings.map(row => row.since), [back.memory.limits[JSON.stringify([limits[0].account, 'Weekly'])].since]);
  assert.deepEqual(Object.keys(moved.memory.limits), [JSON.stringify([migrated[0].account, 'Weekly'])]);
  assert.deepEqual(Warnings.evaluate({limits:[], hidden:work.ids}, saved, now + 4 * hour).warnings, shown.warnings);
  assert.deepEqual(Warnings.evaluate({limits:[], hidden:cardIds}, saved, now + 4 * hour).warnings, []);
  assert.deepEqual(Warnings.evaluate({limits:[]}, saved, Date.parse(resetsAt)).warnings, []);
});

test('readings competing for the same saved limit use the freshest one in either order', () => {
  const first = Warnings.evaluate({limits:[weekly]}, null, now);
  const shown = Warnings.evaluate({limits:[weekly]}, first.memory, now + hour);
  const newer = {...weekly, account:'other-key', at:now + hour, percent:70, full_at:now + 2 * hour};
  const older = {...weekly, at:now};
  for (const limits of [[newer, older], [older, newer]]) {
    const {warnings, memory} = Warnings.evaluate({limits}, deepFreeze(shown.memory), now + hour);
    assert.deepEqual(warnings.map(row => [row.percent, row.since]), [[70, now]]);
    assert.deepEqual(Object.keys(memory.limits), [JSON.stringify([newer.account, newer.label])]);
  }
});

test('missing cards expire after an hour of watching and hiding every card ends a warning at once', () => {
  const first = Warnings.evaluate({limits:[weekly]}, null, now);
  const shown = Warnings.evaluate({limits:[weekly]}, first.memory, now + hour);
  const then = now + 2 * hour;
  const read = (memory, at, input = {}) => Warnings.evaluate({cardIds:[], ...input}, memory, at);
  assert.deepEqual(read(shown.memory, then, {hidden:weekly.cardIds}).warnings, []);
  const present = read(shown.memory, then, {cardIds:weekly.cardIds});
  assert.deepEqual(present.warnings, shown.warnings);
  const absent = read(present.memory, then);
  const halfway = read(absent.memory, then + hour / 2);
  const afterGap = read(halfway.memory, then + 4 * hour, {watching:false});
  assert.deepEqual(afterGap.warnings, shown.warnings);
  assert.equal(read(afterGap.memory, then + 4.5 * hour - 1).warnings.length, 1);
  assert.deepEqual(read(afterGap.memory, then + 4.5 * hour).memory.limits, {});
});

const shell = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
const warningFunctions = ['warningDrives', 'evaluateWarnings', 'pumpState', 'stateFinished', 'copyMap'].map(name =>
  shell.match(new RegExp('  function ' + name + '\\([^]*?\\n  \\}'))[0]).join('\n');
const acorn = 'ssh:["acorn","",0]';
const hostWarning = {id:`host:${acorn}:${since}`, kind:'host', subject:'Acorn', since};
const twoMinutes = 120000;

function warningShell(session, overrides = {}) {
  let time = now;
  const context = {Warnings, Agents, Date:{now:() => time}, settingsLoaded:true,
    Qt:{callLater() {}}, Quickshell:{shellDir:'/example'}, console:{warn() {}}, finishShutdown() {},
    settingsData:{}, hostStateReady:false, savedWarnings:'{}', stateWriter:{running:false}, stateTask:null,
    stateAttempts:{}, stateRevision:0, stateShutdownExpired:false, pruneUsageNeeded:false,
    pendingInvalidations:{}, pendingActivations:{}, dirtyUsage:{},
    quitting:false, collectorUp:true, localSilent:false, lastLineMs:now, localView:{filesystems:[]},
    fleet:{overview:true, localName:'Local', hosts:[{ssh:'acorn', name:'Acorn', always_on:true}],
      sessions:{acorn:session}},
    agentsLoaded:true, agentsView:{arrangeItems:[], arranged:{cards:[]}, arrangement:{hidden:[]}}, remoteBuckets:{},
    warningRows:[], warningState:{}, hostWarningWatches:{}, warningCheckedAt:null, warningUrgent:false, ...overrides};
  const start = shell.match(/property double warningWrittenAt: (.*)/)[1];
  runInNewContext(`var warningWrittenAt = ${start};\n${warningFunctions}`, context);
  return {context, read(at = now) {
    time = at;
    context.evaluateWarnings();
    return context.warningRows;
  }, pump(at = now) {
    time = at;
    context.pumpState();
    return context.stateTask;
  }, finish(at, ok) {
    time = at;
    context.stateWriter.running = false;
    context.stateResult = {ok};
    context.stateFinished(ok ? 0 : 1);
  }};
}

function expectQuiet(run, start, end) {
  for (let at = start; at < end; at += 1000) assert.deepEqual(run.read(at), [], `at ${at}`);
  assert.deepEqual(run.read(end - 1), []);
}

function watch(run, from, to) {
  for (let at = from; at < to; at += 30000) run.read(at);
  return run.read(to);
}

function subscription(at, percent = 100, ready = true) {
  const report = {id:'sample', provider:'claude', billing:'subscription', name:'Sample', limitsFetchedAt:at, ready,
    limits:[{label:'Weekly', percent, resetsAt:new Date(weekly.resets_at).toISOString()}]};
  const cards = [Agents.parse(JSON.stringify(report), 'sample', at, 'sample')];
  const items = Agents.arrangeItems(Agents.sections(cards));
  return {arrangeItems:items, arranged:Agents.layers(items), arrangement:{hidden:[]}};
}

function pending(run) {
  return Object.values(run.context.warningState.engine.limits)[0].pending;
}

test('the first limit check after start or a 30-second gap pauses watch time', () => {
  const run = warningShell(null, {agentsView:subscription(now)});
  assert.deepEqual(run.read(), []);
  assert.equal(run.context.warningState.engine, undefined);
  assert.deepEqual(watch(run, now + 1000, now + 31 * minute + 1000), []);
  assert.equal(pending(run).elapsed, 31 * minute);
  const resumed = now + 32 * minute + 1000;
  assert.deepEqual(run.read(resumed), []);
  assert.deepEqual(pending(run), {elapsed:31 * minute, checked:null});
  assert.deepEqual(watch(run, resumed + 1000, resumed + 29 * minute + 999), []);
  assert.equal(run.read(resumed + 29 * minute + 1000).length, 1);
});

test('gaps over 30 minutes reset both qualification and recovery, including after a restart', () => {
  for (const shown of [false, true]) {
    const agentsView = subscription(now, shown ? 0 : 100);
    const run = warningShell(null, {agentsView});
    if (shown) {
      const before = Warnings.evaluate({limits:Agents.warningLimits([], subscription(now - hour).arranged.cards, now - hour)},
        null, now - hour);
      const ready = Warnings.evaluate({limits:Agents.warningLimits([], subscription(now).arranged.cards, now)}, before.memory, now);
      run.context.warningState = {engine:ready.memory, checkedAt:now};
    }
    watch(run, now, now + 20 * minute);
    const saved = structuredClone(run.context.warningState);
    const at = now + 50 * minute;
    for (const [restart, gap] of [[true, 0], [true, 1], [false, 1]]) {
      const resumed = restart ? warningShell(null, {agentsView, warningState:structuredClone(saved)}) : run;
      assert.equal(resumed.read(at + gap).length, Number(shown));
      assert.deepEqual(pending(resumed), {elapsed:gap === 0 ? 20 * minute - 30000 : 0, checked:null});
    }
  }
});

test('a saved reading only warns after two minutes of watching from startup', () => {
  const run = warningShell({phase:'unreachable', failures:1, lastGood:0},
    {warningState:{lastSeen:{[acorn]:since}}});
  expectQuiet(run, now, now + twoMinutes);
  assert.equal(run.context.warningState.lastSeen[acorn], since);
  assert.deepEqual(run.read(now + twoMinutes), [hostWarning]);
});

test('a machine that answers 40 seconds after an eight-hour sleep never warns', () => {
  const session = {phase:'connected', failures:0, since:now, lastGood:now};
  const run = warningShell(session);
  expectQuiet(run, now, now + twoMinutes);
  const wake = now + twoMinutes + 8 * hour;
  expectQuiet(run, wake, wake + 40000);
  session.lastGood = wake + 40000;
  expectQuiet(run, wake + 40000, wake + twoMinutes + 1000);
});

test('an eight-hour sleep hides a warning for two minutes and preserves its ID', () => {
  const run = warningShell({phase:'unreachable', failures:1, lastGood:since});
  expectQuiet(run, now, now + twoMinutes);
  assert.deepEqual(run.read(now + twoMinutes), [hostWarning]);
  const wake = now + twoMinutes + 8 * hour;
  expectQuiet(run, wake, wake + twoMinutes);
  assert.deepEqual(run.read(wake + twoMinutes), [hostWarning]);
});

test('a backward clock change restarts watching', () => {
  const run = warningShell({phase:'unreachable', failures:1, lastGood:since});
  expectQuiet(run, now, now + twoMinutes);
  assert.deepEqual(run.read(now + twoMinutes), [hostWarning]);
  const reset = now - 1000;
  expectQuiet(run, reset, reset + twoMinutes);
  assert.deepEqual(run.read(reset + twoMinutes), [hostWarning]);
});

test('only pauses longer than 30 seconds restart watching', () => {
  const run = warningShell({phase:'unreachable', failures:1, lastGood:since});
  for (let at = now; at < now + twoMinutes; at += 30000) assert.deepEqual(run.read(at), []);
  assert.deepEqual(run.read(now + twoMinutes), [hostWarning]);
  const resumed = now + twoMinutes + 30001;
  expectQuiet(run, resumed, resumed + twoMinutes);
  assert.deepEqual(run.read(resumed + twoMinutes), [hostWarning]);
});

test('a previously answering machine warns at fifteen minutes of continuous silence', () => {
  const session = {phase:'connected', failures:0, since:now, lastGood:now};
  const run = warningShell(session);
  const due = now + 15 * 60000;
  expectQuiet(run, now, due);
  assert.deepEqual(run.read(due), [{...hostWarning, id:`host:${acorn}:${now}`, since:now}]);
});

test('idle, unselected, and changed machines get their own grace even after a failure', () => {
  const session = {phase:'unreachable', failures:1, lastGood:since};
  const run = warningShell(session);
  expectQuiet(run, now, now + twoMinutes);
  assert.deepEqual(run.read(now + twoMinutes), [hostWarning]);

  session.phase = 'idle';
  assert.deepEqual(run.read(now + twoMinutes + 1), []);
  session.phase = 'unreachable';
  const resumed = now + twoMinutes + 2;
  expectQuiet(run, resumed, resumed + twoMinutes);
  assert.deepEqual(run.read(resumed + twoMinutes), [hostWarning]);

  run.context.fleet.overview = false;
  assert.deepEqual(run.read(resumed + twoMinutes + 1), []);
  run.context.fleet.selected = 1;
  const selected = resumed + twoMinutes + 2;
  expectQuiet(run, selected, selected + twoMinutes);
  assert.deepEqual(run.read(selected + twoMinutes), [hostWarning]);

  run.context.fleet.hosts[0].identity = '/example/key';
  const changed = selected + twoMinutes + 1;
  expectQuiet(run, changed, changed + twoMinutes);
  assert.deepEqual(run.read(changed + twoMinutes), [hostWarning]);
});

test('overview wiring restores host and disk warnings, then clears them on recovery', () => {
  const localView = {filesystems:[{mount:'/', total:100e9, used:59e9}]};
  const run = warningShell({phase:'unreachable', lastGood:since, failures:1}, {localView});
  const {context, read} = run;
  const ids = [hostWarning.id, `disk:local:/:${now}`];
  assert.deepEqual(read().map(row => row.id), [ids[1]]);
  assert.deepEqual(watch(run, now + 1000, now + twoMinutes).map(row => row.id), ids);
  assert.equal(context.warningUrgent, true);
  context.warningState = JSON.parse(JSON.stringify(context.warningState));
  context.warningRows = [];
  delete context.fleet.sessions.acorn.lastGood;
  localView.filesystems = [];
  assert.deepEqual(read(now + twoMinutes + 1).map(row => row.id), ids);
  context.fleet.sessions.acorn = {phase:'connected', lastGood:now + twoMinutes, failures:0};
  context.lastLineMs = now + twoMinutes;
  localView.filesystems = [{mount:'/other', total:100e9, used:40e9}];
  assert.deepEqual(read(now + twoMinutes + 2), []);
});

test('the page handles a subscription and a remote drive through a machine reorder', () => {
  const other = {ssh:'birch', name:'Birch', user:'reader', port:2222};
  const view = {filesystems:[{mount:'/data', total:100e9, used:60e9}]};
  const run = warningShell({phase:'unreachable', lastGood:since, failures:1},
    {agentsView:subscription(now), remoteBuckets:{birch:{generation:1, view}}});
  run.context.fleet.hosts.unshift(other);
  run.context.fleet.sessions.birch = {phase:'connected', lastGood:now, failures:0, generation:1};
  const disk = 'disk:ssh:["birch","reader",2222]:/data:' + now;
  assert.deepEqual(run.read().map(row => row.id), [disk]);
  run.context.fleet.hosts.reverse();
  assert.deepEqual(watch(run, now + 1000, now + twoMinutes).map(row => row.id), [hostWarning.id, disk]);
  const rows = watch(run, now + twoMinutes + 1000, now + hour + 1000);
  assert.deepEqual(rows.map(row => row.kind), ['host', 'disk', 'limit']);
  assert.deepEqual(rows.map(row => row.subject), ['Acorn', 'Birch', 'Sample']);
});

test('the page retires a limit whose account becomes unavailable', () => {
  const run = warningShell(null, {agentsView:subscription(now)});
  run.read();
  const shownAt = now + hour + 1000;
  assert.equal(watch(run, now + 1000, shownAt).length, 1);
  run.context.agentsView = subscription(shownAt, 100, false);
  assert.equal(run.read(shownAt + 1).length, 1);
  assert.equal(watch(run, shownAt + 1000, shownAt + hour).length, 1);
  assert.deepEqual(run.read(shownAt + hour + 1), []);
});

test('changing a user or port never inherits old machine memory', () => {
  for (const changed of [{user:'another'}, {port:2222}]) {
    const run = warningShell({phase:'unreachable', failures:1, lastGood:0},
      {warningState:{lastSeen:{[acorn]:since}, engine:{limits:{}, disks:{[':' + acorn]:{':/':{since, free:40e9}}}}}});
    Object.assign(run.context.fleet.hosts[0], changed);
    expectQuiet(run, now, now + twoMinutes);
    assert.deepEqual(run.read(now + twoMinutes), []);
    assert.deepEqual(Object.keys(run.context.warningState), []);
  }
});

test('future last-seen values are discarded', () => {
  const run = warningShell({phase:'unreachable', failures:1, lastGood:now + hour},
    {warningState:{lastSeen:{[acorn]:now + hour}}});
  assert.deepEqual(run.read(), []);
  assert.deepEqual(Object.keys(run.context.warningState), []);
  run.context.fleet.sessions.acorn.lastGood = 0;
  assert.deepEqual(watch(run, now + 1000, now + 2 * hour), []);
});

test('host-list errors suppress evaluation and saves including on shutdown', () => {
  const run = warningShell(null, {hostStateReady:true, agentsView:subscription(now)});
  const {context} = run;
  run.read();
  run.read(now + 1000);
  const saved = context.warningState;
  context.settingsData.errors = {hosts:'Unreadable'};
  assert.deepEqual(run.read(now + 1001), []);
  assert.equal(context.warningState, saved);
  context.warningUrgent = true;
  assert.equal(run.pump(now + minute), null);
  context.quitting = true;
  assert.equal(run.pump(now + minute), null);
  context.quitting = false;
  context.settingsData.errors = {};
  run.read(now + minute + 1);
  assert.deepEqual(pending(run), {elapsed:0, checked:null});
});

test('warning saves wait for the first minute, flush changes and shutdown, and throttle failures', () => {
  const session = {phase:'connected', failures:0, lastGood:now};
  const run = warningShell(session, {hostStateReady:true});
  const {context} = run;
  run.read();
  assert.equal(run.pump(now + minute - 1), null);
  assert.equal(run.pump(now + minute).action, 'save-warnings');
  run.finish(now + minute, true);

  context.localView.filesystems = [{mount:'/', total:80e9, used:50e9}];
  context.lastLineMs = now + minute + 1;
  run.read(context.lastLineMs);
  assert.equal(context.stateTask.action, 'save-warnings');
  run.finish(now + minute + 2, true);

  context.localView.filesystems[0].used = 10e9;
  run.read(now + minute + 3);
  assert.equal(context.stateTask.action, 'save-warnings');
  const failed = now + minute + 4;
  run.finish(failed, false);
  context.quitting = true;
  assert.equal(run.pump(failed + minute - 1), null);
  assert.equal(run.pump(failed + minute).action, 'save-warnings');
  run.finish(failed + minute, true);

  context.warningState = {};
  assert.equal(run.pump(failed + minute + 1).action, 'save-warnings');
});
