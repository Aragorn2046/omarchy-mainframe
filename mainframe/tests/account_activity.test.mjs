import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const A = createRequire(import.meta.url)('../lib/account_activity.js');
const now = Date.parse('2026-11-28T12:00:00Z');
const c = 'claude:id:0123456789abcdef', d = 'claude:email:0123456789abcdef', x = 'codex:dir:0123456789abcdef';
const cards = [{name:'Zulu',provider:'claude',accountKeys:[c]}, {name:'alpha',provider:'claude',accountKeys:[c]}, {name:'Code',provider:'codex',accountKeys:[x]}];
function entry(accounts, extra={}) { return {host:'Day',local:true,usage:{scanned_at:new Date(now).toISOString(), accounts, ...extra}}; }
test('one owner, alias, shared scale and conserved footer', () => {
  const a = A.build([entry({'2026-11-25T12':{[c]:{input:100,output:10,cache_read:5},[d]:{input:7},'claude:unknown':{input:3},[x]:{input:20,output:4,cached_input:15}},'2026-11-27T12':{[c]:{input:10}}})],cards,now);
  assert.deepEqual(a.dates,['2026-11-25','2026-11-26','2026-11-27','2026-11-28']);
  assert.deepEqual(a.cards[1].days.map(d=>d.tokens),[115,0,10,0]);
  assert.equal(a.cards[0],undefined); assert.deepEqual(a.aliases[0],{sameAccountAs:'alpha'});
  assert.equal(a.peak.claude,115); assert.equal(a.other.claude[0].total,7); assert.equal(a.unknown.claude.total,3);
  assert.equal(a.cards[2].total,24); assert.equal(a.cards[2].days[0].fields.cached_input,15);
  assert.equal(a.footer.claude.total,135); assert.equal(a.footer.claude.parts.reduce((n,p)=>n+p.total,0)+a.footer.claude.unknown+a.footer.claude.other,a.footer.claude.total);
  const same = A.build([entry({'2026-11-28T12':{[c]:{input:1}}})],[{name:'A',provider:'claude',accountKeys:[c]},{name:'a',provider:'claude',accountKeys:[c]}],now);
  assert.equal(same.cards[0].total,1); assert.equal(same.aliases[1].sameAccountAs,'A');
});
test('other accounts are individually sorted with a merged rest', () => {
  const accounts={}; for(let i=1;i<=6;i++) accounts['claude:id:'+String(i).padStart(16,'0')]={input:i};
  const a=A.build([entry({'2026-11-28T12':accounts})],[],now);
  assert.deepEqual(a.other.claude.map(s=>s.label),['Other account 1','Other account 2','Other account 3','Other account 4','Other accounts (rest)']);
  assert.deepEqual(a.other.claude.map(s=>s.total),[6,5,4,3,3]); assert.equal(a.footer.claude.other,21);
});
test('scope reports absent, stale, missing, partial and local hosts', () => {
  const none=A.build([{host:'Day',usage:null},{host:'Dawn',usage:{}}],[],now);
  assert.equal(none.scope.short,'NO ACCOUNT DATA'); assert.equal(none.scope.label,'No machine has reported per-account usage yet · missing Day, Dawn');
  const base=entry({}, {partial:true}); assert.equal(A.build([base],[],now).scope.short,'THIS MACHINE ONLY');
  let r=A.build([base,{host:'Dawn',usage:{accounts:{},scanned_at:'2026-01-01'},status:'offline'},{host:'Dusk',usage:null}],[],now);
  assert.equal(r.scope.short,'2 OF 3 MACHINES'); assert.deepEqual(r.scope.stale,['Dawn']); assert.equal(r.scope.partial,true); assert.match(r.scope.label,/missing Dusk · stale Dawn/);
  r=A.build([base,{host:'Dawn',usage:{accounts:{},scanned_at:new Date(now).toISOString()}}],[],now); assert.equal(r.scope.short,'ALL MACHINES');
});
test('validation precedes caps and overflow is conserved', () => {
  const accountKeys={}; for(let i=0;i<65;i++) accountKeys['claude:id:'+i.toString(16).padStart(16,'0')]={input:1};
  accountKeys[Object.keys(accountKeys)[0]]={input:1e13+1,output:-1,cache_read:Infinity,cache_write_5m:4};
  let r=A.build([entry({'2026-11-28T12':accountKeys})],[],now); assert.equal(r.footer.claude.total,68); assert.equal(r.peak.claude,61); assert.equal(r.scope.partial,true); assert.equal(r.scope.ignored,4);
  assert.equal(r.other.claude.at(-1).label, 'Other accounts (rest)');
  const hours={}; for(let i=0;i<401;i++) hours['z'+String(i).padStart(3,'0')]={}; hours['2026-11-28T12']={[c]:{input:10}};
  r=A.build([entry(hours)],cards,now); assert.deepEqual(r.dates,['2026-11-28']); assert.equal(r.footer.claude.total,10); assert.equal(r.scope.ignored,401); assert.equal(r.scope.partial,true);
  r=A.build([entry({'2026-11-28T12':{[c]:{input:-1}}})],cards,now); assert.equal(r.scope.partial,true); assert.equal(r.scope.ignored,1);
  r=A.build([entry({'2026-11-15T12':{[c]:{input:1}}})],cards,now); assert.equal(r.dates.length,14);
});
test('connected cards have one owner for all keys', () => {
  const group = [{name:'Zulu',provider:'claude',accountKeys:[c,d]}, {name:'Alpha',provider:'claude',accountKeys:[c]}];
  const r = A.build([entry({'2026-11-28T12':{[c]:{input:10},[d]:{input:20}}})],group,now);
  assert.equal(r.cards[0].total,30); assert.equal(r.cards[1],undefined); assert.equal(r.aliases[1].sameAccountAs,'Zulu'); assert.equal(r.footer.claude.total,30);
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
  assert.deepEqual(result.aliases,{}); assert.equal(result.other.claude[0].label,'Other account (ambiguous e-mail)');
  assert.equal(result.other.claude[0].total,7); assert.equal(result.footer.claude.total,37);
  const unique=A.build([entry({'2026-11-28T12':{[d]:{input:7}}})],[rows[0]],now);
  assert.equal(unique.cards[0].total,7);
  const transitive=[{name:'A',provider:'claude',accountKeys:[c,b,d]}, {name:'Alias',provider:'claude',accountKeys:[c]}];
  const mixed=A.build([entry({'2026-11-28T12':{[d]:{input:9}}})],transitive,now);
  assert.equal(mixed.other.claude[0].label,'Other account (ambiguous e-mail)'); assert.equal(mixed.other.claude[0].total,9);
});
test('valid hours outside the date axis do not mark data partial', () => {
  const result=A.build([entry({'2026-11-14T12':{[c]:{input:1}},'2026-11-29T01':{[c]:{input:2}},'2026-11-28T12':{[c]:{input:3}}})],cards,now);
  assert.equal(result.scope.ignored,0); assert.equal(result.scope.partial,false); assert.equal(result.footer.claude.total,3);
});
test('caps apply per provider only to keys without cards, after validation', () => {
  const data={};
  for (const provider of ['claude','codex']) for (let i=0;i<65;i++) data[provider+':id:'+i.toString(16).padStart(16,'0')]={input:1};
  data[c]={input:10}; data[x]={input:20}; data['claude:unknown']={input:30}; data['codex:unknown']={input:40};
  const result=A.build([entry({'2026-11-28T12':data})],cards,now);
  assert.equal(result.scope.ignored,2); assert.equal(result.cards[1].total,10); assert.equal(result.cards[2].total,20);
  assert.equal(result.unknown.claude.total,30); assert.equal(result.unknown.codex.total,40);
  assert.equal(result.footer.claude.total,105); assert.equal(result.footer.codex.total,125);
});
test('entry helper excludes the local host case insensitively', () => {
  const local={accounts:{'2026-11-28T12':{[c]:{input:4}}},scanned_at:new Date(now).toISOString()};
  const hosts=[{name:'dEsKtOp',ssh:'self'},{name:'Dawn',ssh:'other'}], remote={self:{usage:local},other:{usage:local}};
  const entries=A.entriesFor('Desktop',local,hosts,remote,{other:{phase:'error'}});
  assert.deepEqual(entries.map(e=>e.host),['Desktop','Dawn']); assert.equal(entries[1].status,'offline');
  assert.equal(A.build(entries,cards,now).footer.claude.total,8);
  assert.equal(A.build([entries[0],entries[0]],cards,now).footer.claude.total,8);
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
  const left=A.build(A.entriesFor('Host1',fixture.host1,[{name:'Host2',ssh:'h2'}],{h2:{usage:fixture.host2}},{}),rows,now);
  const right=A.build(A.entriesFor('Host2',fixture.host2,[{name:'Host1',ssh:'h1'}],{h1:{usage:fixture.host1}},{}),rows,now);
  assert.deepEqual(left.cards,right.cards); assert.deepEqual(left.footer,right.footer);
  for (const provider of ['claude','codex']) assert.equal(left.footer[provider].total,totals[provider]);
  assert.equal(left.cards[1].total,401); assert.equal(left.cards[1].days.find(day=>day.date==='2026-11-27').tokens,401);
  assert.equal(left.cards[0].total,284);
});

test('partial message reports up to three known host reasons', () => {
  const plain=A.build([entry({}, {partial:true})],[],now);
  assert.equal(plain.scope.partialText,'Some machines report incomplete data; totals may be low.');
  const entries=['One','Two','Three','Four'].map((host,i)=>({host,local:i===0,usage:{accounts:{},scanned_at:new Date(now).toISOString(),partial:true,reason:['index busy','lock unavailable','index too large','another'][i]}}));
  assert.equal(A.build(entries,[],now).scope.partialText,'Some machines report incomplete data; totals may be low. (One: index busy) (Two: lock unavailable) (Three: index too large)');
  assert.equal(A.build([entry({'2026-11-28T12':{[c]:{input:-1}}})],[],now).scope.partialText,plain.scope.partialText);
  assert.equal(A.build([{host:'Absent',usage:{partial:true,reason:'lock unavailable'}}],[],now).scope.partialText,'Some machines report incomplete data; totals may be low. (Absent: lock unavailable)');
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
    assert.equal(result.footer[rows[0].provider].total,5);
  }
  const rows=[{name:'no id',provider:'claude',accountKeys:[d]}, {name:'A',provider:'claude',accountKeys:[c,d]}, {name:'B',provider:'claude',accountKeys:['claude:id:1111111111111111',d]}];
  const result=A.build([entry({'2026-11-28T12':{[d]:{input:7}}})],rows,now);
  assert.equal(result.other.claude[0].label,'Other account (ambiguous e-mail)');
  assert.deepEqual(result.aliases,{});
});
test('scope distinguishes missing reports and missing account logs', () => {
  const result=A.build([{host:'No log',usage:{accounts:{},accounts_meta:{log:'absent'}}},{host:'OK',usage:{accounts:{},accounts_meta:{log:'ok'}}},{host:'Old',usage:{days:{}}}],[],now);
  assert.deepEqual(result.scope.untracked,['No log']); assert.deepEqual(result.scope.missing,['Old']);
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
test('log state and UTC log start produce provider-specific notes', () => {
  const usage=(meta,accounts={})=>({accounts,accounts_meta:meta,scanned_at:new Date(now).toISOString()});
  const r=A.build([
    {host:'Absent',usage:usage({log:'absent'},{'2026-11-23T10':{[c]:{input:1}},'2026-11-27T10':{[x]:{input:1}}})},
    {host:'Unsafe',usage:usage({log:'unsafe'})}, {host:'Error',usage:usage({log:'error'})},
    {host:'Started',usage:usage({log:'ok',log_since:'2026-11-25T23:30:00-02:00'})},
    {host:'Early',usage:usage({log:'ok',log_since:'2026-11-23T00:00:00Z'})},
    {host:'Invalid',usage:usage({log:'ok',log_since:'invalid'})}
  ],cards,now);
  const base='Account switches not tracked on: Absent (no account log), Unsafe (account log ignored: unsafe permissions), Error (account log unreadable).';
  assert.equal(r.scope.untrackedText.claude,base+' Account switches not tracked before 2026-11-26 on: Started.');
  assert.equal(r.scope.untrackedText.codex,base);
});
test('remote partial reasons are limited to 60 characters including ellipsis', () => {
  const reason='x'.repeat(61);
  const r=A.build([{host:'Remote',usage:{accounts:{},partial:true,reason}}],[],now);
  assert.equal(r.scope.partialText,'Some machines report incomplete data; totals may be low. (Remote: '+ 'x'.repeat(59)+'…)');
  const exact=A.build([{host:'Remote',usage:{accounts:{},partial:true,reason:'x'.repeat(60)}}],[],now);
  assert.ok(exact.scope.partialText.endsWith('x'.repeat(60)+')'));
});
