import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import Agents from '../lib/agents.js';
import Arrange from '../lib/arrange.js';
import Warnings from '../lib/warnings.js';

const {cases} = JSON.parse(readFileSync(new URL('./fixtures/warn-cases.json', import.meta.url), 'utf8'));
for (const {name, steps} of cases) {
  test(name, () => {
    let memory;
    for (const [index, step] of steps.entries()) {
      const result = Warnings.evaluate(step.input, memory, step.now);
      assert.deepEqual(result.warnings, step.warnings, `step ${index + 1}`);
      memory = JSON.parse(JSON.stringify(result.memory));
    }
  });
}

const hour = 3600000;
const now = new Date(2026, 0, 9, 15).getTime();
const since = new Date(2026, 0, 9, 14, 20).getTime();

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
  const rolledOver = read(shifted.memory, limit.resets_at + 3, {resets_at:limit.resets_at + 24 * hour, fresh:false});
  assert.deepEqual(rolledOver.warnings, []);
  assert.deepEqual(rolledOver.memory.limits, {});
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

test('visible cards share one warning per account limit and an absent reading goes stale', () => {
  const resetsAt = new Date(now + 4 * 24 * hour).toISOString();
  const reports = [
    {id:'example', provider:'claude', name:'Example', limitsFetchedAt:now - hour,
      accountKeys:['claude:id:1111111111111111','claude:email:2222222222222222'],
      limits:[{label:'Weekly', title:'This week', percent:70, resetsAt}]},
    {id:'work', provider:'claude', name:'Work', limitsFetchedAt:now,
      accountKeys:['claude:email:2222222222222222'], limits:[{label:'Weekly', percent:100, resetsAt}]}
  ];
  const cards = Agents.fold(reports.map(report => Agents.parse(JSON.stringify(report), report.id, now, report.id)));
  const items = Agents.arrangeItems(Agents.sections(cards));
  const work = items.find(item => item.name === 'Work');
  const cardIds = items.filter(item => item.card).map(item => item.id);
  const read = hidden => Agents.warningLimits(items, Agents.layers(Arrange.visible(items, {hidden})).cards, now);
  const limits = read([]);
  assert.equal(limits.length, 1);
  assert.equal(limits[0].account, 'claude:id:1111111111111111');
  assert.equal(limits[0].percent, 100);
  assert.equal(limits[0].full_at, null);
  assert.deepEqual(limits[0].cardIds, cardIds);
  const visible = read(work.ids);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].percent, 70);
  assert.ok(visible[0].full_at < Date.parse(resetsAt));
  assert.deepEqual(read(cardIds), []);

  const first = Warnings.evaluate({limits}, null, now);
  const absent = Warnings.evaluate({limits:[]}, first.memory, now + hour);
  assert.deepEqual(absent.warnings, []);
  const back = Warnings.evaluate({limits}, absent.memory, now + 2 * hour);
  assert.deepEqual(back.warnings, []);
  const shown = Warnings.evaluate({limits}, back.memory, now + 3 * hour);
  assert.equal(shown.warnings.length, 1);
  const saved = JSON.parse(JSON.stringify(shown.memory));
  assert.deepEqual(Warnings.evaluate({limits:[], hidden:work.ids}, saved, now + 4 * hour).warnings, shown.warnings);
  assert.deepEqual(Warnings.evaluate({limits:[], hidden:cardIds}, saved, now + 4 * hour).warnings, []);
  assert.deepEqual(Warnings.evaluate({limits:[]}, saved, Date.parse(resetsAt)).warnings, []);
});

const shell = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
const warningFunctions = ['warningDrives', 'evaluateWarnings'].map(name =>
  shell.match(new RegExp('  function ' + name + '\\([^]*?\\n  \\}'))[0]).join('\n');
const hostWarning = {id:`host:ssh:acorn:${since}`, kind:'host', subject:'Acorn', since};
const twoMinutes = 120000;

function warningShell(session, overrides = {}) {
  let time = now;
  const context = {Warnings, Agents, Date:{now:() => time}, settingsLoaded:true,
    quitting:false, collectorUp:true, localSilent:false, lastLineMs:now, localView:{filesystems:[]},
    fleet:{localName:'Local', hosts:[{ssh:'acorn', name:'Acorn', always_on:true}],
      sessions:{acorn:session}},
    agentsView:{arrangeItems:[], arranged:{cards:[]}, arrangement:{hidden:[]}}, remoteBuckets:{},
    warningRows:[], warningState:{}, hostWarningWatch:null, warningUrgent:false, pumpState() {}, ...overrides};
  runInNewContext(warningFunctions, context);
  return {context, read(at = now) {
    time = at;
    context.evaluateWarnings();
    return context.warningRows;
  }};
}

function expectQuiet(run, start, end) {
  for (let at = start; at < end; at += 1000) assert.deepEqual(run.read(at), [], `at ${at}`);
  assert.deepEqual(run.read(end - 1), []);
}

test('a saved reading only warns after two minutes of watching from startup', () => {
  const run = warningShell({phase:'unreachable', failures:1, lastGood:0},
    {warningState:{lastSeen:{'ssh:acorn':since}}});
  expectQuiet(run, now, now + twoMinutes);
  assert.equal(run.context.warningState.lastSeen['ssh:acorn'], since);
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
  assert.deepEqual(run.read(due), [{...hostWarning, id:`host:ssh:acorn:${now}`, since:now}]);
});

test('an unread session on an already watched page waits two minutes unless it fails', () => {
  const watch = {since:now - twoMinutes, checked:now};
  const newSession = {phase:'connecting', failures:0, since:now, lastGood:0};
  const reconnect = {...newSession, phase:'lingering', lastGood:since};
  for (const session of [newSession, reconnect]) {
    assert.equal(Warnings.hostLastSeen(watch, session, since), null);
    assert.equal(Warnings.hostLastSeen({...watch, checked:now + twoMinutes - 1}, session, since), null);
    assert.equal(Warnings.hostLastSeen({...watch, checked:now + twoMinutes}, session, since), since);
    assert.equal(Warnings.hostLastSeen(watch, {...session, failures:1}, since), since);
  }
});

test('overview wiring restores host and disk warnings, then clears them on recovery', () => {
  const localView = {filesystems:[{mount:'/', total:100e9, used:59e9}]};
  const {context, read} = warningShell({phase:'unreachable', lastGood:since, failures:1},
    {localView, hostWarningWatch:{since:now - twoMinutes, checked:now}});
  const ids = [`host:ssh:acorn:${since}`, `disk:local:/:${now}`];
  assert.deepEqual(read().map(row => row.id), ids);
  assert.equal(context.warningUrgent, true);
  context.warningState = JSON.parse(JSON.stringify(context.warningState));
  context.warningRows = [];
  delete context.fleet.sessions.acorn.lastGood;
  localView.filesystems = [];
  assert.deepEqual(read().map(row => row.id), ids);
  context.fleet.sessions.acorn = {phase:'connected', lastGood:now, failures:0};
  localView.filesystems = [{mount:'/other', total:100e9, used:40e9}];
  assert.deepEqual(read(), []);
});
