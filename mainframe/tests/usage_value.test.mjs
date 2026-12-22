import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
process.env.TZ = 'UTC';
const require = createRequire(import.meta.url);
const U = require('../lib/usage_value.js');
const prices = {claude:{models:{'m':{input:1,output:2,cache_read:0.1,cache_write_5m:1,cache_write_1h:2}}},codex:{models:{'c':{input:2,cached_input:0.1,output:10}}}};
test('matching suffixes, windows, providers and offline hosts', () => {
  const now = new Date(2026, 10, 3, 0, 1);
  const hosts = [{host:'this machine',usage:{days:{'2026-11-03':{'claude/m-20261001[1m]':{input:1000000}},'2026-10-28':{'codex/c':{input:1000000,cached_input:500000}},'2026-10-05':{'claude/m':{input:1000000}},'2026-10-04':{'claude/m':{input:1000000}}}}}, {host:'remote',usage:{days:{'2026-11-03':{'codex/c':{output:1000000}}}}}, {host:'away',status:'offline'}, {host:'pending'}];
  const v = U.calculate(hosts,prices,now);
  assert.equal(v.totals.today,11); assert.equal(v.totals.seven,12.05); assert.equal(v.totals.thirty,13.05);
  assert.equal(v.providers.codex.thirty,11.05); assert.equal(v.hosts[1].totals.today,10);
  assert.equal(v.excluded,2); assert.equal(v.hosts[2].status,'offline'); assert.equal(v.hosts[3].status,'waiting');
  assert.equal(U.priceFor(prices,'claude','m-20261001[1m]').input,1);
});
test('unknown model is partial and no price is listed', () => {
  const v = U.calculate([{host:'test',usage:{days:{'2026-11-03':{'claude/unknown':{input:1}}}}}],prices,new Date(2026,10,3));
  assert.equal(v.partial,true); assert.deepEqual(v.unpriced,['claude/unknown']); assert.equal(v.totals.today,0);
  assert.equal(U.money(1234.1),'$1,234'); assert.equal(U.money(2.1),'$2.10');
});
test('zero-token unknown models do not make usage partial', () => {
  const now = new Date(2026,10,3);
  const hosts = [{host:'test',usage:{days:{'2026-11-03':{'claude/<synthetic>':{input:0,output:0,cache_read:0,cache_write_5m:0,cache_write_1h:0},'codex/unknown':{}}}}}];
  const v = U.calculate(hosts,prices,now);
  assert.equal(v.partial,false); assert.deepEqual(v.unpriced,[]); assert.deepEqual(v.unpricedTokens,{});
  hosts[0].usage.days['2026-11-02'] = {'claude/<synthetic>':{cache_read:1}};
  const withUsage = U.calculate(hosts,prices,now);
  assert.equal(withUsage.partial,true); assert.deepEqual(withUsage.unpriced,['claude/<synthetic>']);
  assert.equal(withUsage.unpricedTokens['claude/<synthetic>'],1);
});
test('dated Haiku 4.5 resolves to the published rates', () => {
  const actualPrices = require('../prices.json');
  assert.deepEqual(U.priceFor(actualPrices,'claude','claude-haiku-4-5-20251001'),
    {input:1,output:5,cache_read:0.1,cache_write_5m:1.25,cache_write_1h:2});
});
test('stale hosts remain counted and are flagged', () => {
  const now = new Date('2026-11-03T12:00:00Z');
  const hour = '2026-11-03T11:00';
  for (const usage of [
    {scanned_at:'2026-11-03T11:14:00Z'},
    {scanned_at:'2026-11-03T11:59:00Z', stale:true}
  ]) {
    usage.days = {[hour]:{'claude/m':{input:1000000}}};
    const value = U.calculate([{host:'local',status:'ready',usage}], prices, now);
    assert.equal(value.stale, true);
    assert.equal(value.totals.today, 1);
  }
  const fresh = U.calculate([{usage:{scanned_at:now.toISOString(),days:{}}}],prices,now);
  assert.equal(fresh.stale,false);
});
function calculateInZone(TZ, usage, now) {
  const previous = process.env.TZ;
  try {
    process.env.TZ = TZ;
    return U.calculate([{usage}], prices, now).totals;
  } finally {
    process.env.TZ = previous;
  }
}
test('UTC hours map to the viewer local day at midnight', () => {
  const usage = {scanned_at:'2026-11-03T00:30:00Z',days:{'2026-11-03T00:00':{'claude/m':{input:1000000}},'2026-11-02T22:00':{'claude/m':{input:2000000}}}};
  assert.deepEqual(calculateInZone('Europe/Amsterdam', usage, '2026-11-03T00:30:00Z'), {today:1,seven:3,thirty:3});
});

test('quarter-hour UTC buckets map correctly in Nepal', () => {
  const usage = {scanned_at:'2026-11-03T18:30:00Z', days:{'2026-11-03T18:00':{'claude/m':{input:1000000}}, '2026-11-03T18:15':{'claude/m':{input:2000000}}}};
  assert.deepEqual(calculateInZone('Asia/Kathmandu', usage, '2026-11-03T18:30:00Z'), {today:2,seven:3,thirty:3});
});

test('failed first scan is shown as a failure', () => {
  const value = U.calculate([{host:'test', usage:{days:{}, stale:true, error:'failure'}}], prices, new Date('2026-11-03T12:00:00Z'));
  assert.equal(value.hosts[0].status, 'usage scan failed');
  assert.equal(value.excluded, 1); assert.equal(value.partial, true);
});
test('history lasts 31 days while live caches last eight and future stamps survive', () => {
  const now = Date.parse('2026-12-12T12:00:00Z'), day = 86400000;
  const usage = {scanned_at:'2026-12-03T12:00:00Z', days:{'2026-11-20':{'claude/m':{input:1000000}}}};
  const hosts = [{name:'Same',ssh:'windows',os:'windows'}, {name:'Same',ssh:'pending',pending:true},
    {name:'Live',ssh:'live'}, {name:'Future',ssh:'future'}];
  const sessions = {windows:{},pending:{activated:false},live:{phase:'unreachable'},future:{phase:'unreachable'}};
  const cache = {windows:{at:now-9*day,usage},pending:{at:now-9*day,usage},live:{at:now-9*day,usage},future:{at:now+day,usage}};
  const entries = U.entriesFor({scanned_at:new Date(now).toISOString(),days:{}}, hosts, sessions, {}, cache, now);
  assert.deepEqual(entries.map(e=>e.historyOnly || false), [false,true,true,false,false]);
  assert.equal(entries[3].usage, null); assert.equal(entries[4].usage, usage);
  const value = U.calculate(entries, prices, now);
  assert.equal(value.totals.thirty, 3); assert.equal(value.totals.seven, 0);
  assert.equal(U.entriesFor(null, hosts, sessions, {}, cache, now+22*day).some(e=>e.host==='Same' && e.historyOnly), true);
  assert.equal(U.entriesFor(null, hosts, sessions, {}, cache, now+22*day+1).some(e=>e.host==='Same' && e.historyOnly), false);
});

test('a live empty or failed report uses cached day data', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  const usage = {days:{'2026-12-12':{'claude/m':{input:1000000}}}};
  const hosts = [{name:'Remote',ssh:'r'}], sessions = {r:{phase:'connected',generation:1}}, cache = {r:{at:now,usage}};
  for (const live of [{}, {days:{}}, {error:'failed'}, {days:{},error:'failed'}]) {
    const entry = U.entriesFor(null, hosts, sessions, {r:{generation:1,usage:live}}, cache, now)[1];
    assert.equal(entry.usage, usage); assert.equal(entry.cached, true);
    assert.equal(U.calculate([entry], prices, now).totals.today, 1);
  }
  const empty = {days:{}};
  assert.equal(U.entriesFor(null, hosts, sessions, {r:{generation:1,usage:empty}}, {}, now)[1].usage, empty);
});

test('usage comparison ignores only the top-level scan timestamp and key order', () => {
  const a = {scanned_at:'first',days:{today:{b:2,a:1}},accounts:{}};
  assert.equal(U.sameContent(a, {accounts:{},days:{today:{a:1,b:2}},scanned_at:'next'}), true);
  assert.equal(U.sameContent(a, {accounts:{},days:{today:{a:1,b:3}},scanned_at:'next'}), false);
  assert.equal(U.sameContent({days:{scanned_at:'first'}}, {days:{scanned_at:'next'}}), false);
});
test('unpriced models are capped by token count and the remainder is summed', () => {
  const models = {};
  for (let i = 1; i <= 15; i++) models['claude/model-' + i] = {input:i};
  const value = U.calculate([{usage:{days:{'2026-11-03':models}}}], prices, new Date('2026-11-03T12:00:00Z'));
  assert.equal(value.unpriced.length, 13);
  assert.equal(value.unpriced[0], 'claude/model-15');
  assert.equal(value.unpriced[12], 'other');
  assert.equal(value.unpricedTokens.other, 6);
  assert.equal(Object.values(value.unpricedTokens).reduce((a, b) => a + b, 0), 120);
});

test('every bundled price is exact, also with a date or context suffix', () => {
  const actual = require('../prices.json');
  const fields = {claude:['input','output','cache_read','cache_write_5m','cache_write_1h'], codex:['input','cached_input','output']};
  // Rates in the order of the fields above; a final true is the at-least marker.
  const expected = {
    claude:{
      'claude-fable-5-2':[8,40,0.2,10,16],
      'claude-fable-5-1':[10,50,0.25,12.5,20],
      'claude-opus-5-6':[4,20,0.2,5,8],
      'claude-opus-5-5':[4,20,0.2,5,8],
      'claude-opus-5':[5,25,0.5,6.25,10],
      'claude-opus-4-8':[5,25,0.5,6.25,10],
      'claude-sonnet-5-6':[2,10,0.1,2.5,4],
      'claude-sonnet-5-5':[2,10,0.1,2.5,4],
      'claude-sonnet-5':[2,10,0.2,2.5,4],
      'claude-haiku-5-5':[0.1,0.5,0.01,0.125,0.2,true],
      'claude-haiku-4-5':[1,5,0.1,1.25,2]
    },
    codex:{
      'gpt-6.3-astra':[8,0.4,40,true],
      'gpt-6.2-astra':[8,0.4,40,true],
      'gpt-6.2-sol':[2,0.1,10,true],
      'gpt-6.1-sol':[2,0.1,10,true],
      'gpt-6.1-terra':[1,0.05,5,true],
      'gpt-6-sol':[2,0.2,10,true],
      'gpt-6-luna':[0.1,0.01,0.5,true],
      'gpt-5.6-sol':[5,0.5,30,true],
      'gpt-5.6-terra':[2,0.2,12,true],
      'gpt-5.6-luna':[0.2,0.02,1.2,true],
      'gpt-5.5':[5,0.5,30,true]
    }
  };
  for (const provider of Object.keys(expected)) {
    assert.equal(actual[provider].as_of, '2026-12-22');
    assert.deepEqual(Object.keys(actual[provider].models).sort(), Object.keys(expected[provider]).sort());
    for (const [model, values] of Object.entries(expected[provider])) {
      const rate = Object.fromEntries([...fields[provider], 'at_least'].slice(0, values.length).map((field, i) => [field, values[i]]));
      for (const suffix of ['', '-20261201', '[1m]', '-20261201[1m]'])
        assert.deepEqual(U.priceFor(actual, provider, model + suffix), rate, model + suffix);
    }
  }
});
const periodNow = new Date('2026-11-30T12:00:00Z');
const periodDays = {today:'2026-11-30', seven:'2026-11-25', thirty:'2026-11-05'};
const periodFlags = {today:[true,true,true], seven:[false,true,true], thirty:[false,false,true]};
const markedPrices = {claude:prices.claude, codex:{models:{c:prices.codex.models.c, marked:{input:1,cached_input:1,output:1,at_least:true}}}};
test('atLeast is set per period and only by marked models with tokens', () => {
  const run = (day, models, extra) => U.calculate([{usage:{days:{[day]:models}}, ...extra}], markedPrices, periodNow).atLeast;
  for (const [period, day] of Object.entries(periodDays)) {
    const [today, seven, thirty] = periodFlags[period];
    assert.deepEqual(run(day, {'codex/marked':{input:1}}), {today,seven,thirty});
    assert.deepEqual(run(day, {'codex/marked':{input:1}}, {historyOnly:true,cached:true}), {today,seven,thirty});
  }
  const none = {today:false,seven:false,thirty:false};
  assert.deepEqual(run(periodDays.today, {'codex/marked':{input:0}, 'codex/c':{input:5}, 'codex/unknown':{input:5}}), none);
  assert.deepEqual(run('2026-10-01', {'codex/marked':{input:1}}), none);
});
test('missing names models above five percent of the tokens per period', () => {
  const run = (day, models, extra) => U.calculate([{usage:{days:{[day]:models}}, ...extra}], prices, periodNow).missing;
  for (const [period, day] of Object.entries(periodDays)) {
    assert.deepEqual(run(day, {'claude/m':{input:95}, 'claude/new':{input:5}}), {today:[],seven:[],thirty:[]});
    const [today, seven, thirty] = periodFlags[period].map(on => on ? ['new'] : []);
    for (const extra of [{}, {historyOnly:true,cached:true}])
      assert.deepEqual(run(day, {'claude/m':{input:949}, 'claude/new':{input:51}}, extra), {today,seven,thirty});
  }
  const mixed = U.calculate([{usage:{days:{
    [periodDays.today]:{'claude/new':{input:10}}, [periodDays.seven]:{'claude/m':{input:90}}, [periodDays.thirty]:{'claude/m':{input:900}}
  }}}], prices, periodNow).missing;
  assert.deepEqual(mixed, {today:['new'],seven:['new'],thirty:[]});
});
test('missing counts every Claude field and never counts Codex cached input twice', () => {
  const run = models => U.calculate([{usage:{days:{[periodDays.today]:models}}}], prices, periodNow).missing.today;
  assert.deepEqual(run({'codex/c':{input:95,cached_input:95}, 'codex/new':{input:5,cached_input:5}}), []);
  assert.deepEqual(run({'codex/c':{input:94,cached_input:94}, 'codex/new':{input:5,cached_input:5}}), ['new']);
  assert.deepEqual(run({'claude/m':{input:19,output:19,cache_read:19,cache_write_5m:19,cache_write_1h:19}, 'claude/new':{cache_read:5}}), []);
  assert.deepEqual(run({'claude/m':{input:10}, 'claude/a':{input:1}, 'codex/b':{input:3}, 'claude/c':{input:2}}), ['b','c','a']);
});
test('missing joins date and context variants while unpriced keeps them apart', () => {
  const models = {'claude/foo':{input:1}, 'claude/foo[1m]':{input:2}, 'claude/foo-20261201':{input:3}, 'claude/bar':{input:5}, 'claude/m':{input:100}};
  const v = U.calculate([{usage:{days:{[periodDays.today]:models}}}], prices, periodNow);
  // The sum of 6 puts foo before bar; no single variant would.
  assert.deepEqual(v.missing, {today:['foo','bar'],seven:['foo','bar'],thirty:['foo','bar']});
  assert.deepEqual(v.unpriced, ['claude/bar','claude/foo-20261201','claude/foo[1m]','claude/foo']);
});
test('missing price text shows two names and the remaining count', () => {
  assert.equal(U.missingText(['a']), 'price missing for a');
  assert.equal(U.missingText(['a','b']), 'price missing for a, b');
  assert.equal(U.missingText(['a','b','c']), 'price missing for a, b and 1 more');
  assert.equal(U.missingText([]), ''); assert.equal(U.missingText(undefined), '');
});
const spendNow = Date.parse('2026-12-10T12:00:00Z');
const pool = (total_cents, remaining_cents, observed_at = '2026-12-10T11:00:00Z') => ({pool:'claude-1', status:'ok', reading:{total_cents, remaining_cents, observed_at}});
const jevMonth = (month_usd, scope = 'ALL MACHINES') => ({present:true, month_usd, scope});
test('real spend shows credits and Jev as separate amounts with two decimals', () => {
  const text = (credits, jev) => U.realSpend(credits, jev, spendNow).text;
  assert.equal(text([pool(5000, 4000), pool(2000, 1500)], jevMonth(2)), 'Real API spend: credits used $15.00 · Jev this month $2.00');
  assert.equal(text([pool(500000, 100000)], null), 'Real API spend: credits used $4,000.00');
  assert.equal(text([], jevMonth(20)), 'Real API spend: Jev this month $20.00');
  assert.equal(text([], jevMonth(0)), 'Real API spend: Jev this month $0.00');
  assert.equal(text([pool(1000, 1000)], jevMonth(null)), 'Real API spend: credits used $0.00');
  for (const jev of [null, undefined, jevMonth(null), {present:false, month_usd:null, scope:'0 OF 0 MACHINES'}])
    assert.deepEqual(U.realSpend([], jev, spendNow), {text:'', readAt:null});
});
test('real spend marks a pool without a reading and never goes below zero', () => {
  const run = credits => U.realSpend(credits, null, spendNow);
  const unread = {pool:'claude-2', status:'unavailable'};
  assert.equal(run([pool(5000, 4000), unread]).text, 'Real API spend: credits used at least $10.00');
  for (const bad of [pool(5000, 1000, '2026-12-10T13:00:00Z'), pool(5000, 1000, 'bad'), pool(5000, null)])
    assert.equal(run([pool(5000, 4000), bad]).text, 'Real API spend: credits used at least $10.00');
  assert.deepEqual(run([unread]), {text:'', readAt:null});
  assert.equal(run([pool(1000, 3000), pool(5000, 4000)]).text, 'Real API spend: credits used $10.00');
});
test('real spend keeps the oldest reading time in the sum', () => {
  const rows = [pool(1000, 0), pool(1000, 0, '2026-12-08T12:00:00.123456Z'), pool(1000, 0, '2026-12-09T12:00:00Z'), pool(1000, 0, 'bad')];
  assert.equal(U.realSpend(rows, null, spendNow).readAt, Date.parse('2026-12-08T12:00:00.123Z'));
});
test('real spend marks an incomplete Jev month from the Jev card data', () => {
  const Jev = require('../lib/jev.js');
  const record = {v:1,present:true,status:'ok',scanned_at:spendNow / 1000,day_utc:'2026-12-10',month_utc:'2026-12',complete:true,monthly_cap_usd:null,
    cap_source:null,month_to_date_usd:3,today:{decisions:0,provider_calls:0,cached:0,denied:0,cost_usd:0},
    days:Array.from({length:7}, (_, i) => ({date:'2026-12-' + String(i + 4).padStart(2, '0'), decisions:0})),error:null};
  const text = entries => U.realSpend([], Jev.build(entries, spendNow), spendNow).text;
  assert.equal(text([{name:'A', jev:record}]), 'Real API spend: Jev this month $3.00');
  assert.equal(text([{name:'A', jev:{...record, complete:false}}]), 'Real API spend: Jev this month at least $3.00');
  assert.equal(text([{name:'A', jev:record}, {name:'B', jev:null}]), 'Real API spend: Jev this month at least $3.00');
  assert.equal(text([{name:'A', jev:null}]), '');
});
