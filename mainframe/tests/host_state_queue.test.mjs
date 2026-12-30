import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createRequire} from 'node:module';

const UsageValue = createRequire(import.meta.url)('../lib/usage_value.js');
const Hosts = createRequire(import.meta.url)('../lib/hosts.js');

const source = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
function shellFunction(name) {
  return source.match(new RegExp('  function ' + name + '\\([^]*?\\n  \\}'))[0];
}

test('a backed-off invalidation does not block unrelated state writes', () => {
  const context = {hostStateReady:true, stateWriter:{running:false}, stateTask:null, quitting:false,
    stateShutdownExpired:false, pendingInvalidations:{bad:1}, pendingActivations:{good:{os:'linux'}},
    dirtyUsage:{other:{days:{}}}, stateAttempts:{'i:bad':100000}, pruneUsageNeeded:false,
    warningState:{}, savedWarnings:'{}',
    fleet:{hosts:[{ssh:'good'},{ssh:'other'}]},
    copyMap:map=>({...map}), Date:{now:()=>100001}, Quickshell:{shellDir:'/app'}};
  runInNewContext(shellFunction('pumpState') + '\npumpState()', context);
  assert.equal(context.stateTask.action, 'activate-host');
  assert.equal(context.stateTask.alias, 'good');
  context.stateTask = null; context.stateWriter.running = false; context.pendingActivations = {bad:{os:'linux'}};
  runInNewContext('pumpState()', context);
  assert.equal(context.stateTask.action, 'cache-usage');
  assert.equal(context.stateTask.name, 'other');
});

test('malformed hosts wait for correction before queued state writes', () => {
  const context = {hostStateReady:true, stateWriter:{running:false}, stateTask:null, quitting:false,
    stateShutdownExpired:false, pendingInvalidations:{}, pendingActivations:{bad:{os:'windows'}},
    dirtyUsage:{bad:{days:{}},good:{days:{}}}, stateAttempts:{}, pruneUsageNeeded:false,
    warningState:{}, savedWarnings:'{}',
    fleet:{hosts:[{ssh:'good'}]}, copyMap:map=>({...map}), Date:{now:()=>100001}, Quickshell:{shellDir:'/app'}};
  runInNewContext(shellFunction('pumpState') + '\npumpState()', context);
  assert.equal(context.stateTask.action, 'cache-usage');
  assert.equal(context.stateTask.name, 'good');
  context.stateTask = null; context.stateWriter.running = false; context.dirtyUsage = {bad:{days:{}}};
  runInNewContext('pumpState()', context);
  assert.equal(context.stateTask, null);
  context.fleet.hosts.push({ssh:'bad',os:'windows'});
  runInNewContext('pumpState()', context);
  assert.equal(context.stateTask.action, 'activate-host');
  assert.equal(context.stateTask.alias, 'bad');
});

test('later host-state reads refresh records and preserve unsaved changes', () => {
  const context = {hostStateReady:false, deferredHosts:null, fleet:{}, pendingInvalidations:{gone:1},
    pendingActivations:{new:{os:'windows',at:10}}, dirtyUsage:{new:{days:{}}},
    usageCache:{new:{at:10,usage:{days:{}}}}, copyMap:map=>({...map}), refreshChrome:()=>{},
    Hosts:{setActivated:(fleet, records)=>{fleet.records = records;}}};
  runInNewContext(shellFunction('loadHostState') + '\nloadHostState({activatedHosts:{old:{os:"linux",at:1},gone:{os:"linux",at:1}},usageCache:{}})', context);
  assert.deepEqual(Object.keys(context.fleet.records).sort(), ['new','old']);
  runInNewContext('loadHostState({activatedHosts:{later:{os:"linux",at:2}},usageCache:{later:{at:2,usage:{days:{}}}}})', context);
  assert.deepEqual(Object.keys(context.fleet.records).sort(), ['later','new']);
  assert.deepEqual(Object.keys(context.usageCache).sort(), ['later','new']);
});

test('malformed OS keeps state until the host is fixed, without an SSH attempt', () => {
  const valid = {name:'PC',ssh:'pc',os:'windows',pending:true};
  const invalid = {...valid,os:'window'};
  const fleet = Hosts.createFleet('Local');
  Hosts.setActivated(fleet, {pc:{os:'windows',at:10}});
  Hosts.applyConfig(fleet, {hosts:[valid]}, 1);
  Hosts.setOverview(fleet, true, 2);
  assert.equal(Hosts.desired(fleet).length, 1);
  const usage = {days:{today:{}}};
  const context = {Hosts, fleet, hostStateReady:true, hostsInitialized:true, hostsSnapshot:'',
    pendingInvalidations:{}, pendingActivations:{}, activationErrors:{}, stateAttempts:{}, invalidationSerial:0,
    stateRevision:0, settingsOverlay:{message:''}, usageCache:{pc:{at:10,usage},gone:{at:10,usage}},
    dirtyUsage:{pc:usage,gone:usage}, remoteBuckets:{pc:{view:'old'}}, remoteSensorErrors:{pc:'old'},
    remoteLineAt:{pc:10}, pruneUsageNeeded:false, page:'overview', smokeMode:false,
    copyMap:map=>Object.assign(Object.create(null), map), refreshChrome:()=>{}, pumpState:()=>{},
    showSelected:()=>{}, syncRemotes:()=>{}, maybeSmokeTab:()=>{}};
  runInNewContext(shellFunction('pruneRemoteState') + '\n' + shellFunction('applyHostsText'), context);
  context.applyHostsText(JSON.stringify({hosts:[invalid]}), false);
  assert.match(context.settingsOverlay.message, /invalid host/);
  assert.equal(Hosts.sshArgv(invalid), null);
  assert.deepEqual(Hosts.desired(fleet), []);
  assert.deepEqual(Object.keys(context.pendingInvalidations), []);
  assert.equal(fleet.activated.pc.os, 'windows');
  assert.equal(context.usageCache.pc.usage, usage);
  assert.equal(context.dirtyUsage.pc, usage);
  assert.equal(context.usageCache.gone, undefined);
  assert.equal(context.dirtyUsage.gone, undefined);
  assert.equal(context.remoteBuckets.pc, undefined);
  context.applyHostsText(JSON.stringify({hosts:[valid]}), false);
  assert.equal(fleet.sessions.pc.activated, true);
  assert.equal(context.usageCache.pc.usage, usage);
  context.applyHostsText(JSON.stringify({hosts:[invalid]}), false);
  context.applyHostsText(JSON.stringify({hosts:[]}), false);
  assert.ok(context.pendingInvalidations.pc);
  assert.equal(fleet.activated.pc, undefined);
  assert.equal(context.usageCache.pc, undefined);
  assert.equal(context.dirtyUsage.pc, undefined);
  context.applyHostsText(JSON.stringify({hosts:[valid]}), false);
  assert.equal(fleet.sessions.pc.activated, false);
});

test('rememberUsage avoids scan-only writes and preserves cached day data', () => {
  const first = {scanned_at:'first',days:{today:{b:2,a:1}},accounts:{}};
  const context = {fleet:{hosts:[{name:'One',ssh:'one'},{name:'Windows',ssh:'win',os:'windows'}]},
    usageCache:{one:{at:1000000,usage:first}}, dirtyUsage:{}, UsageValue,
    copyMap:map=>({...map}), writes:0, pumpState:()=>{context.writes++;}};
  runInNewContext(shellFunction('rememberUsage'), context);
  context.rememberUsage('one', {accounts:{},days:{today:{a:1,b:2}},scanned_at:'later'}, 1000001);
  assert.equal(context.writes, 0); assert.equal(context.usageCache.one.usage, first);
  for (const empty of [{}, {days:{}}, {error:'failed'}, {days:{},error:'failed'}]) {
    context.rememberUsage('one', empty, 2000000);
    assert.equal(context.writes, 0); assert.equal(context.usageCache.one.usage, first);
  }
  context.rememberUsage('one', {...first, scanned_at:'clock stepped back'}, 999000);
  assert.equal(context.writes, 0);
  const changed = {days:{today:{a:3}}};
  context.rememberUsage('one', changed, 1000002);
  assert.equal(context.writes, 1); assert.equal(context.dirtyUsage.one, changed);
  context.rememberUsage('win', changed, 1000003);
  assert.equal(context.writes, 1);
  context.rememberUsage('one', {...changed, scanned_at:'later'}, 1300002);
  assert.equal(context.writes, 2);
});
