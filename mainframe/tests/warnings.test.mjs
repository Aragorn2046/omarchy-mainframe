import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import Agents from '../lib/agents.js';
import Hosts from '../lib/hosts.js';
import Warnings from '../lib/warnings.js';

const hour = 3600000;
const silence = 15 * 60000;
const gb = 1e9;
const now = new Date(2026, 0, 9, 15).getTime();
const since = new Date(2026, 0, 9, 14, 20).getTime();
const machine = {id:'acorn', name:'Acorn', silent_since:since, watched_since:now - silence, drives:null};
const drive = {label:'/', total:64 * gb, free:50 * gb - 1};
const daily = {account:'example', name:'Example', raw_label:'24h', label:'Daily', window_hours:24,
  percent:50, resets_at:now + 24 * hour, full_at:now + 12 * hour, fresh:true};

test('machines appear after 15 minutes of watching and show when silence started', () => {
  for (const [offset, count] of [[-1, 0], [0, 1], [1, 1]]) {
    const rows = Warnings.current({hosts:[machine]}, [], now + offset);
    assert.deepEqual(rows, count ? [{id:'host:acorn', kind:'host', subject:'Acorn', since}] : []);
  }
});

test('drives qualify below 50 GB and clear at 60 GB or when the machine stops reporting', () => {
  const read = (drives, shown = []) => Warnings.current({hosts:[{...machine, watched_since:null, drives}]}, shown, now);
  const first = read([drive]);
  assert.deepEqual(first, [{id:'disk:acorn:/', kind:'disk', subject:'Acorn', drive:'/', free:49 * gb}]);
  assert.deepEqual(read([{...drive, free:drive.free - 2}], first), first);
  for (const [total, count] of [[64 * gb - 1, 0], [64 * gb, 1], [64 * gb + 1, 1]]) {
    assert.equal(read([{...drive, total}], first).length, count);
  }
  for (const [free, rounded] of [[50 * gb, 50 * gb], [50 * gb + 1, 50 * gb], [60 * gb - 1, 59 * gb]]) {
    assert.deepEqual(read([{...drive, free}]), []);
    assert.deepEqual(read([{...drive, free}], first), [{...first[0], free:rounded}]);
  }
  for (const free of [60 * gb, 60 * gb + 1]) assert.deepEqual(read([{...drive, free}], first), []);
  assert.deepEqual(read([{...drive, free:55 * gb}], read(null, first)), []);
  assert.deepEqual(Warnings.current({hosts:[machine]}, first, now).map(row => row.kind), ['host']);
});

test('subscriptions use fresh open windows of at least 24 hours and at least 50 percent', () => {
  const read = (changes, time = now) => Warnings.current({limits:[{...daily, ...changes}]}, [], time);
  assert.deepEqual(read({}), [{id:'limit:["example","24h","Daily"]', kind:'limit', subject:'Example',
    full_at:daily.full_at, resets_at:daily.resets_at, percent:50}]);
  for (const [window_hours, count] of [[23.999, 0], [24, 1], [24.001, 1]]) {
    assert.equal(read({window_hours}).length, count);
  }
  for (const [percent, count] of [[49.999, 0], [50, 1], [50.001, 1]]) {
    assert.equal(read({percent}).length, count);
  }
  for (const [percent, count] of [[99.999, 0], [100, 1], [100.001, 0]]) {
    assert.equal(read({percent, full_at:null}).length, count);
  }
  for (const [offset, count] of [[-1, 1], [0, 0], [1, 0]]) {
    assert.equal(read({percent:100, full_at:null}, daily.resets_at + offset).length, count);
  }
  assert.deepEqual(read({fresh:false}), []);
});

test('the forecast threshold is 12 hours on entry and 6 hours while shown', () => {
  const read = (hours, offset, shown = [], changes = {}) => Warnings.current({
    limits:[{...daily, full_at:daily.resets_at - hours * hour - offset, ...changes}]
  }, shown, now);
  const first = read(12, 0);
  assert.equal(first.length, 1);
  assert.equal(read(12, 1).length, 1);
  assert.deepEqual(read(12, -1), []);
  assert.deepEqual(read(6, 1), []);
  assert.equal(read(6, 1, first).length, 1);
  assert.equal(read(6, 0, first).length, 1);
  const cleared = read(6, -1, first);
  assert.deepEqual(cleared, []);
  assert.deepEqual(read(6, 0, cleared), []);
  for (const changes of [{fresh:false}, {percent:49.999}, {window_hours:23.999}, {resets_at:now}, {full_at:null}]) {
    assert.deepEqual(read(12, 0, first, changes), []);
  }
});

test('bad numbers suppress only their own rows', () => {
  for (const value of [NaN, -Infinity, Infinity, '100', null, undefined]) {
    for (const field of ['silent_since', 'watched_since']) {
      assert.deepEqual(Warnings.current({hosts:[{...machine, [field]:value}]}, [], now), [], field);
    }
    for (const field of ['total', 'free']) {
      assert.deepEqual(Warnings.current({hosts:[{...machine, drives:[{...drive, [field]:value}]}]}, [], now)
        .map(row => row.kind), ['host'], field);
    }
    for (const field of ['window_hours', 'resets_at', 'full_at', 'percent']) {
      assert.deepEqual(Warnings.current({limits:[{...daily, [field]:value}]}, [], now), [], field);
    }
  }
  const input = {hosts:[{...machine, drives:[{...drive, free:-1}]}], limits:[{...daily, percent:-1}]};
  assert.deepEqual(Warnings.current(input, [], now).map(row => row.kind), ['host']);
  assert.deepEqual(Warnings.current({hosts:[machine], limits:[daily]}, [], Infinity), []);
});

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test('rows follow input order within each kind and stop at 20', () => {
  const drives = Array.from({length:17}, (_, i) => ({...drive, label:'/' + (17 - i)}));
  const input = freeze({hosts:[{...machine, id:'birch', drives}, machine], limits:[daily, {...daily, account:'other'}]});
  const shown = freeze(Warnings.current(input, [], now));
  assert.deepEqual(shown.map(row => row.id), [
    'host:birch', 'host:acorn', ...drives.map(disk => 'disk:birch:' + disk.label), 'limit:["example","24h","Daily"]'
  ]);
  assert.deepEqual(Warnings.current(input, shown, now), shown);
});

test('only long windows on the same account make the subject include a window label', () => {
  const weekly = {...daily, name:'Other', raw_label:'7d', label:'Weekly', window_hours:168};
  const subjects = limits => Warnings.current({limits:freeze(limits)}, [], now).map(row => row.subject);
  assert.deepEqual(subjects([daily, {...daily, label:'Session', window_hours:5}]), ['Example']);
  assert.deepEqual(subjects([daily, {...weekly, fresh:false}]), ['Example · Daily']);
  assert.deepEqual(subjects([daily, weekly]), ['Example · Daily', 'Other · Weekly']);
  assert.deepEqual(subjects([daily, {...weekly, account:'other', name:daily.name}]), ['Example', 'Example']);
});

test('colons in quota identities do not share warning hysteresis', () => {
  const first = {...daily, account:'example:plan'};
  const second = {...daily, raw_label:'plan:24h', name:'Other'};
  const read = (limits, shown = []) => Warnings.current({limits}, shown, now);
  assert.deepEqual(read([first, second]).map(row => row.id),
    ['limit:["example:plan","24h","Daily"]', 'limit:["example","plan:24h","Daily"]']);
  assert.deepEqual(read([{...second, full_at:daily.full_at + hour}], read([first])), []);
});

test('only machine lines show since, including when another caller supplies it', () => {
  const full = new Date(2026, 0, 11, 8, 3).getTime();
  const limit = {kind:'limit', since, full_at:full, resets_at:full + 78 * hour, percent:81};
  assert.deepEqual(Warnings.line({kind:'host', since}, now), {text:'does not answer', since:'since 14:20'});
  assert.deepEqual(Warnings.line({kind:'disk', since, drive:'/', free:41.9 * gb}, now),
    {text:'41 GB free on /', since:''});
  assert.deepEqual(Warnings.line(limit, now), {text:'runs out Sun 08:03, 3 days before its reset', since:''});
  assert.equal(Warnings.line({...limit, resets_at:full + 47.9 * hour}, now).text,
    'runs out Sun 08:03, 47 hours before its reset');
  assert.deepEqual(Warnings.line({...limit, percent:100, full_at:null, resets_at:full}, now),
    {text:'is full until Sun 08:03', since:''});
  assert.deepEqual(Warnings.line({...limit, full_at:null}, now), {text:'needs attention', since:''});
});

const shell = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
const pageFunctions = ['warningDrives', 'warningHostId', 'evaluateWarnings', 'applyHostsText', 'copyMap'].map(name =>
  shell.match(new RegExp('  function ' + name + '\\([^]*?\\n  \\}'))[0]).join('\n');
const acorn = {ssh:'acorn', name:'Acorn', always_on:true};

function warningPage() {
  let time = now;
  const fleet = Hosts.createFleet('Local');
  Hosts.setOverview(fleet, true, time);
  const context = {Hosts, Warnings, Agents, Date:{now:() => time},
    fleet, warningHostsAvailable:false, hostWarningWatches:{}, warningCheckedAt:null, warningRows:[],
    quitting:false, collectorUp:false, localSilent:false, remoteBuckets:{}, agentsView:{arranged:{cards:[]}},
    hostStateReady:true, hostsInitialized:true, hostsSnapshot:'',
    pendingInvalidations:{}, pendingActivations:{}, activationErrors:{}, stateAttempts:{}, stateRevision:0, invalidationSerial:0,
    refreshChrome() {}, pruneRemoteState() {}, pumpState() {}, showSelected() {}, syncRemotes() {}, maybeSmokeTab() {}};
  runInNewContext(pageFunctions, context);
  const update = (hosts = [acorn]) => context.applyHostsText(JSON.stringify({hosts}), false);
  update();
  const key = context.warningHostId(acorn);
  return {context, fleet, session:fleet.sessions.acorn, key, update, read(at) {
    time = at;
    context.evaluateWarnings();
    return context.warningRows;
  }, watch(from, to) {
    for (let at = from; at < to; at += 30000) this.read(at);
    return this.read(to);
  }};
}

test('the page waits 15 minutes, omits silent drives, and clears the watch when the machine answers', () => {
  const page = warningPage(), {context, session, key} = page;
  session.lastGood = since;
  context.remoteBuckets.acorn = {generation:session.generation, view:{filesystems:[{mount:'/', total:64 * gb, used:24 * gb}]}};
  assert.deepEqual(page.watch(now, now + silence - 1), []);
  const rows = page.read(now + silence);
  assert.deepEqual(rows, [{id:'host:' + key, kind:'host', subject:'Acorn', since}]);
  assert.equal(page.read(now + silence + 1), rows);
  session.lastGood = now + silence + 2;
  session.phase = 'connected';
  assert.deepEqual(page.read(session.lastGood).map(row => row.kind), ['disk']);
  assert.equal(context.hostWarningWatches[key], undefined);
});

test('the page restarts the watch after gaps longer than 30 seconds or a clock rewind', () => {
  for (const gap of [30001, -1]) {
    const page = warningPage(), {context, key, session} = page;
    session.lastGood = now + 1;
    page.read(now);
    assert.equal(context.hostWarningWatches[key].silent, now);
    session.lastGood = 0;
    const before = now + silence;
    assert.equal(page.watch(now + 30000, before).length, 1);
    const resumed = before + gap;
    assert.deepEqual(page.read(resumed), []);
    assert.equal(context.hostWarningWatches[key].watched, resumed);
    assert.equal(context.hostWarningWatches[key].silent, now);
    assert.equal(page.watch(resumed + 30000, resumed + silence).length, 1);
  }
});

test('a gap clears disk warning hysteresis whether the fresh reading comes first or later', () => {
  for (const freshFirst of [true, false]) {
    const page = warningPage(), {context} = page;
    const drive = {mount:'/', total:100 * gb, used:55 * gb};
    context.collectorUp = true;
    context.lastLineMs = now;
    context.localView = {filesystems:[drive]};
    assert.deepEqual(page.read(now).map(row => row.kind), ['disk']);
    const resumed = now + 31000;
    if (!freshFirst) assert.deepEqual(page.read(resumed), []);
    drive.used = 45 * gb;
    context.lastLineMs = freshFirst ? resumed : resumed + 1;
    assert.deepEqual(page.read(context.lastLineMs), []);
  }
});

test('a clock rewind past the last answer clamps silence without treating the old answer as new', () => {
  const page = warningPage(), {context, key, session} = page;
  session.lastGood = since;
  page.read(now);
  const rewound = since - 30000;
  page.read(rewound);
  assert.equal(context.hostWarningWatches[key].silent, rewound);
  assert.deepEqual(page.watch(since, rewound + silence),
    [{id:'host:' + key, kind:'host', subject:'Acorn', since:rewound}]);
  session.lastGood = rewound + silence + 1;
  assert.deepEqual(page.read(session.lastGood), []);
  assert.equal(context.hostWarningWatches[key].watched, session.lastGood);
});

test('the page drops watches it stops asking for unless their warning is shown', () => {
  const page = warningPage(), {fleet, key, session, context} = page;
  assert.deepEqual(page.watch(now, now + silence - 1000), []);
  fleet.overview = false;
  session.phase = 'idle';
  assert.deepEqual(page.watch(now + silence, now + 2 * silence), []);
  assert.equal(context.hostWarningWatches[key], undefined);
  session.phase = 'connecting';
  fleet.selected = 1;
  const start = now + 2 * silence + 1;
  assert.equal(page.watch(start, start + silence).length, 1);
  session.phase = 'lingering';
  fleet.selected = 0;
  assert.equal(page.read(start + silence + 1).length, 1);
  session.phase = 'idle';
  assert.equal(page.read(start + silence + 2).length, 1);
});

test('changing, unmarking, or removing a machine clears its previous watch', () => {
  for (const changed of [[{...acorn, identity:'~/.ssh/example'}], [{...acorn, port:2222}], [{...acorn, always_on:false}], []]) {
    const page = warningPage();
    assert.equal(page.watch(now, now + silence).length, 1);
    page.update(changed);
    assert.deepEqual(page.read(now + silence + 1), []);
    const watches = Object.values(page.context.hostWarningWatches);
    if (changed.length && changed[0].always_on) assert.equal(watches[0].watched, now + silence + 1);
    else assert.equal(watches.length, 0);
  }
});

test('an unreadable machine list clears remote warnings and keeps current local readings', () => {
  const page = warningPage(), {context} = page;
  assert.equal(page.watch(now, now + silence).length, 1);
  context.collectorUp = true;
  context.lastLineMs = now + silence + 1;
  context.localView = {filesystems:[{mount:'/', total:64 * gb, used:24 * gb}]};
  context.applyHostsText('{invalid', false);
  assert.deepEqual(page.read(context.lastLineMs).map(row => row.id), ['disk:local:/']);
  assert.deepEqual(Object.keys(context.hostWarningWatches), []);
  page.update();
  assert.deepEqual(page.read(context.lastLineMs + 1).map(row => row.id), ['disk:local:/']);
});
