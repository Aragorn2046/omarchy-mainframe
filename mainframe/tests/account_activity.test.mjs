import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const A = createRequire(import.meta.url)('../lib/account_activity.js');
const now = Date.parse('2026-11-28T12:00:00Z');
const c = 'claude:id:0123456789abcdef', d = 'claude:email:0123456789abcdef', x = 'codex:dir:0123456789abcdef';
const cards = [{name:'Zulu',provider:'claude',accountKeys:[c]}, {name:'alpha',provider:'claude',accountKeys:[c]}, {name:'Code',provider:'codex',accountKeys:[x]}];
function total(result, rows, provider) { return Object.entries(result.cards).reduce((sum, [i, card]) => sum + (rows[i].provider === provider ? card.total : 0), 0) + result.unknown[provider].total + result.other[provider].reduce((sum, item) => sum + item.total, 0); }
function entry(accounts, extra={}) { return {host:'Day',local:true,usage:{scanned_at:new Date(now).toISOString(), accounts, ...extra}}; }
test('one owner, alias, shared scale and conserved totals', () => {
  const a = A.build([entry({'2026-11-25T12':{[c]:{input:100,output:10,cache_read:5},[d]:{input:7},'claude:unknown':{input:3},[x]:{input:20,output:4,cached_input:15}},'2026-11-27T12':{[c]:{input:10}}})],cards,now);
  assert.deepEqual(a.dates,['2026-11-25','2026-11-26','2026-11-27','2026-11-28']);
  assert.deepEqual(a.cards[1].days.map(d=>d.tokens),[115,0,10,0]);
  assert.equal(a.cards[0],undefined); assert.deepEqual(a.aliases[0],{sameAccountAs:'alpha'});
  assert.equal(a.peak.claude,115); assert.equal(a.other.claude[0].total,7); assert.equal(a.unknown.claude.total,3);
  assert.equal(a.cards[2].total,24); assert.equal(a.cards[2].days[0].fields.cached_input,15);
  assert.equal(total(a,cards,'claude'),135); assert.equal('footer' in a,false); assert.deepEqual(Object.keys(a.scope).sort(),['missing','partial','partialHosts','reported','short']);
  const same = A.build([entry({'2026-11-28T12':{[c]:{input:1}}})],[{name:'A',provider:'claude',accountKeys:[c]},{name:'a',provider:'claude',accountKeys:[c]}],now);
  assert.equal(same.cards[0].total,1); assert.equal(same.aliases[1].sameAccountAs,'A');
});
test('other accounts are individually sorted with a merged rest', () => {
  const accounts={}; for(let i=1;i<=6;i++) accounts['claude:id:'+String(i).padStart(16,'0')]={input:i};
  const a=A.build([entry({'2026-11-28T12':accounts})],[],now);
  assert.equal(a.other.claude.length,5); assert.ok(a.other.claude.every(s=>!('label' in s)));
  assert.deepEqual(a.other.claude.map(s=>s.total),[6,5,4,3,3]); assert.equal(total(a,[],'claude'),21);
});
test('ambiguous and overflow series retain base revision totals and peak', () => {
  const b='claude:id:bbbbbbbbbbbbbbbb', a='claude:id:aaaaaaaaaaaaaaaa';
  const rows=[{name:'A',provider:'claude',accountKeys:[a,d]}, {name:'B',provider:'claude',accountKeys:[b,d]}];
  const accounts={[d]:{input:13}};
  for (let i=1;i<=66;i++) accounts['claude:id:'+i.toString(16).padStart(16,'0')]={input:i<=6 ? 70-i : 1};
  const result=A.build([entry({'2026-11-28T12':accounts})],rows,now);
  // Recorded from revision 3b1b07d with this fixture.
  assert.deepEqual(result.other.claude.map(s=>s.total),[13,69,68,67,66,189]);
  assert.equal(result.peak.claude,189);
  assert.ok(result.other.claude.every(s=>!('label' in s)));
});
test('scope reports absent, missing and local hosts', () => {
  const none=A.build([{host:'Day',usage:null},{host:'Dawn',usage:{}}],[],now);
  assert.equal(none.scope.short,'NO ACCOUNT DATA'); assert.deepEqual(none.scope.missing,['Day','Dawn']); assert.deepEqual(none.scope.reported,[]);
  const base=entry({}, {partial:true}); assert.equal(A.build([base],[],now).scope.short,'THIS MACHINE ONLY');
  let r=A.build([base,{host:'Dawn',usage:{accounts:{},scanned_at:'2026-01-01'},status:'offline'},{host:'Dusk',usage:null}],[],now);
  assert.equal(r.scope.short,'2 OF 3 MACHINES'); assert.deepEqual(r.scope.reported,['Day','Dawn']); assert.deepEqual(r.scope.missing,['Dusk']);
  r=A.build([base,{host:'Dawn',usage:{accounts:{},scanned_at:new Date(now).toISOString()}}],[],now); assert.equal(r.scope.short,'ALL MACHINES');
});
test('validation precedes caps and overflow is conserved', () => {
  const accountKeys={}; for(let i=0;i<65;i++) accountKeys['claude:id:'+i.toString(16).padStart(16,'0')]={input:1};
  accountKeys[Object.keys(accountKeys)[0]]={input:1e13+1,output:-1,cache_read:Infinity,cache_write_5m:4};
  let r=A.build([entry({'2026-11-28T12':accountKeys})],[],now); assert.equal(total(r,[],'claude'),68); assert.equal(r.peak.claude,61);
  assert.deepEqual(r.other.claude.map(s=>s.total), [4,1,1,1,61]);
  const hours={}; for(let i=0;i<401;i++) hours['z'+String(i).padStart(3,'0')]={}; hours['2026-11-28T12']={[c]:{input:10}};
  r=A.build([entry(hours)],cards,now); assert.deepEqual(r.dates,['2026-11-28']); assert.equal(total(r,cards,'claude'),10);
  r=A.build([entry({'2026-11-28T12':{[c]:{input:-1}}})],cards,now); assert.equal(total(r,cards,'claude'),0);
  r=A.build([entry({'2026-11-15T12':{[c]:{input:1}}})],cards,now); assert.equal(r.dates.length,14);
});
test('connected cards have one owner for all keys', () => {
  const group = [{name:'Zulu',provider:'claude',accountKeys:[c,d]}, {name:'Alpha',provider:'claude',accountKeys:[c]}];
  const r = A.build([entry({'2026-11-28T12':{[c]:{input:10},[d]:{input:20}}})],group,now);
  assert.equal(r.cards[0].total,30); assert.equal(r.cards[1],undefined); assert.equal(r.aliases[1].sameAccountAs,'Zulu'); assert.equal(total(r,group,'claude'),30);
});
test('UTC dates are invariant across time zones', () => {
  const source = readFileSync(new URL('../lib/account_activity.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\.(?:get|set)(?:FullYear|Month|Date|Hours)\s*\(/);
  assert.match(source, /hour\.slice\(0, 10\)/);
  assert.equal(A.build([entry({'2026-11-28T01':{[c]:{input:1}}})],cards,now).dates[0], '2026-11-28');
});
test('distinct IDs sharing an email remain separate and email usage is ambiguous', () => {
  const b='claude:id:1111111111111111';
  const rows=[{name:'A',provider:'claude',accountKeys:[c,d]}, {name:'B',provider:'claude',accountKeys:[b,d]}];
  const result=A.build([entry({'2026-11-28T12':{[c]:{input:10},[b]:{input:20},[d]:{input:7}}})],rows,now);
  assert.equal(result.cards[0].total,10); assert.equal(result.cards[1].total,20);
  assert.deepEqual(result.aliases,{}); assert.equal(result.other.claude.length,1);
  assert.equal(result.other.claude[0].total,7); assert.equal(total(result,rows,'claude'),37);
  const unique=A.build([entry({'2026-11-28T12':{[d]:{input:7}}})],[rows[0]],now);
  assert.equal(unique.cards[0].total,7);
  const transitive=[{name:'A',provider:'claude',accountKeys:[c,b,d]}, {name:'Alias',provider:'claude',accountKeys:[c]}];
  const mixed=A.build([entry({'2026-11-28T12':{[d]:{input:9}}})],transitive,now);
  assert.deepEqual(mixed.other.claude.map(s=>s.total),[9]);
});
test('valid hours outside the date axis are excluded', () => {
  const result=A.build([entry({'2026-11-14T12':{[c]:{input:1}},'2026-11-29T01':{[c]:{input:2}},'2026-11-28T12':{[c]:{input:3}}})],cards,now);
  assert.equal(total(result,cards,'claude'),3);
  assert.equal(result.scope.partial,false); assert.deepEqual(result.scope.partialHosts,[]);
});
test('caps apply per provider only to keys without cards, after validation', () => {
  const data={};
  for (const provider of ['claude','codex']) for (let i=0;i<65;i++) data[provider+':id:'+i.toString(16).padStart(16,'0')]={input:1};
  data[c]={input:10}; data[x]={input:20}; data['claude:unknown']={input:30}; data['codex:unknown']={input:40};
  const result=A.build([entry({'2026-11-28T12':data})],cards,now);
  assert.equal(result.cards[1].total,10); assert.equal(result.cards[2].total,20);
  assert.equal(result.unknown.claude.total,30); assert.equal(result.unknown.codex.total,40);
  assert.equal(total(result,cards,'claude'),105); assert.equal(total(result,cards,'codex'),125);
});
test('entry helper skips the local name and counts other duplicate names by SSH alias', () => {
  const local={accounts:{'2026-11-28T12':{[c]:{input:4}}},scanned_at:new Date(now).toISOString()};
  const hosts=[{name:'dEsKtOp',ssh:'self'},{name:'Dawn',ssh:'one'},{name:'DAWN',ssh:'two'}], remote={self:{usage:local},one:{usage:local},two:{usage:local}};
  const entries=A.entriesFor('Desktop',local,hosts,remote);
  assert.deepEqual(entries.map(e=>e.host),['Desktop','Dawn','DAWN']);
  assert.deepEqual(entries.slice(1).map(e=>e.alias),['one','two']); assert.equal('status' in entries[1],false);
  assert.equal(total(A.build(entries,cards,now),cards,'claude'),12);
  assert.equal(total(A.build([entries[0],entries[0]],cards,now),cards,'claude'),8);
});

test('same-name partial hosts are tracked by alias', () => {
  const hosts = [{name:'Same',ssh:'one'}, {name:'Same',ssh:'two'}];
  const usage = {accounts:{}, partial:true};
  const entries = A.entriesFor('Local', {accounts:{}}, hosts, {one:{usage},two:{usage}});
  const scope = A.build(entries, [], now).scope;
  assert.equal(scope.short, 'ALL MACHINES');
  assert.deepEqual(scope.reported, ['Local','Same','Same']);
  assert.deepEqual(scope.partialHosts, ['Same','Same']);
});

test('history and future cache timestamps keep the right account data', () => {
  const usage = {days:{'2026-11-28':{}},accounts:{'2026-11-28T12':{[c]:{input:5}}}};
  const cache = {w:{at:now-9*86400000,usage}, p:{at:now-9*86400000,usage}, a:{at:now-9*86400000,usage}, f:{at:now+86400000,usage}};
  const hosts = [{name:'Windows',ssh:'w',os:'windows'}, {name:'Pending',ssh:'p',pending:true},
    {name:'Active',ssh:'a'}, {name:'Future',ssh:'f'}];
  const sessions = {w:{},p:{activated:false},a:{phase:'unreachable'},f:{phase:'unreachable'}};
  const entries = A.entriesFor('Local', {accounts:{}}, hosts, {}, sessions, cache, now);
  assert.deepEqual(entries.map(e=>e.historyOnly || false), [false,true,true,false,false]);
  assert.equal(entries[3].usage, null); assert.equal(entries[4].usage, usage);
  assert.equal(total(A.build(entries,cards,now),cards,'claude'), 15);
  assert.equal(A.entriesFor('Local', null, hosts, {}, sessions, cache, now + 22*86400000)[1].historyOnly, true);
  assert.equal(A.entriesFor('Local', null, hosts, {}, sessions, cache, now + 22*86400000 + 1).some(e=>e.alias==='w'), false);
});

test('a failed live usage scan does not hide cached account activity', () => {
  const usage = {days:{'2026-11-28':{}},accounts:{'2026-11-28T12':{[c]:{input:5}}}};
  const hosts = [{name:'Remote',ssh:'r'}], sessions = {r:{phase:'connected',generation:2}}, cache = {r:{at:now,usage}};
  for (const live of [{}, {days:{}}, {error:'failed'}, {days:{},error:'failed'}]) {
    const entries = A.entriesFor('Local', {accounts:{}}, hosts, {r:{generation:2,usage:live}}, sessions, cache, now);
    assert.equal(entries[1].usage, usage); assert.equal(entries[1].cached, true);
    assert.equal(total(A.build(entries,cards,now),cards,'claude'),5);
  }
});
test('collector fixture conserves every hourly field and matches from either desktop', () => {
  const fixture=JSON.parse(readFileSync(new URL('./fixtures/usage-accounts-sample.json',import.meta.url),'utf8'));
  const a='claude:id:aaaaaaaaaaaaaaaa', b='claude:id:bbbbbbbbbbbbbbbb', codex='codex:dir:cccccccccccccccc';
  const rows=[{name:'A',provider:'claude',accountKeys:[a]}, {name:'B',provider:'claude',accountKeys:[b]}, {name:'Codex',provider:'codex',accountKeys:[codex]}];
  const totals={claude:0,codex:0};
  for (const usage of Object.values(fixture)) {
    const hourly={};
    for (const [quarter,models] of Object.entries(usage.days)) for (const [model,fields] of Object.entries(models)) {
      const provider=model.split('/')[0], hour=quarter.slice(0,13), perHour=hourly[hour] ||= {};
      for (const [field,value] of Object.entries(fields)) {
        const k=provider+':'+field; perHour[k]=(perHour[k]||0)+value;
        if (quarter.slice(0,10)>='2026-11-15' && quarter.slice(0,10)<='2026-11-28' && field!=='cached_input') totals[provider]+=value;
      }
    }
    for (const [hour,keys] of Object.entries(usage.accounts)) {
      const sums={}; for (const [key,fields] of Object.entries(keys)) for (const [field,value] of Object.entries(fields)) {
        const k=key.split(':')[0]+':'+field; sums[k]=(sums[k]||0)+value;
      }
      assert.deepEqual(sums,hourly[hour]); delete hourly[hour];
    }
    assert.deepEqual(hourly,{});
  }
  assert.deepEqual(Object.keys(fixture.host1.accounts['2026-11-27T09']).sort(),[a,'claude:unknown'].sort());
  assert.deepEqual(Object.keys(fixture.host1.accounts['2026-11-27T14']),[b]);
  const left=A.build(A.entriesFor('Host1',fixture.host1,[{name:'Host2',ssh:'h2'}],{h2:{usage:fixture.host2}}),rows,now);
  const right=A.build(A.entriesFor('Host2',fixture.host2,[{name:'Host1',ssh:'h1'}],{h1:{usage:fixture.host1}}),rows,now);
  assert.deepEqual(left.cards,right.cards);
  for (const provider of ['claude','codex']) { assert.equal(total(left,rows,provider),totals[provider]); assert.equal(total(right,rows,provider),totals[provider]); }
  assert.equal(left.cards[1].total,401); assert.equal(left.cards[1].days.find(day=>day.date==='2026-11-27').tokens,401);
  assert.equal(left.cards[0].total,284);
});

test('directory and unconflicted email identities group cards', () => {
  const cases = [
    [{name:'A',provider:'codex',accountKeys:[x]}, {name:'B',provider:'codex',accountKeys:[x]}],
    [{name:'A',provider:'claude',accountKeys:[d]}, {name:'B',provider:'claude',accountKeys:[d]}],
    [{name:'A',provider:'claude',accountKeys:[d]}, {name:'B',provider:'claude',accountKeys:[c,d]}]
  ];
  for (const rows of cases) {
    const key=rows[0].accountKeys[0], result=A.build([entry({'2026-11-28T12':{[key]:{input:5}}})],rows,now);
    assert.equal(Object.keys(result.cards).length,1); assert.equal(Object.keys(result.aliases).length,1);
    assert.equal(total(result,rows,rows[0].provider),5);
  }
  const rows=[{name:'no id',provider:'claude',accountKeys:[d]}, {name:'A',provider:'claude',accountKeys:[c,d]}, {name:'B',provider:'claude',accountKeys:['claude:id:1111111111111111',d]}];
  const result=A.build([entry({'2026-11-28T12':{[d]:{input:7}}})],rows,now);
  assert.deepEqual(result.other.claude.map(s=>s.total),[7]);
  assert.deepEqual(result.aliases,{});
});
test('scope distinguishes reported and missing hosts', () => {
  const result=A.build([{host:'No log',usage:{accounts:{},accounts_meta:{log:'absent'}}},{host:'OK',usage:{accounts:{},accounts_meta:{log:'ok'}}},{host:'Old',usage:{days:{}}}],[],now);
  assert.deepEqual(result.scope.reported,['No log','OK']); assert.deepEqual(result.scope.missing,['Old']);
});

test('partial usage without accounts marks the missing host', () => {
  const scope=A.build([{host:'Day',usage:{partial:true}}],[],now).scope;
  assert.equal(scope.partial,true); assert.deepEqual(scope.partialHosts,['Day']); assert.deepEqual(scope.missing,['Day']);
});
test('reporting usage partial marks its host', () => {
  const scope=A.build([{host:'Day',usage:{accounts:{},partial:true}}],[],now).scope;
  assert.equal(scope.partial,true); assert.deepEqual(scope.partialHosts,['Day']);
});
test('truncated account metadata marks its reporting host', () => {
  const scope=A.build([{host:'Dawn',usage:{accounts:{},accounts_meta:{truncated:true}}}],[],now).scope;
  assert.equal(scope.partial,true); assert.deepEqual(scope.partialHosts,['Dawn']);
});
test('truncated account metadata without accounts marks its missing host', () => {
  const scope=A.build([{host:'Dawn',usage:{accounts_meta:{truncated:true}}}],[],now).scope;
  assert.equal(scope.partial,true); assert.deepEqual(scope.partialHosts,['Dawn']); assert.deepEqual(scope.missing,['Dawn']);
});
test('invalid field values mark their host', () => {
  const scope=A.build([{host:'Day',usage:{accounts:{'2026-11-28T12':{[c]:{input:-1}}}}}],cards,now).scope;
  assert.equal(scope.partial,true); assert.deepEqual(scope.partialHosts,['Day']);
});
test('more than 400 valid hours marks the host', () => {
  // The normal 14-day axis has at most 336 hours. Expand it in an isolated copy
  // to exercise the otherwise unreachable cap without changing production rules.
  const source=readFileSync(new URL('../lib/account_activity.js',import.meta.url),'utf8').replace('var i = 13; i >= 0; i--','var i = 17; i >= 0; i--');
  const sandbox={module:{exports:{}}}; runInNewContext(source,sandbox);
  const hours={}; for (let i=0;i<401;i++) hours[new Date(now-i*3600000).toISOString().slice(0,13)]={};
  const scope=sandbox.module.exports.build([{host:'Dusk',usage:{accounts:hours}}],[],now).scope;
  assert.equal(scope.partial,true); assert.deepEqual(Array.from(scope.partialHosts),['Dusk']);
});
test('more than 64 unowned account keys marks their host', () => {
  const keys={}; for (let i=0;i<65;i++) keys['claude:id:'+i.toString(16).padStart(16,'0')]={input:1};
  const scope=A.build([{host:'Dawn',usage:{accounts:{'2026-11-28T12':keys}}}],[],now).scope;
  assert.equal(scope.partial,true); assert.deepEqual(scope.partialHosts,['Dawn']);
});
test('invalid input marks its entry and clean hosts stay unmarked', () => {
  const cases=[{'bad':{}},{'2026-02-30T12':{}},{'2026-11-28T12':null},{'2026-11-28T12':{'invalid':{}}},{'2026-11-28T12':{[c]:null}},{'2026-11-28T12':{[c]:{bad:1}}}];
  for (const accounts of cases) {
    const scope=A.build([{host:'Day',usage:{accounts}}],cards,now).scope;
    assert.equal(scope.partial,true); assert.deepEqual(scope.partialHosts,['Day']);
  }
  const clean=A.build([{host:'Day',usage:{accounts:{'2026-11-28T12':{[c]:{input:1}}}}},{host:'Dawn',usage:{accounts:{'2026-11-14T12':null}}}],cards,now).scope;
  assert.equal(clean.partial,false); assert.deepEqual(clean.partialHosts,[]);
});
test('partial hosts preserve entry order and deduplicate, including fallback names', () => {
  const scope=A.build([{host:'Dawn',usage:{partial:true}},{host:'Day',usage:{accounts:{},partial:true}},{host:'Dawn',usage:{accounts:{},partial:true}},{usage:{partial:true}},{usage:{partial:true}}],[],now).scope;
  assert.equal(scope.partial,true); assert.deepEqual(scope.partialHosts,['Dawn','Day','this machine']);
});


test('provider axes trim independently across cards, unknown and other', () => {
  const rows=[{name:'Claude',provider:'claude',accountKeys:[c]}, {name:'Codex',provider:'codex',accountKeys:[x]}];
  const r=A.build([entry({'2026-11-23T10':{[c]:{input:3},'claude:unknown':{input:1}},'2026-11-27T10':{[x]:{input:2},'codex:unknown':{input:1},'codex:id:aaaaaaaaaaaaaaaa':{input:4}}})],rows,now);
  assert.equal(r.providerDates.claude.length,6); assert.equal(r.providerDates.codex.length,2);
  assert.deepEqual(r.cards[0].days.map(d=>d.tokens),[3,0,0,0,0,0]);
  assert.deepEqual(r.cards[1].days.map(d=>d.tokens),[2,0]);
  assert.equal(r.unknown.claude.days.length,6); assert.equal(r.unknown.codex.days.length,2);
  assert.equal(r.other.codex[0].days.length,2);
  assert.deepEqual(A.build([entry({'2026-11-28T12':{[c]:{input:1}}})],rows,now).providerDates.codex,[]);
});
