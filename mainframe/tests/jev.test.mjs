import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const Jev = createRequire(import.meta.url)('../lib/jev.js');
const now = Date.parse('2026-12-01T12:00:00Z');
const dayMs = 86400000;
function record(changes = {}) {
  const day = changes.day_utc || '2026-12-01';
  const start = Date.parse(day + 'T00:00:00Z');
  return {v:1, present:true, status:'ok', scanned_at:now / 1000, day_utc:day, month_utc:day.slice(0, 7),
    complete:true, monthly_cap_usd:10, cap_source:'config', month_to_date_usd:1,
    today:{decisions:3, provider_calls:2, cached:1, denied:0, cost_usd:0.1},
    days:Array.from({length:7}, (_, i) => ({date:new Date(start - (6-i)*dayMs).toISOString().slice(0, 10), decisions:i})),
    error:null, skipped_lines:0, ...changes};
}
const absent = {v:1, present:false, status:'absent'};
const entry = (name, jev) => ({name, jev});

test('shared record fixtures match the collector contract', () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/jev/records.json', import.meta.url), 'utf8'));
  for (const {name, valid, record:sample} of cases) assert.equal(Jev.validRecord(sample), valid, name);
});

test('validates complete, partial, error, unconfigured and absent contracts', () => {
  const examples = [record(), record({complete:false, monthly_cap_usd:null, cap_source:null, month_to_date_usd:null, today:null, days:null}),
    record({status:'error', complete:false, today:null, days:null, error:'ledger_unreadable'}),
    record({status:'unconfigured', complete:false, today:null, days:null}), absent];
  for (const value of examples) assert.equal(Jev.validRecord(value), true, JSON.stringify(value));
});

test('rejects invalid shapes, fields, numbers and calendar sequences', () => {
  const invalid = [null, [], {}, {...absent, extra:1}, {...absent, status:'ok'},
    record({v:2}), record({present:'yes'}), record({status:'absent'}), record({scanned_at:-1}),
    record({scanned_at:1.5}), record({scanned_at:Infinity}), record({day_utc:'2026-02-29'}),
    record({month_utc:'2026-13'}), record({complete:1}), record({skipped_lines:-1}), record({skipped_lines:1.5}), record({skipped_lines:1}), record({monthly_cap_usd:-1}),
    record({monthly_cap_usd:NaN}), record({cap_source:'other'}), record({month_to_date_usd:Infinity}),
    record({error:3}), record({today:{decisions:1,provider_calls:1,cached:1,denied:1,cost_usd:-1}}),
    record({today:{decisions:0.5,provider_calls:1,cached:1,denied:1,cost_usd:0}}),
    record({today:{decisions:1,provider_calls:1,cached:1,denied:1}}),
    record({days:[]}), record({days:record().days.slice(1).concat([{date:'2026-12-02',decisions:1}])}),
    record({days:record().days.map((d,i)=>i === 3 ? {...d, decisions:-1} : d)}),
    record({days:record().days.map((d,i)=>i === 3 ? {...d, date:'2026-11-31'} : d)}),
    record({days:record().days.map((d,i)=>i === 3 ? {...d, extra:true} : d)})];
  for (const value of invalid) assert.equal(Jev.validRecord(value), false, JSON.stringify(value));
  const missing = record(); delete missing.cap_source;
  assert.equal(Jev.validRecord(missing), false);
  const legacy = record(); delete legacy.skipped_lines;
  assert.equal(Jev.validRecord(legacy), true);
});

test('entries deduplicate local and remote names by newest valid scan', () => {
  const local = record({scanned_at:1000}), older = record({scanned_at:900}), newer = record({scanned_at:1001});
  const hosts = [{name:'ALPHA', ssh:'a'}, {name:'Beta', ssh:'b'}];
  let entries = Jev.entriesFor('Alpha', local, hosts, {a:{generation:1,jev:older,at:1},b:{generation:1,jev:absent,at:1}});
  assert.equal(entries.length, 2); assert.equal(entries[0].jev, local); assert.equal(entries[0].name, 'Alpha');
  entries = Jev.entriesFor('Alpha', local, hosts, {a:{generation:2,jev:newer,at:2}});
  assert.equal(entries.length, 2); assert.equal(entries[0].jev, newer); assert.equal(entries[0].name, 'Alpha');
  assert.equal(Jev.entriesFor('', null, [], {})[0].name, 'this machine');
  assert.equal(Jev.entriesFor('Alpha', local, hosts, {a:{jev:{bad:true}}})[0].jev, local);
  assert.equal(Jev.entriesFor('Alpha', null, hosts, {a:{jev:newer}})[0].jev, newer);
  assert.deepEqual(Jev.build(Jev.entriesFor('Alpha', null, hosts, {a:{jev:{bad:true}}}),now).incomplete,['Alpha','Beta']);
});

test('shell merges its own name while keeping other identical names by alias', () => {
  const source = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
  assert.match(source, /var entries = Jev\.entriesFor\(fleet && fleet\.localName, localJev, fleet && fleet\.hosts, remoteJev,/);
  const local = record({scanned_at:now / 1000 - 20,month_to_date_usd:1});
  const hosts = [{name:'lOcAl',ssh:'self'}, {name:'Alpha',ssh:'one'}, {name:'aLPHa',ssh:'two'}];
  const newer = record({scanned_at:now / 1000 - 10,month_to_date_usd:4});
  const remote = {self:{generation:1,jev:newer,at:now}, one:{generation:1,jev:record({month_to_date_usd:2}),at:now},
    two:{generation:1,jev:record({month_to_date_usd:3}),at:now}};
  const options = {sessions:{self:{phase:'connected',generation:1},one:{phase:'connected',generation:1},two:{phase:'connected',generation:1}}};
  const entries = Jev.entriesFor('Local', local, hosts, remote, options);
  assert.deepEqual(Array.from(entries, e=>e.name), ['Local','Alpha','aLPHa']);
  assert.equal(entries[0].jev, newer);
  assert.deepEqual(Array.from(entries.slice(1), e=>e.alias), ['one','two']);
  const report = Jev.build(entries, now);
  assert.equal(report.reporting, 3); assert.equal(report.month_usd, 9);
  remote.self.jev = record({scanned_at:now / 1000 - 30});
  assert.equal(Jev.entriesFor('Local', local, hosts, remote, options)[0].jev, local);
  options.localLive = {live:{supported:false}};
  const remoteOnly = Jev.entriesFor('Local', local, hosts, remote, options);
  assert.deepEqual(Array.from(remoteOnly, e=>e.alias), ['one','two']);
  assert.equal(Jev.build(remoteOnly, now).reporting, 2);
});

test('aggregates current hosts and includes waiting machines in coverage', () => {
  const first = record({month_to_date_usd:0.1, today:{decisions:10,provider_calls:5,cached:2,denied:1,cost_usd:0.1}});
  const second = record({month_to_date_usd:0.2, today:{decisions:20,provider_calls:6,cached:3,denied:2,cost_usd:0.2}});
  const third = record({month_to_date_usd:0.3, today:{decisions:30,provider_calls:7,cached:4,denied:3,cost_usd:0.3}});
  const result = Jev.build([entry('Alpha', first),entry('Beta', second),entry('Gamma', third),entry('Absent', absent),entry('Unknown', null)], now);
  assert.equal(result.present, true); assert.equal(result.reporting, 3); assert.equal(result.month_usd, 0.6);
  assert.deepEqual(result.today, {decisions:60,provider_calls:18,cached:9,denied:6});
  assert.deepEqual(result.days.map(d=>d.decisions), [0,3,6,9,12,15,18]);
  assert.equal(result.hosts.find(h=>h.name === 'Absent').state, 'absent');
  assert.deepEqual(result.incomplete, ['Unknown']); assert.deepEqual(result.setup, []);
  assert.equal(result.cap, 30); assert.equal(result.capState, 'ok'); assert.equal(result.percent, 2);
  assert.equal(result.scope, '3 OF 4 MACHINES');
  assert.equal(result.age_s, 0); assert.equal(result.stale, false);
  assert.equal(Jev.build([entry('Absent', absent),entry('Unknown', null)], now).present, false);
  assert.equal(Jev.build([entry('Large',record({month_to_date_usd:1e308,monthly_cap_usd:null}))],now).month_usd,1e308);
});

test('marks overflowing fleet figures unknown without emitting non-finite numbers', () => {
  const marker = result => result.markers.find(item => item.state === 'overflow')?.word || '';
  const assertFinite = value => {
    if (typeof value === 'number') assert.equal(Number.isFinite(value),true);
    else if (value && typeof value === 'object') Object.values(value).forEach(assertFinite);
  };
  const largeMoney = record({month_to_date_usd:1e308,monthly_cap_usd:1e307});
  let result = Jev.build([entry('A',largeMoney),entry('B',largeMoney),entry('C',record())],now);
  assert.equal(result.month_usd,null); assert.equal(result.cap,2e307); assert.equal(result.percent,null);
  assert.match(marker(result),/month to date/); assertFinite(result);

  const largeCap = record({month_to_date_usd:1,monthly_cap_usd:1e308});
  result = Jev.build([entry('A',largeCap),entry('B',largeCap),entry('C',record())],now);
  assert.equal(result.cap,null); assert.equal(result.capState,'unknown'); assert.equal(result.month_usd,3);
  assert.match(marker(result),/fleet cap/); assertFinite(result);

  for (const key of ['decisions','provider_calls','cached','denied']) {
    const largeCount = record({today:{...record().today,[key]:1e308}});
    result = Jev.build([entry('A',largeCount),entry('B',largeCount),entry('C',record())],now);
    assert.equal(result.today,null,key);
    assert.match(marker(result),new RegExp('today ' + key.replace('_',' '))); assertFinite(result);
  }
  const largeDays = record({days:record().days.map((day,i) => i === 3 ? {...day,decisions:1e308} : day)});
  result = Jev.build([entry('A',largeDays),entry('B',largeDays),entry('C',record())],now);
  assert.equal(result.days,null); assert.match(marker(result),/decisions on 2026-11-28/); assertFinite(result);
  // Even one finite, very large count would overflow the card's chart-height calculation.
  result = Jev.build([entry('A',largeDays)],now);
  assert.equal(result.days,null); assert.match(marker(result),/decisions on 2026-11-28/); assertFinite(result);

  result = Jev.build([entry('A',record({month_to_date_usd:1e308,monthly_cap_usd:1}))],now);
  assert.equal(result.hosts[0].percent,null); assert.equal(result.percent,null);
  assert.equal(result.level,'Critical'); assert.match(marker(result),/A percentage/);
  assert.match(marker(result),/fleet percentage/); assertFinite(result);
});

test('sums partial hosts and excludes stale, invalid, error, waiting and setup', () => {
  const result = Jev.build([
    entry('Fresh',record()), entry('Stale',record({scanned_at:now/1000-901})),
    entry('Partial',record({complete:false,skipped_lines:2,incomplete_reason:'unreadable_lines'})), entry('Error',record({status:'error', complete:false, today:null, days:null,error:'manifest_invalid'})),
    entry('Setup',record({status:'unconfigured', complete:false, today:null, days:null})),
    entry('Invalid',{v:4}), entry('Unknown',null), entry('Absent',absent)
  ],now);
  assert.equal(result.month_usd, 2); assert.equal(result.today.decisions, 6); assert.equal(result.reporting, 2);
  assert.equal(result.scope,'2 OF 7 MACHINES · PARTIAL');
  assert.deepEqual(result.incomplete, ['Stale','Partial','Error','Invalid','Unknown']); assert.deepEqual(result.setup,['Setup']);
  assert.deepEqual(result.hosts.map(h=>h.state), ['ok','stale','partial','error','unconfigured','invalid','waiting','absent']);
  assert.deepEqual(result.markers.map(m=>m.word), ['stale','partial (2 unreadable lines)','error · manifest_invalid','setup','invalid','waiting']);
  assert.equal(result.stale, true); assert.equal(result.age_s, 0);
  assert.equal(Jev.build([entry('Boundary',record({scanned_at:now/1000-900}))],now).stale,false);
  assert.equal(Jev.build([entry('Boundary',record({scanned_at:now/1000-900}))],now+1).stale,true);
  assert.equal(Jev.build([{name:'Null report',jev:null,reported:true}],now).hosts[0].state,'waiting');
});

test('shows complete coverage as partial when a reporting host is incomplete', () => {
  const result = Jev.build([entry('Full',record()),entry('Day',record({complete:false,skipped_lines:3,incomplete_reason:'unreadable_lines',month_to_date_usd:2}))],now);
  assert.equal(result.scope,'ALL MACHINES · PARTIAL');
  assert.equal(result.month_usd,3); assert.equal(result.cap,20); assert.equal(result.today.decisions,6);
  assert.deepEqual(result.days.map(day=>day.decisions),[0,2,4,6,8,10,12]);
  assert.equal(result.markers[0].word,'partial (3 unreadable lines)');
  assert.equal(result.hosts[1].state,'partial');
  const withoutMetrics = Jev.build([entry('No values',record({complete:false,today:null,days:null,month_to_date_usd:null}))],now);
  assert.equal(withoutMetrics.hosts[0].state,'partial'); assert.equal(withoutMetrics.reporting,0);
  const missingToday = Jev.build([entry('Full',record()),entry('Day',record({complete:false,today:null,month_to_date_usd:2}))],now);
  assert.equal(missingToday.scope,'ALL MACHINES · PARTIAL'); assert.equal(missingToday.month_usd,3);
  assert.equal(missingToday.today.decisions,3); assert.equal(missingToday.days[6].decisions,12);
  const noMoney = Jev.build([entry('Day',record({complete:false,month_to_date_usd:null}))],now);
  assert.equal(noMoney.month_usd,null); assert.equal(noMoney.percent,null); assert.equal(noMoney.today.decisions,3);
});

test('describes each partial reason and does not invent a reason for legacy records', () => {
  for (const [reason, word] of [['unreadable_lines','partial (3 unreadable lines)'],
    ['truncated','partial (truncated)'], ['group_limit','partial (too many decisions)'], ['overflow','partial (overflow)'],
    [null,'partial']]) {
    const sample = record({complete:false, skipped_lines:3, incomplete_reason:reason});
    const result = Jev.build([entry('Day',sample)],now);
    assert.equal(result.hosts[0].state_word,word);
    assert.equal(result.markers[0].word,word);
  }
  const legacy = record({complete:false,skipped_lines:3});
  assert.equal(Jev.build([entry('Day',legacy)],now).markers[0].word,'partial');
});

test('rejects future clocks and retains the older of scan and receipt times', () => {
  const futureScan = record({scanned_at:now/1000+301});
  const futureDay = record({day_utc:'2026-12-02'});
  let result = Jev.build([entry('Ahead',futureScan),entry('Tomorrow',futureDay),entry('Now',record())],now);
  assert.deepEqual(result.hosts.map(host=>host.state),['clock ahead','clock ahead','ok']);
  assert.equal(result.month_usd,1);
  assert.equal(Jev.build([entry('Boundary',record({scanned_at:now/1000+300}))],now).hosts[0].state,'ok');
  result = Jev.build([{name:'Replay',jev:record({scanned_at:now/1000-901}),receivedAt:now}],now);
  assert.equal(result.hosts[0].state,'stale'); assert.equal(result.month_usd,null);
  result = Jev.build([{name:'Older receipt',jev:record(),receivedAt:now-901000}],now);
  assert.equal(result.hosts[0].state,'stale');
  const hosts = [{name:'Remote',ssh:'r'}], report = {r:{generation:1,jev:record(),at:now-60000}};
  const entries = Jev.entriesFor('Local',record(),hosts,report,{localReceivedAt:now-120000});
  assert.equal(entries[0].receivedAt,now-120000); assert.equal(entries[1].receivedAt,now-60000);
  assert.equal(Jev.build(entries.slice(1),now).age_s,60);
});

test('waiting times out at 90 seconds and a late record immediately contributes', () => {
  const local = record(), hosts = [{name:'Remote',ssh:'r'}];
  const sessions = {r:{phase:'connected',samples:10,generation:4}};
  const options = {sessions, localConnectedAt:now - 200000, remoteConnectedAt:{r:{generation:4,at:now - 89999}}};
  let entries = Jev.entriesFor('Local',local,hosts,{},options);
  let result = Jev.build(entries,now);
  assert.equal(result.hosts[1].state,'waiting'); assert.equal(result.scope,'1 OF 2 MACHINES');
  result = Jev.build(entries,now + 1);
  assert.equal(result.hosts[1].state,'absent'); assert.equal(result.scope,'ALL MACHINES');
  entries = Jev.entriesFor('Local',local,hosts,{r:{generation:4,jev:record()}},options);
  result = Jev.build(entries,now + 300000);
  assert.equal(result.hosts[1].state,'ok'); assert.equal(result.reporting,2);
  const missingLocal = Jev.entriesFor('Local',null,[],{},{localConnectedAt:now - 90000});
  assert.equal(Jev.build(missingLocal,now).hosts[0].state,'absent');
  sessions.r.generation = 5;
  assert.equal(Jev.build(Jev.entriesFor('Local',local,hosts,{},options),now).hosts[1].state,'waiting');
});

test('age uses the newest ok scan and ignores all other states', () => {
  const entries = [entry('Slow',record({scanned_at:now/1000-60})), entry('Fast',record({scanned_at:now/1000-3})),
    entry('Stale',record({scanned_at:now/1000-901})),
    entry('Error',record({status:'error', complete:false, scanned_at:now/1000})),
    {name:'Offline',connected:false,last:record({scanned_at:now/1000})}];
  assert.equal(Jev.build(entries,now).age_s,3);
  assert.equal(Jev.build(entries.slice(2),now).age_s,null);
});

test('uses current UTC date for daily totals and current month for money', () => {
  const yesterday = record({day_utc:'2026-11-30', scanned_at:now/1000, month_to_date_usd:9});
  const sameMonthYesterday = record({day_utc:'2026-11-30', month_utc:'2026-12', scanned_at:now/1000, month_to_date_usd:4});
  let result = Jev.build([entry('Current',record()),entry('Previous',yesterday)],now);
  assert.equal(result.month_usd,1); assert.equal(result.today.decisions,3); assert.deepEqual(result.days.map(d=>d.decisions),[0,1,2,3,4,5,6]);
  assert.deepEqual(result.incomplete,['Previous']); assert.equal(result.hosts[1].state,'old');
  result = Jev.build([entry('Previous',sameMonthYesterday)],now);
  assert.equal(result.month_usd,null); assert.equal(result.today,null); assert.equal(result.days,null);
  assert.deepEqual(result.incomplete,['Previous']);
});

test('fleet sums equal and different caps and applies threshold boundaries', () => {
  const make = (cost, cap) => entry('A',record({month_to_date_usd:cost, monthly_cap_usd:cap}));
  for (const [cost,level] of [[7.999,''],[8,'Warning'],[9.499,'Warning'],[9.5,'Critical']])
    assert.equal(Jev.build([make(cost,10)],now).level,level);
  const equal = Jev.build([make(5,10),make(5,10)],now);
  assert.equal(equal.month_usd,10); assert.equal(equal.cap,20); assert.equal(equal.percent,50);
  assert.equal(Jev.money(equal.month_usd) + ' of ' + Jev.money(equal.cap),'$10.00 of $20.00');
  assert.deepEqual(equal.hosts.map(h=>h.percent),[50,50]);
  const different = Jev.build([make(8,10),make(19,20)],now);
  assert.equal(different.capState,'ok'); assert.equal(different.cap,30); assert.equal(different.percent,90);
  assert.deepEqual(different.hosts.map(h=>h.level),['Warning','Critical']);
  assert.equal(different.level,'Critical');
  const unknown = Jev.build([make(1,10),make(1,null)],now);
  assert.equal(unknown.capState,'unknown'); assert.equal(unknown.cap,null); assert.equal(unknown.percent,null);
  const zero = Jev.build([make(1,0)],now);
  assert.equal(zero.capState,'ok'); assert.equal(zero.percent,null); assert.equal(zero.level,'Critical');
  assert.equal(zero.markers[0].word,'A at cap');
  const defaults = Jev.build([entry('Day',record({cap_source:'default'})),entry('Dusk',record({cap_source:'default'})),make(1,20)],now);
  assert.equal(defaults.includesDefaultCaps,true); assert.equal(defaults.cap,null); assert.equal(defaults.capState,'unknown');
  assert.equal(defaults.month_usd,3); assert.equal(defaults.percent,null);
  assert.equal(defaults.markers[0].word,'cap unverified on Day, Dusk');
  assert.equal(defaults.hosts[0].cap_source,'default');
  assert.equal(Jev.build([entry('Unknown source',record({cap_source:null}))],now).cap,null);
  assert.equal(Jev.build([entry('Stale default',record({cap_source:'default',scanned_at:now/1000-901})),make(1,20)],now).includesDefaultCaps,false);
});

test('worst verified machine controls headline level and is named at its cap', () => {
  const atCap = record({month_to_date_usd:10, monthly_cap_usd:10});
  const belowCap = record({month_to_date_usd:0, monthly_cap_usd:30, cap_source:'manifest'});
  const result = Jev.build([entry('Day',atCap),entry('Dusk',belowCap)],now);
  assert.equal(result.month_usd,10); assert.equal(result.cap,40); assert.equal(result.percent,25);
  assert.equal(result.level,'Critical'); assert.equal(result.markers[0].word,'Day at cap');
  const unverified = Jev.build([entry('Default',record({month_to_date_usd:10,cap_source:'default'})),entry('Dusk',belowCap)],now);
  assert.equal(unverified.level,''); assert.equal(unverified.percent,null);
  assert.deepEqual(unverified.markers.map(marker=>marker.word),['cap unverified on Default']);
  const unknownFleet = Jev.build([entry('Day',atCap),entry('Unknown',record({monthly_cap_usd:null}))],now);
  assert.equal(unknownFleet.percent,null); assert.equal(unknownFleet.level,'Critical');
});

test('all error, setup or earlier day fleets have no headline values', () => {
  for (const changes of [{status:'error', complete:false}, {status:'unconfigured', complete:false}, {day_utc:'2026-11-30'}]) {
    const result = Jev.build([entry('Alpha',record(changes))],now);
    assert.equal(result.present,true);
    assert.equal(result.month_usd,null);
    assert.equal(result.today,null);
    assert.equal(result.days,null);
    assert.equal(result.scope,'0 OF 1 MACHINES');
  }
  const result = Jev.build([entry('Alpha',record()),entry('Beta',null)],now);
  assert.equal(result.scope,'1 OF 2 MACHINES');
  assert.deepEqual(result.markers.map(m=>m.word),['waiting']);
});

test('disconnect and reconnect never reuse the previous live record', () => {
  const hosts = [{name:'Remote',ssh:'r'}], sessions = {r:{phase:'connected',samples:1,generation:1}};
  let live = {r:{generation:1,jev:record({month_to_date_usd:5})}}, last = {};
  let result = Jev.build(Jev.entriesFor('Local',record(),hosts,live,{sessions,last}),now);
  assert.equal(result.month_usd,6);
  const saved = Jev.retireRemote(live,last,'r',1); live = saved.live; last = saved.last;
  assert.equal(live.r,undefined); assert.equal(last.r.jev.month_to_date_usd,5);
  sessions.r.phase = 'unreachable';
  result = Jev.build(Jev.entriesFor('Local',record(),hosts,live,{sessions,last}),now);
  assert.equal(result.hosts[1].state,'offline'); assert.equal(result.hosts[1].month_usd,5);
  assert.equal(result.month_usd,1); assert.equal(result.scope,'1 OF 2 MACHINES');
  sessions.r = {phase:'connected',samples:1,generation:2};
  result = Jev.build(Jev.entriesFor('Local',record(),hosts,live,{sessions,last}),now);
  assert.equal(result.hosts[1].state,'waiting'); assert.equal(result.hosts[1].month_usd,null);
  assert.equal(result.month_usd,1); assert.equal(result.scope,'1 OF 2 MACHINES');
  live = {r:{generation:2,jev:absent}};
  result = Jev.build(Jev.entriesFor('Local',record(),hosts,live,{sessions,last}),now);
  assert.equal(result.hosts[1].state,'absent'); assert.equal(result.month_usd,1);
  assert.equal(result.scope,'ALL MACHINES'); assert.equal(result.counted,1);
  assert.equal(Jev.retireRemote(live,last,'r',1).live.r.jev,absent);
  const onlyAbsent = Jev.build(Jev.entriesFor('Local',absent,hosts,live,{sessions,last}),now,true);
  assert.equal(onlyAbsent.present,false); assert.equal(onlyAbsent.allExplicitlyAbsent,true); assert.equal(onlyAbsent.month_usd,null);
});

test('explicit absence and timed-out missing reports clear latched presence', () => {
  const previous = record();
  const allAbsent = [{name:'Day',jev:absent,last:previous},{name:'Dusk',jev:absent,last:previous}];
  let result = Jev.build(allAbsent,now,true);
  assert.equal(result.present,false); assert.equal(result.allExplicitlyAbsent,true); assert.equal(result.clearPresence,true);
  result = Jev.build([allAbsent[0],{name:'Dusk',jev:null,last:previous}],now,false);
  assert.equal(result.present,false); assert.equal(result.allExplicitlyAbsent,false);
  const neverReported = {name:'Dusk',jev:null,connectedAt:now-90000};
  result = Jev.build([allAbsent[0],neverReported],now,true);
  assert.equal(result.present,false); assert.equal(result.clearPresence,true); assert.equal(result.allExplicitlyAbsent,false);
  // An explicit absence earlier in this session remains evidence after a reconnect.
  result = Jev.build([{name:'Day',jev:null,connectedAt:now-90000},neverReported],now,true,true);
  assert.equal(result.present,false); assert.equal(result.clearPresence,true);
  result = Jev.build([{name:'Day',jev:null,connectedAt:now-90000},neverReported],now,true,false);
  assert.equal(result.present,true); assert.equal(result.clearPresence,false);
  for (const entryValue of [
    {name:'Dusk',connected:false,last:absent}, {name:'Dusk',jev:null},
    {name:'Dusk',jev:null,connectedAt:now-89999},
    {name:'Dusk',jev:record({scanned_at:now/1000-901})},
    {name:'Dusk',jev:record({status:'error',complete:false,error:'scan_failed'})},
    {name:'Dusk',jev:record({status:'unconfigured',complete:false})},
    {name:'Dusk',jev:record({complete:false})},
    {name:'Dusk',jev:{bad:true}}
  ]) {
    result = Jev.build([allAbsent[0],entryValue],now,true);
    assert.equal(result.present,true,JSON.stringify(entryValue));
    assert.equal(result.clearPresence,false,JSON.stringify(entryValue));
  }
  result = Jev.build([allAbsent[0],entry('Dusk',record())],now,false);
  assert.equal(result.present,true); assert.equal(result.allExplicitlyAbsent,false);
});

test('formats money at the rounding boundary', () => {
  for (const [value,expected] of [[0,'$0.00'],[0.001,'<$0.01'],[0.00499,'<$0.01'],[0.005,'$0.01'],[0.756,'$0.76'],[null,'—']])
    assert.equal(Jev.money(value),expected);
});

test('formats units like the account cards', () => {
  for (const [value,expected] of [[0,'0'],[999,'999'],[1234,'1.2K'],[1000000,'1M'],[-1,'0'],[null,'0']])
    assert.equal(Jev.units(value),expected);
});

test('shell ingests only current remote generations and preserves omitted updates', () => {
  const source = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
  const fn = source.match(/  function ingestRemote\(mark, line\) \{[\s\S]*?\n  \}/)[0];
  const context = {quitting:false, remoteJev:{}, remoteJevConnectedAt:{}, jevEverPresent:false, jevEverAbsent:false, Jev, remoteLiveAgents:{}, remoteUsage:{}, remoteBuckets:{}, fleet:{sessions:{remote:{since:12345}}},
    currentMark:() => ({token:'active',stopping:false}), copyMap:map=>({...map}), setRemoteLine:()=>{}, setRemoteError:()=>{}, sampleHasErrors:()=>false, refreshChrome:()=>{},
    Hosts:{parseSampleLine:JSON.parse,noteSample:(_fleet,_ssh,gen)=>gen === 2}, LiveAgents:{remember:()=>{}},
    Metrics:{emptyState:()=>({}),step:()=>({skip:true})}, Date};
  const mark = {index:0,token:'active',ssh:'remote',gen:2};
  context.mark = mark; context.line = JSON.stringify({jev:record()});
  runInNewContext(fn + '\ningestRemote(mark,line)',context);
  assert.equal(context.remoteJev.remote.generation,2); assert.equal(context.remoteJev.remote.jev.status,'ok');
  assert.equal(context.jevEverPresent,true);
  assert.equal(typeof context.remoteJev.remote.at,'number');
  assert.equal(context.remoteJevConnectedAt.remote.at,12345);
  context.fleet.sessions.remote.since = 23456;
  context.mark = {...mark,gen:1}; context.line = JSON.stringify({jev:absent});
  runInNewContext('ingestRemote(mark,line)',context);
  assert.equal(context.remoteJev.remote.jev.status,'ok');
  context.mark = mark; context.line = '{}'; runInNewContext('ingestRemote(mark,line)',context);
  assert.equal(context.remoteJev.remote.jev.status,'ok');
  assert.equal(context.remoteJevConnectedAt.remote.at,12345);
  assert.equal(context.jevEverAbsent,false);
  context.line = JSON.stringify({jev:absent}); runInNewContext('ingestRemote(mark,line)',context);
  assert.equal(context.jevEverAbsent,true);
  context.line = JSON.stringify({jev:record()}); runInNewContext('ingestRemote(mark,line)',context);
  const stop = source.match(/  function stopSlot\(index, hard\) \{[\s\S]*?\n  \}/)[0];
  Object.assign(context, {remoteJevLast:{}, currentMark:()=>mark, slotProc:()=>({running:false}), Slotbind:{stopping:()=>{}},
    storeMark:()=>{}, slotPid:()=>0, startGroupCleanup:()=>{}, slotKillTimer:{running:true}});
  runInNewContext(stop + '\nstopSlot(0,false)',context);
  assert.equal(context.remoteJev.remote,undefined);
  assert.equal(context.remoteJevLast.remote.jev.status,'ok');
  assert.match(source,/jevData:\s*shell\.fleetJev/);
  assert.match(source,/hasOwnProperty\.call\(raw,\s*"jev"\)\) \{ localJevReceivedAt = Date\.now\(\); localJev = raw\.jev/);
  assert.match(source,/Jev\.retireRemote\(remoteJev, remoteJevLast, mark\.ssh, mark\.gen\)/);
  assert.match(source,/onFleetJevChanged:\s*if\s*\(fleetJev\.clearPresence\s*&&\s*jevEverPresent\)\s*jevEverPresent\s*=\s*false/);
  assert.match(source,/Jev\.build\(entries,\s*liveAgentsClock,\s*jevEverPresent,\s*jevEverAbsent\)/);
});

test('pure library also runs in a QML-style global context', () => {
  const source = readFileSync(new URL('../lib/jev.js', import.meta.url), 'utf8');
  const context = {Date, Object, Array, Math, isFinite};
  runInNewContext(source,context);
  assert.equal(context.validRecord(record()),true);
  assert.equal(context.build([entry('Alpha',record())],now).today.decisions,3);
});
