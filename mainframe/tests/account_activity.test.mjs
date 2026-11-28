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
