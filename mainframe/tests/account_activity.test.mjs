import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const A = createRequire(import.meta.url)('../lib/account_activity.js');
const now = Date.parse('2026-11-28T12:00:00Z');
const c = 'claude:id:0123456789abcdef', d = 'claude:email:0123456789abcdef', x = 'codex:dir:0123456789abcdef';
const cards = [{name:'One',provider:'claude',accountKeys:[c]}, {name:'Duplicate',provider:'claude',accountKeys:[c]}, {name:'Code',provider:'codex',accountKeys:[x]}];
function entry(accounts, extra={}) { return {host:'Day',local:true,usage:{scanned_at:new Date(now).toISOString(), accounts, ...extra}}; }
test('mapping, zero days, shared scale, field rules and distinct footer totals', () => {
  const a = A.build([entry({'2026-11-25T12':{[c]:{input:100,output:10,cache_read:5},[d]:{input:7},'claude:unknown':{input:3},[x]:{input:20,output:4,cached_input:15}},'2026-11-27T12':{[c]:{input:10}}})],cards,now);
  assert.deepEqual(a.dates,['2026-11-25','2026-11-26','2026-11-27','2026-11-28']);
  assert.deepEqual(a.cards[0].days.map(d=>d.tokens),[115,0,10,0]);
  assert.equal(a.cards[1].total,125); assert.equal(a.peak.claude,115); assert.equal(a.other.claude.total,7); assert.equal(a.unknown.claude.total,3);
  assert.equal(a.cards[2].total,24); assert.equal(a.cards[2].days[0].fields.cached_input,15);
  assert.equal(a.footer.claude.total,135); assert.equal(a.footer.claude.parts.reduce((n,p)=>n+p.total,0)+a.footer.claude.unknown+a.footer.claude.other,a.footer.claude.total);
});
test('scope reports stale, missing, partial and local hosts', () => {
  const base = entry({}, {partial:true});
  assert.equal(A.build([base],[],now).scope.short,'THIS MACHINE ONLY');
  let r=A.build([base,{host:'Dawn',usage:{accounts:{},scanned_at:'2026-01-01'},status:'offline'},{host:'Dusk',usage:null}],[],now);
  assert.equal(r.scope.short,'2 OF 3 MACHINES'); assert.deepEqual(r.scope.stale,['Dawn']); assert.equal(r.scope.partial,true); assert.match(r.scope.label,/missing Dusk · stale Dawn/);
  r=A.build([base,{host:'Dawn',usage:{accounts:{},scanned_at:new Date(now).toISOString()}}],[],now); assert.equal(r.scope.short,'ALL MACHINES');
  assert.equal(A.build([base,{host:'Dawn',usage:null}],[],now).scope.short,'THIS MACHINE ONLY');
});
test('invalid data ignored, no tokens gives empty axis, old data limited to fourteen days', () => {
  let r=A.build([entry({'2026-11-28T12':{'garbage':{input:5},[c]:{input:-1,output:Infinity}},'bad':{[c]:{input:50}}})],cards,now); assert.deepEqual(r.dates,[]); assert.equal(r.footer.claude.total,0);
  r=A.build([entry({'2026-11-15T12':{[c]:{input:1}}})],cards,now); assert.equal(r.dates.length,14);
});
test('UTC hour is assigned to viewer local date', () => {
  const old=process.env.TZ; process.env.TZ='America/Los_Angeles';
  try { const r=A.build([entry({'2026-11-28T01':{[c]:{input:1}}})],cards,now); assert.equal(r.dates[0],'2026-11-27'); } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ=old; }
});
