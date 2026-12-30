import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const A = require('../lib/agents.js');
const Arrange = require('../lib/arrange.js');
const H = require('../lib/hosts.js');
const Warnings = require('../lib/warnings.js');
const now = Date.parse('2026-11-01T12:00:00Z');
const creditReading = {remaining_cents:5001, total_cents:9000, expires_at:'2026-11-07', observed_at:'2026-10-31T12:00:00Z'};
const unavailableCredits = ['claude-1','claude-2','openai-1'].map(pool => ({pool, status:'unavailable'}));

test('visible cards share the freshest reading for each account and window', () => {
  const hour = 3600000;
  const resetsAt = new Date(now + 4 * 24 * hour).toISOString();
  const id = 'claude:id:1111111111111111', email = 'claude:email:2222222222222222';
  const weekly = {label:'Weekly', title:'This week', resetsAt};
  const reports = [
    {id:'older', provider:'claude', name:'Older', limitsFetchedAt:now - hour, accountKeys:[id, email],
      limits:[{...weekly, percent:95, history:[[(now - 13 * hour) / 1000, 83], [(now - hour) / 1000, 95]]},
        {...weekly, title:'Weekly Opus', percent:100}]},
    {id:'newer', provider:'claude', name:'Newer', limitsFetchedAt:now, accountKeys:[email],
      limits:[{...weekly, percent:70, history:[[(now - 12 * hour) / 1000, 58], [now / 1000, 70]]}]}
  ];
  const cards = A.fold(reports.map(report => A.parse(JSON.stringify(report), report.id, now, report.id)));
  const items = A.arrangeItems(A.sections(cards));
  const older = items.find(item => item.name === 'Older'), newer = items.find(item => item.name === 'Newer');
  const read = (hidden, at = now) => A.warningLimits(A.layers(Arrange.visible(items, {hidden})).cards, at);
  const limits = read([]);
  assert.deepEqual(limits.find(limit => limit.label === weekly.title),
    {account:id, card:newer.id, name:'Claude Newer', raw_label:'Weekly', label:'This week', percent:70,
      resets_at:Date.parse(resetsAt), full_at:now + 30 * hour, window_hours:168, fresh:true});
  assert.equal(limits.length, 2);
  assert.deepEqual(Warnings.current({limits}, [], now).map(row => [row.subject, row.window, row.account]),
    [['Claude Newer', 'This week limit', newer.id], ['Claude Older', 'Weekly Opus limit', older.id]]);
  assert.equal(read(newer.ids)[0].percent, 95);
  assert.equal(read(older.ids).find(limit => limit.label === weekly.title).percent, 70);
  assert.deepEqual(read(newer.ids.concat(older.ids)), []);
  for (const [offset, fresh] of [[-1, true], [0, true], [1, false]]) {
    assert.equal(read([], now + 2 * hour + offset).find(limit => limit.label === weekly.title).fresh, fresh);
  }
});

test('quota warnings use the measured pace after 12 hours of readings', () => {
  const hour = 3600000, end = now / 1000;
  const resetsAt = new Date(now + 55 * hour).toISOString();
  for (const [hours, start, kind, warns] of [
    [0, 79, 'full', false],
    [11, 60, 'full', false],
    [12, 60, 'full', true],
    [24, 72, 'ends', false],
    [24, 58, 'full', true]
  ]) {
    const history = [[end, 79]];
    if (hours) history.unshift([end - hours * 3600, start]);
    const report = {id:'example', provider:'claude', limitsFetchedAt:now,
      limits:[{label:'Weekly', percent:79, resetsAt, history}]};
    const card = A.parse(JSON.stringify(report), report.id, now, report.id);
    const limits = A.warningLimits([{id:report.id, card}], now);
    assert.equal(card.limits[0].forecast.kind, kind, `${hours} hours from ${start}%`);
    assert.equal(limits[0].fresh, true, `${hours} hours from ${start}%`);
    if (warns) assert.ok(Date.parse(resetsAt) - limits[0].full_at >= 12 * hour);
    else assert.equal(limits[0].full_at, null);
    assert.equal(Warnings.current({limits}, [], now).length, Number(warns), `${hours} hours from ${start}%`);
  }
});

test('a newer quota reading without history replaces the older reading without warning', () => {
  const hour = 3600000, olderAt = now - hour;
  const quota = {label:'Weekly', resetsAt:new Date(now + 55 * hour).toISOString()};
  const account = {provider:'claude', accountKeys:['claude:id:1111111111111111']};
  const measured = [[(olderAt - 24 * hour) / 1000, 58], [olderAt / 1000, 79]];
  for (const [olderPercent, olderHistory, newerPercent] of [[100, [], 40], [79, measured, 79]]) {
    const reports = [
      {...account, id:'older', limitsFetchedAt:olderAt, limits:[{...quota, percent:olderPercent, history:olderHistory}]},
      {...account, id:'newer', limitsFetchedAt:now, limits:[{...quota, percent:newerPercent}]}
    ];
    const cards = reports.map(report => ({id:report.id, card:A.parse(JSON.stringify(report), report.id, now, report.id)}));
    const shown = Warnings.current({limits:A.warningLimits([cards[0]], now)}, [], now);
    assert.equal(shown.length, 1);
    for (const visible of [cards, cards.slice().reverse()]) {
      const limits = A.warningLimits(visible, now);
      assert.deepEqual(limits.map(limit => [limit.card, limit.fresh, limit.percent, limit.full_at]), [['newer', true, newerPercent, null]]);
      assert.deepEqual(Warnings.current({limits}, [], now), []);
      assert.deepEqual(Warnings.current({limits}, shown, now), []);
    }
  }
});

test('warning links point to the arranged card that shows the folded reading', () => {
  const reports = ['example', 'mirror'].map((id, index) => {
    const report = {id, name:index === 0 ? 'Example Primary' : 'Example Mirror', provider:'command',
      limitsFetchedAt:now - index * 1000, limits:[{label:'Weekly', percent:100, resetsAt:new Date(now + 3637000).toISOString()}]};
    return A.parse(JSON.stringify(report), id, now, id);
  });
  const items = A.arrangeItems(A.sections(A.fold(reports)));
  const cards = A.layers(Arrange.visible(items, {})).cards;
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card.ids.length, 2);
  const [limit] = A.warningLimits(cards, now);
  assert.equal(limit.name, 'Example Primary');
  assert.equal(limit.card, card.ids[0]);
  assert.equal(Warnings.current({limits:[limit]}, [], now)[0].account, card.ids[0]);
});

test('warning names add Claude once and leave other providers alone', () => {
  for (const [provider, name, expected] of [
    ['claude', 'Example', 'Claude Example'], ['claude', 'Example CLAUDE', 'Example CLAUDE'],
    ['claude', 'Claude', 'Claude'], ['codex', 'Example', 'Example']
  ]) {
    const card = {provider, name, meterAt:now, limits:[
      {label:'Weekly', quotaLabel:'Weekly', percent:100, resetMs:now + 3600000, stale:false}
    ]};
    assert.equal(A.warningLimits([{id:'example', card}], now)[0].name, expected);
  }
});

test('long windows sharing a label stay distinct in either order', () => {
  const hour = 3600000;
  const resetsAt = new Date(now + 4 * 24 * hour).toISOString();
  const weekly = {label:'Weekly', title:'This week', percent:70, resetsAt,
    history:[[(now - 12 * hour) / 1000, 58], [now / 1000, 70]]};
  const opus = {label:'Weekly', title:'Weekly Opus', percent:100, resetsAt};
  const daily = {...opus, label:'Daily', title:weekly.title};
  const read = windows => {
    const report = {id:'example', provider:'claude', name:'Claude', limitsFetchedAt:now, limits:windows};
    const card = A.parse(JSON.stringify(report), report.id, now, report.id);
    const limits = A.warningLimits([{id:report.id, card}], now);
    return Warnings.current({limits}, [], now);
  };
  const id = window => 'limit:' + JSON.stringify(['example', window.label, window.title]);
  for (const windows of [[weekly, opus], [opus, weekly], [weekly, daily], [daily, weekly]]) {
    const sharedTitle = windows[0].title === windows[1].title;
    assert.deepEqual(read(windows).map(row => [row.id, row.subject, row.window, row.percent]),
      windows.map(window => [id(window), 'Claude', (sharedTitle ? window.label : window.title) + ' limit', window.percent]));
  }
  assert.equal(read([weekly])[0].id, id(weekly));
});

test('a long window without a reset names the other window without showing a warning of its own', () => {
  const report = {id:'example', provider:'claude', name:'Example', limitsFetchedAt:now, limits:[
    {label:'Daily', percent:100, resetsAt:new Date(now + 3600000).toISOString()}, {label:'Weekly', percent:100}
  ]};
  const card = A.parse(JSON.stringify(report), report.id, now, report.id);
  const limits = A.warningLimits([{id:report.id, card}], now);
  assert.deepEqual(limits.map(limit => [limit.raw_label, limit.resets_at]), [['Daily', now + 3600000], ['Weekly', null]]);
  assert.deepEqual(Warnings.current({limits}, [], now).map(row => [row.subject, row.window]), [['Claude Example', 'daily limit']]);
});

test('quota warnings show over-limit readings as full and omit missing readings', () => {
  const at = new Date(2026, 0, 9, 15).getTime();
  const resetsAt = new Date(2026, 0, 10, 8, 3).toISOString();
  const read = reading => {
    const report = {id:'example', provider:'claude', name:'Example', limitsFetchedAt:at,
      limits:[{label:'Weekly', resetsAt, ...reading}]};
    const card = A.parse(JSON.stringify(report), report.id, at, report.id);
    return Warnings.current({limits:A.warningLimits([{id:report.id, card}], at)}, [], at);
  };
  const rows = read({percent:104});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].percent, 100);
  assert.equal(Warnings.line(rows[0], at).detail, 'It resets tomorrow 08:03.');
  assert.equal(read({percent:100}).length, 1);
  assert.deepEqual(read({}), []);
});

test('API credit validation is bounded, independent and allowlisted', () => {
  const clean = {pool:'claude-1', status:'ok', reading:creditReading};
  const missing = {pool:'openai-1', status:'sign_in_needed'};
  const valid = [missing, {...clean, reading:{...creditReading, extra:'ignored'}}, {pool:'claude-2', status:'unknown'}];
  assert.deepEqual(A.normalizeApiCredits(valid, now), [clean, unavailableCredits[1], missing]);
  assert.deepEqual(A.normalizeApiCredits([clean, missing, clean], now), [clean, missing]);
  assert.deepEqual(A.normalizeApiCredits([...valid, missing], now), []);
  for (const reading of [null, {...creditReading, expires_at:'2026-02-29'}, {...creditReading, expires_at:'2026-11-07T10:00:00'},
    {...creditReading, observed_at:'2026-11-01T13:00:00.001+01:00'}, {...creditReading, observed_at:'2026-11-01T12:00:00.000000001Z'},
    {...creditReading, remaining_cents:9001}, {...creditReading, remaining_cents:'0'}, {...creditReading, total_cents:100000001}]) {
    assert.deepEqual(A.normalizeApiCredits([{...clean, reading}, missing], now), [unavailableCredits[0], missing]);
  }
  assert.deepEqual(A.normalizeApiCredits([{pool:'claude-1', status:'ok'}, missing], now), [unavailableCredits[0], missing]);
  const zero = {...clean, reading:{...creditReading, observed_at:'2026-11-01T13:00+01:00', remaining_cents:0}};
  assert.deepEqual(A.normalizeApiCredits([zero], now), [zero]);
});

test('API credit lines retain dates and warnings across freshness and status changes', () => {
  const row = {pool:'claude-1', status:'ok', reading:creditReading};
  const shown = 'API 1 · $50.01 / $90.00 · expires soon 2026-11-07';
  assert.deepEqual(A.apiCreditLine(row, now), {text:shown, tone:'warning'});
  assert.deepEqual(A.apiCreditLine({...row, status:'sign_in_needed'}, now + 1),
    {text:shown + ' · old, read 2026-10-31 · sign-in needed', tone:'warning'});
  const expiry = Date.parse('2026-11-08T00:00:00Z');
  assert.equal(A.apiCreditLine(row, expiry - 1).tone, 'warning');
  assert.match(A.apiCreditLine(row, expiry).text, /expired 2026-11-07 · old, read 2026-10-31$/);
  const offset = {...row, reading:{...creditReading, observed_at:'2026-10-31T00:30:00+02:00'}};
  assert.match(A.apiCreditLine(offset, now).text, / · old, read 2026-10-30$/);
  const overWeek = {...row, reading:{...creditReading, expires_at:'2026-11-08T13:00:00+01:00'}};
  assert.equal(A.apiCreditLine(overWeek, now - 1).tone, 'normal');
  assert.equal(A.apiCreditLine(overWeek, now).tone, 'warning');
  assert.equal(A.apiCreditLine({...row, reading:{...creditReading, remaining_cents:5000}}, now).tone, 'normal');
  assert.deepEqual(A.apiCreditLine({pool:'openai-1', status:'unavailable'}, now), {text:'API · unavailable', tone:'muted'});
  assert.deepEqual(A.apiCreditLine(row, Date.parse(creditReading.observed_at) - 1), {text:'API 1 · unavailable', tone:'muted'});
});

function creditPlacement(ids, mapping) {
  const cards = ids.map(id => A.parse(JSON.stringify({id, name:id, provider:'claude'}), id + '.json', now, id));
  const rows = ['claude-1', 'claude-2'].map(pool => ({pool, status:'unavailable'}));
  const [section] = A.sections(cards, rows, mapping);
  assert.equal(section.credits.length, section.cards.length);
  return section.cards.map((card, index) => [card.usageId || card.kind, section.credits[index].map(row => row.pool)]);
}

test('API credits are placed only on their own account card', () => {
  const mapped = {'claude-1':'acct-b', 'claude-2':'acct-a'};
  const separate = ['api-credits', ['claude-1', 'claude-2']];
  assert.deepEqual(creditPlacement(['acct-a', 'acct-b'], mapped), [['acct-a', ['claude-2']], ['acct-b', ['claude-1']]]);
  assert.deepEqual(creditPlacement(['acct-a'], mapped), [['acct-a', ['claude-2']], ['api-credits', ['claude-1']]]);
  assert.deepEqual(creditPlacement(['acct-a', 'acct-c'], mapped),
    [['acct-a', ['claude-2']], ['acct-c', []], ['api-credits', ['claude-1']]]);
  assert.deepEqual(creditPlacement(['acct-a', 'acct-b']), [['acct-a', []], ['acct-b', []], separate]);
  assert.deepEqual(creditPlacement(['acct-a']), [['acct-a', []], separate]);
  assert.deepEqual(creditPlacement([], mapped), [separate]);
  for (const bad of [null, [], {'claude-1':5, 'claude-2':null}, {'claude-1':'', other:'acct-a'}])
    assert.deepEqual(creditPlacement(['acct-a', 'acct-b'], bad), [['acct-a', []], ['acct-b', []], separate]);
  const long = 'acct-with-a-long-identifier-1';
  assert.deepEqual(creditPlacement([long, 'acct-a'], {'claude-1':long, 'claude-2':'acct-a'}),
    [[long, ['claude-1']], ['acct-a', ['claude-2']]], 'display redaction does not break the match');
});

test('API credits go on the separate card when two cards have the mapped id', () => {
  assert.deepEqual(creditPlacement(['acct-a', 'acct-a', 'acct-b'], {'claude-1':'acct-a', 'claude-2':'acct-b'}),
    [['acct-a', []], ['acct-a', []], ['acct-b', ['claude-2']], ['api-credits', ['claude-1']]]);
});

test('API credits do not move to the remaining card when an account disappears', () => {
  const mapping = {'claude-1':'acct-a'};
  assert.deepEqual(creditPlacement(['acct-a', 'acct-b'], mapping),
    [['acct-a', ['claude-1']], ['acct-b', []], ['api-credits', ['claude-2']]]);
  assert.deepEqual(creditPlacement(['acct-a'], mapping), [['acct-a', ['claude-1']], ['api-credits', ['claude-2']]]);
  assert.deepEqual(creditPlacement(['acct-b'], mapping), [['acct-b', []], ['api-credits', ['claude-1', 'claude-2']]]);
});

test('only a real string id can own an API credit balance', () => {
  const rows = [{pool:'claude-1', status:'unavailable'}];
  for (const [id, mapped] of [[['acct-a'], 'acct-a'], [{toString:() => 'acct-a'}, 'acct-a'], [5, '5']]) {
    const card = A.parse(JSON.stringify({id:mapped, name:'Bad id', provider:'claude'}), mapped + '.json', now, id);
    assert.equal(card.usageId, '');
    for (const candidate of [card, {...card, id:mapped}]) {
      const [section] = A.sections([candidate], rows, {'claude-1':mapped});
      assert.deepEqual(section.cards.map((item, index) => [item.name, section.credits[index].length]), [['Bad id', 0], ['API credits', 1]]);
    }
  }
});

test('only the record with an owner from the reader owns an API credit balance', () => {
  const rows = [{pool:'claude-1', status:'unavailable'}];
  const card = (name, account, file = 'acct-a.json') => A.parse(JSON.stringify({id:'acct-a', name, provider:'claude'}), file, now, account);
  const owner = cards => {
    const [section] = A.sections(A.fold(A.visible(cards, true)), rows, {'claude-1':'acct-a'});
    return section.cards.filter((_, index) => section.credits[index].length).map(item => item.rawName || item.name);
  };
  const real = card('Real', 'acct-a'), outside = card('Outside');
  assert.equal(real.usageId, 'acct-a');
  assert.deepEqual(owner([real, outside]), ['Real']);
  assert.deepEqual(owner([outside, real]), ['Real']);
  assert.deepEqual(owner([outside]), ['API credits']);
  // The Omarchy file name of a merged record does not matter.
  assert.deepEqual(owner([card('Merged', 'acct-a', 'claude.json')]), ['Merged']);
  for (const account of [undefined, null, true, '', 'ACCT-A', 'acct-a.json', 'acct-a\n', 'a'.repeat(65)]) {
    const other = card('Other', account);
    assert.equal(other.usageId, '');
    assert.deepEqual(owner([other]), ['API credits']);
  }
  const shell = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
  assert.match(shell, /Agents\.parse\(files\[i\]\.raw, files\[i\]\.file, now, files\[i\]\.account\)/);
});

test('folding never gives a card the API credit balance of another id', () => {
  const rows = [{pool:'openai-1', status:'unavailable'}];
  const make = (id, own, percents) => A.parse(JSON.stringify({id, name:'OpenAI ' + (own ? 'own' : 'other'), provider:'openai',
    updatedAt:new Date(now).toISOString(), limitsFetchedAt:now, hasLocalStats:false,
    limits:percents.map((percent, index) => ({label:'Limit ' + index, percent, resetsAt:'2026-11-03T10:20:30.123Z'}))}), id + '.json', now, own ? id : undefined);
  for (const [otherId, otherOwn] of [['acct-a', false], ['acct-b', false], ['acct-b', true]])
    for (const ownWins of [true, false]) {
      const own = make('acct-a', true, ownWins ? [31.527, 12.345] : [31.527]);
      const other = make(otherId, otherOwn, ownWins ? [31.527] : [31.527, 12.345]);
      for (const order of [[own, other], [other, own]]) {
        const cards = A.fold(order);
        assert.equal(cards.length, 1, 'the two rows fold into one card');
        assert.equal(cards[0].usageId, (ownWins ? own : other).usageId);
        const [section] = A.sections(cards, rows, {'openai-1':'acct-a'});
        const holder = section.cards[section.credits.findIndex(list => list.length)];
        assert.equal(holder.usageId || holder.kind, ownWins ? 'acct-a' : 'api-credits');
      }
    }
});

test('bad API credit mappings are ignored without blocking other settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'mainframe-credits-'));
  try {
    mkdirSync(join(root, 'mainframe'));
    const read = apiCreditAccounts => {
      writeFileSync(join(root, 'mainframe', 'settings.json'), JSON.stringify({overviewView:'agents', apiCreditAccounts}));
      const run = spawnSync('python3', [fileURLToPath(new URL('../config_manager.py', import.meta.url)), 'read'],
        {encoding:'utf8', env:{...process.env, XDG_CONFIG_HOME:root, XDG_CACHE_HOME:root, XDG_STATE_HOME:join(root, 'state')}});
      assert.equal(run.status, 0, run.stderr);
      const data = JSON.parse(run.stdout);
      assert.deepEqual(data.errors, {});
      assert.equal(data.settings.overviewView, 'agents');
      return data.settings.apiCreditAccounts;
    };
    const longest = 'a'.repeat(64);
    assert.deepEqual(read({'claude-1':'acct-a', 'claude-2':longest, other:'acct-b'}), {'claude-1':'acct-a', 'claude-2':longest});
    for (const bad of ['', 'a'.repeat(65), 'Acct', 'acct_a', 'acct-a\n', 5, null, ['acct-a']])
      assert.deepEqual(read({'claude-1':bad, 'openai-1':'acct-c'}), {'openai-1':'acct-c'});
    for (const bad of [null, [], 'acct-a', 5]) assert.deepEqual(read(bad), {});
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('API credit refresh shows fresh and old readings from the current cache', () => {
  const row = {pool:'claude-1', status:'ok', reading:creditReading};
  const old = {...row, pool:'claude-2', status:'unavailable',
    reading:{...creditReading, observed_at:'2026-10-30T12:00:00Z'}};
  const rows = A.apiCreditsAfterRead({status:'ok', api_credits:[row, old]}, now);
  assert.deepEqual(rows, [row, old]);
  assert.match(A.apiCreditLine(rows[0], now).text, /\$50\.01/);
  assert.match(A.apiCreditLine(rows[1], now).text, /old, read 2026-10-30 · unavailable/);
});

test('API credit refresh clears amounts for unavailable and malformed responses', () => {
  const row = {pool:'claude-1', status:'ok', reading:creditReading};
  for (const result of [null, [], {}, {status:'unavailable'}, {status:'unknown'}, {status:'ok'},
    {status:'ok', api_credits:[null]}, {status:'unavailable', api_credits:[row]}, {status:'missing', api_credits:[row]}]) {
    assert.deepEqual(A.apiCreditsAfterRead(result, now), unavailableCredits);
  }
  for (const result of [{status:'ok', api_credits:[]}, {status:'missing'}]) {
    assert.deepEqual(A.apiCreditsAfterRead(result, now), []);
  }
});

test('API credit refresh clears malformed pools while preserving other current readings', () => {
  const row = {pool:'claude-1', status:'ok', reading:creditReading};
  const good = {...row, pool:'openai-1'};
  const future = {...row, reading:{...creditReading, observed_at:'2026-11-01T12:00:00.001Z'}};
  for (const bad of [future, {pool:row.pool, status:'ok'}, unavailableCredits[0]]) {
    assert.deepEqual(A.apiCreditsAfterRead({status:'ok', api_credits:[bad, good]}, now), [unavailableCredits[0], good]);
  }
});

test('API credit refresh ignores requests during a read and handles reader exit and launch failure', () => {
  const source = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
  const helpers = ['refreshApiCredits', 'finishApiCredits'].map(name =>
    source.match(new RegExp(`^  function ${name}\\([^\\n]*\\n[\\s\\S]*?^  \\}`, 'm'))[0]);
  helpers.push(source.match(/^  function forceAgentRefresh\([^\n]+/m)[0]);
  const visibility = source.match(/^  onAgentsVisibleChanged: (\{[\s\S]*?^  \})/m)[1];
  const reader = source.split('id: apiCreditsReader\n')[1];
  const runningChanged = reader.match(/^    onRunningChanged: (\{[\s\S]*?^    \})/m)[1];
  const process = {running:false, inFlight:false, childStarted:false};
  const context = {agentsVisible:true, quitting:false, apiCreditRows:[],
    apiCreditsReader:process, refreshAgents() {}, agentRefresh:{running:false}, Date:{now:() => now}, Agents:A};
  context.shell = context;
  vm.createContext(context);
  vm.runInContext(helpers.join('\n') + '\nfunction visibilityChanged() ' + visibility + `
    function readerRunningChanged() {
      const {running, inFlight, childStarted} = apiCreditsReader;
      ${runningChanged}
    }`, context);
  context.visibilityChanged();
  assert.equal(context.apiCreditsReader.running, true);
  context.forceAgentRefresh();
  context.agentsVisible = false; context.visibilityChanged();
  context.agentsVisible = true; context.visibilityChanged();
  const row = {pool:'claude-1', status:'ok', reading:creditReading};
  const output = JSON.stringify({status:'ok', api_credits:[row]});
  context.finishApiCredits(0, output);
  assert.deepEqual(context.apiCreditRows, [row]);
  process.running = false;
  context.finishApiCredits(0, JSON.stringify({status:'missing'}));
  assert.deepEqual(context.apiCreditRows, [row], 'the ignored requests started no second read');

  // Like a QML var property, every assignment of an array is a change signal.
  let rows = [], changes = 0;
  Object.defineProperty(context, 'apiCreditRows', {configurable:true, enumerable:true,
    get:() => rows, set(value) { rows = value; changes++; }});
  const changed = {...row, reading:{...creditReading, remaining_cents:creditReading.remaining_cents - 1}};
  for (const [reading, expected] of [[row, 1], [row, 1], [changed, 2]]) {
    context.refreshApiCredits();
    context.apiCreditsReader.running = false;
    context.finishApiCredits(0, JSON.stringify({status:'ok', api_credits:[reading]}));
    assert.equal(changes, expected);
    assert.deepEqual(context.apiCreditRows, [reading]);
  }

  const other = {...row, pool:'openai-1'};
  for (const [code, response, cleared] of [
    [0, JSON.stringify({status:'missing'}), []],
    [0, JSON.stringify({status:'ok', api_credits:[]}), []],
    [0, JSON.stringify({status:'unavailable'}), unavailableCredits],
    [0, 'not json', unavailableCredits],
    [0, JSON.stringify({status:'missing', api_credits:[row]}), unavailableCredits],
    [0, JSON.stringify({status:'ok', api_credits:[{pool:row.pool, status:'ok'}, other]}), [unavailableCredits[0], other]],
    [0, JSON.stringify({status:'ok', api_credits:[{...row, status:'unavailable'}, other]}), [{...row, status:'unavailable'}, other]],
    [124, output, unavailableCredits],
  ]) {
    context.refreshApiCredits();
    context.apiCreditsReader.running = false;
    context.finishApiCredits(code, response);
    assert.deepEqual(JSON.parse(JSON.stringify(context.apiCreditRows)), cleared);
    context.refreshApiCredits();
    context.apiCreditsReader.running = false;
    context.finishApiCredits(0, output);
    assert.deepEqual(context.apiCreditRows, [row]);
  }

  context.refreshApiCredits();
  process.running = false; // Quickshell can report false while the launch is pending.
  context.forceAgentRefresh();
  assert.equal(process.running, false);
  context.readerRunningChanged();
  assert.deepEqual(JSON.parse(JSON.stringify(context.apiCreditRows)), unavailableCredits);
  assert.equal(process.inFlight, false);
  context.refreshApiCredits();
  assert.equal(process.inFlight, true);
  process.childStarted = true;
  process.running = false;
  context.readerRunningChanged();
  assert.equal(process.inFlight, true);
  assert.deepEqual(JSON.parse(JSON.stringify(context.apiCreditRows)), unavailableCredits);
  context.finishApiCredits(0, output);
  context.readerRunningChanged();
  assert.deepEqual(context.apiCreditRows, [row]);

  context.refreshApiCredits();
  process.running = false;
  context.finishApiCredits(124, output);
  assert.deepEqual(context.apiCreditRows, unavailableCredits);
  context.quitting = true;
  context.forceAgentRefresh();
  context.finishApiCredits(0, output);
  assert.equal(context.apiCreditsReader.running, false);
  assert.deepEqual(context.apiCreditRows, unavailableCredits);
  assert.match(source, /command: \["timeout", "--signal=TERM", "--kill-after=1s", "3s", "python3",/);
  assert.match(source, /interval: 60000; repeat: true\s+running: shell.agentsVisible && !shell.quitting\s+onTriggered: shell.refreshApiCredits\(\)/);
});

test('account activity refresh uses a minute clock and clears hidden status', () => {
  const shell = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
  const block = shell.match(/readonly property var fleetAccountActivity: \{([\s\S]*?)\n  \}/)[1];
  assert.doesNotMatch(block, /\btabs\b/);
  for (const dependency of ['fleetAccountClock', 'localUsage', 'remoteUsage', 'agentRows', 'fleet.hosts']) assert.ok(block.includes(dependency));
  assert.match(shell, /interval: 60000; repeat: true; running: !shell\.quitting; onTriggered: shell\.fleetAccountClock = Date\.now\(\)/);
  assert.match(shell, /onAgentsVisibleChanged: \{\s+agentStatus = ""\s+if \(agentsVisible\) refreshApiCredits\(\)/);
  assert.match(shell, /onExited: function\(code, status\) \{ if \(shell\.agentsVisible && !shell\.quitting\)/);
  assert.match(block, /AccountActivity\.entriesFor\(fleet && fleet\.localName, localUsage, fleet && fleet\.hosts, remoteUsage, Hosts\.reachSessions\(fleet, Date\.now\(\)\), usageCache, now\)/);
});
test('background refresh cannot consume a foreground force', () => {
  const source = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
  const refresh = source.match(/  function refreshAgents\(force, background\) \{[^\n]+/)[0];
  const exit = source.split('id: agentRefresh\n')[1].match(/    onExited: (function\(code, status\) \{[^\n]+)/)[1];
  const context = {agentsVisible:true, quitting:false, agentRefresh:{running:false}, agentRefreshPending:false, agentRefreshForce:false, agentRefreshPendingBackground:false, Quickshell:{shellDir:'/app'}, Qt:{callLater(fn) { fn(); }}, loadAgents() {}};
  context.shell = context; vm.createContext(context); vm.runInContext(refresh + '\nvar exited = ' + exit, context);
  context.refreshAgents(true, true);
  assert.equal(context.agentRefresh.command.includes('--force'), false);
  context.refreshAgents(true, false);
  context.refreshAgents(false, true);
  context.agentRefresh.running = false; context.exited(0, 0);
  assert.equal(context.agentRefresh.command.includes('--force'), true);
  context.refreshAgents(true, false); context.refreshAgents(false, true);
  context.agentsVisible = false; context.agentRefresh.running = false; context.exited(0, 0);
  assert.equal(context.agentRefresh.command.includes('--force'), false);
});
test('empty, malformed and unknown schema files are independent', () => {
  const empty = A.parse('{}', 'empty.json', now);
  assert.equal(empty.name, 'empty.json'); assert.equal(empty.tokens, 0); assert.equal(empty.activity.length, 0);
  assert.equal(A.parse('{', 'bad.json', now).broken, true);
  assert.equal(A.parse('[]', 'bad.json', now).broken, true);
  const next = A.parse(JSON.stringify({schemaVersion:999, name:'Future', extra:{a:1}, todayTotalTokens:19}), 'x', now);
  assert.equal(next.name, 'Future'); assert.equal(next.tokens, 19); assert.equal(next.broken, false);
});
test('limit thresholds, reset, units and staleness', () => {
  const card = A.parse(JSON.stringify({updatedAt:'2026-11-01T09:59:59Z', limits:[{percent:79},{percent:80},{percent:95},{label:'no percent'}]}), 'x', now);
  assert.deepEqual(card.limits.map(x=>x.level), ['', 'Warning', 'Critical', '']);
  const fresh = A.parse(JSON.stringify({updatedAt:'2026-11-01T11:59:59Z', limits:[{percent:79},{percent:80},{percent:95},{label:'no percent'}]}), 'x', now);
  assert.deepEqual(fresh.limits.map(x=>x.level), ['', 'Warning', 'Critical', '']);
  assert.equal(card.stale, true); assert.equal(A.age('2026-11-01T10:00:00Z', now).stale, false);
  assert.equal(A.age('bad', now).stale, true);
  assert.equal(A.reset('2026-11-01T13:30:00Z', now), 'resets in 1 h 30 min');
  assert.equal(A.reset('bad', now), ''); assert.equal(A.reset('2026-10-01T00:00:00Z', now), 'resets now');
  assert.equal(A.units(1200000), '1.2M');
  assert.equal(A.percent(30.9), '31%');
  assert.equal(A.reportPercent(30.9), '30.9%');
  for (const [value, expected] of [[0, '0%'], [0.01, '0.1%'], [0.94, '0.9%'], [0.99, '1.0%'], [1.01, '1%'], [30.4, '30%'], [30.5, '31%'], [95.9, '96%']])
    assert.equal(A.percent(value), expected);
});
test('the model total needs every count of every row', () => {
  const total = report => A.modelsTotal(A.parse(JSON.stringify({id:'x', ...report}), 'x', Date.now()).models);
  const full = {inputTokens:100, outputTokens:20, cacheReadInputTokens:8, cacheCreationInputTokens:2};
  assert.equal(total({modelUsage:{a:full, b:full}}), 260);
  assert.equal(total({todayTokensByModel:{a:5, b:7}}), 12);
  assert.equal(total({modelUsage:{a:full, b:{inputTokens:100}}}), null);
  assert.equal(total({modelUsage:{a:full}, todayTokensByModel:{b:7}}), null);
  assert.equal(total({todayTokensByModel:{a:5, b:'7'}}), null);
  assert.equal(A.modelsTotal([{name:'a'}, {name:'b', total:1}]), null);
  assert.equal(A.modelsTotal([]), null);
  for (const skipped of [null, 5, 'x']) assert.equal(total({modelUsage:{a:full, b:full, c:skipped}}), null);
  for (const key of ['modelUsage', 'todayTokensByModel']) {
    const card = A.parse(JSON.stringify({id:'x', [key]:key === 'modelUsage' ? [full, full] : [5, 7]}), 'x', Date.now());
    assert.deepEqual(card.models, []);
    assert.equal(card.unavailable, true);
  }
  assert.equal(total({modelUsage:{a:full}, todayTokensByModel:[5]}), 130);
  const huge = {...full, inputTokens:1.7e308};
  assert.equal(total({modelUsage:{a:huge, b:huge}}), null);
});

test('sort, models, activity and help are safe', () => {
  assert.deepEqual(A.sorted([{name:'Z'},{name:'a'}]).map(x=>x.name), ['a','Z']);
  const c = A.parse(JSON.stringify({name:'a', authHelpText:'Bearer: secret123', recentDays:[{date:'2026-11-01',messageCount:3}], modelUsage:{m:{inputTokens:100,outputTokens:20,cacheReadInputTokens:8,cacheCreationInputTokens:2}}}), 'x', now);
  assert.equal(c.help, '[redacted]'); assert.equal(c.activity[0].count, 3); assert.equal(c.models[0].cache, 10);
});
test('redacts credentials in every displayed agent-file string', () => {
  const secrets = [
    'Authorization: Basic dXNlcjpwYXNz', 'Authorization: Bearer abc',
    'Authorization: Token x', 'Authorization: Custom q',
    'Authorization: Digest username="alice", response="abc def"',
    'key=abc', 'token=abc', 'secret=abc', 'password=abc', 'auth=abc', 'api_key="abc def"',
    'https://user:pass@example.com/path', 'https://example.com/?access_token=abc&ok=yes',
    'https://user:pa"ss@example.com/path', "https://user:pa'ss@example.com/path",
    'https://example.com/?auth=abc',
    'ab12cd34ef56gh78ij90', 'YWJjZGVmZ2hpamtsbW5v',
    'eyJabc.def.ghi', 'hf_abc', 'pk_abc', 'sk-abc', 'xai-abc', 'ghp_abc', 'gho_abc', 'github_pat_abc', 'AIzaabc',
    'Bearer abc123'
  ];
  for (const secret of secrets) {
    assert.equal(A.safeHelp(secret), '[redacted]', secret);
    assert.equal(A.safeHelp('Before ' + secret + ' after'), 'Before [redacted] after', secret);
  }
  assert.equal(A.safeHelp('Sign in to continue. Token usage is available.'), 'Sign in to continue. Token usage is available.');
  assert.equal(A.safeHelp('Sign in with grok login'), 'Sign in with grok login');
  assert.equal(A.safeHelp('Run claude /login to refresh'), 'Run claude /login to refresh');
  assert.equal(A.safeHelp('https://example.com/help'), 'https://example.com/help');
  const secret = 'Authorization: Basic dXNlcjpwYXNz';
  const card = A.parse(JSON.stringify({name:secret, tierLabel:secret, usageStatusText:secret, authHelpText:secret,
    limits:[{title:secret}], modelUsage:{[secret]:{}}, todayTokensByModel:{'token=abc':5}}), 'x', now);
  assert.deepEqual([card.name, card.tier, card.status, card.help, card.limits[0].label, ...card.models.map(x => x.name)], Array(7).fill('[redacted]'));
  assert.equal(A.parse('{', 'password=abc', now).name, '[redacted]');
  assert.equal(A.safeHelp('x '.repeat(99) + 'token=abc'), ('x '.repeat(99) + '[redacted]').slice(0, 200));
});

test('known model names stay readable and every other model text keeps the filter', () => {
  const names = (key, name) => A.parse(JSON.stringify({id:'x', [key]:{[name]:key === 'modelUsage' ? {inputTokens:1} : 1}}), 'x', now)
    .models.map(model => model.name);
  const longest = 'gemini' + '-reasoning'.repeat(5) + '-preview';
  assert.equal(longest.length, 64);
  const readable = ['gemini-3.8-flash-high', 'gemini-4-neon-medium', 'claude-haiku-5-5-20260101', 'gpt-6.1-terra-extra-high',
    'gemini-3.1-flash-lite-preview-09-2025', 'grok-4.7-reasoning-high', 'grok-4.7-build',
    'codex-5.1-max-preview-high', 'o9-pro-preview-20260101', 'claude-1-2-3-4-high-fast-preview-low', 'claude-opus-4-8', longest,
    'm', 'gpt-6', 'o3', 'Custom model'];
  const hidden = ['gemini-q7w2e9r4t1y6u3i8o5p0a2s7d4f9g1h6', 'gemini-abcdefghijklm-1', longest.replace('preview', 'thinking'),
    'gemini-purple-river-willow', 'gpt-bearer-abcdefghijkl', 'gpt-xoxb-123456789012-abcdefghijkl',
    'gpt-a1b2c3d-e4f5g6h-i7j8k9l', 'claude-12345678-87654321', 'claude-1-2-3-4-high-fast-preview-low-max',
    'gpt-1234-5678-9012-3456', 'gpt-12-34-56-78-90-12-34-56', 'claude-1234-20260101-opus-4', 'claude-1-2-3-4-5-high-fast',
    'gpt-6.1.2-terra-extra-high', 'gpt-123-terra-extra-high', 'gpt-6.123-terra-extra-high', 'GPT-6.1-terra-extra-high',
    'codex-large-preview-high', 'o9-extended-preview-high', 'gemini-abcdefghijkl-1',
    'gemini-3.8-flash-high token=abc', 'token=gemini-3.8-flash-high', 'sk-abc', 'sk-gemini-3.8-flash-high',
    'eyJhbGciOiJub25l.eyJzdWIiOiJ4In0.c2lnbmF0dXJl', 'ABCDEFGHIJKLMNOPQRSTUVWX', 'abcd_efgh_ijkl_mnop_qrst',
    'gemini-ABCDEFGH-IJKLMNOP', 'gemini-3.8--flash-high-x', 'gemini-3.8-flash-high-', 'gemini-3.8-flash-high\n',
    'unknown-3.8-flash-high', 'o12-extended-preview-high',
    'gpt-0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d', 'gpt-key-abcdefgh', 'gpt-key-abcdefghijkl',
    'claude-auth-abcdefghijkl', 'gemini-token-abcdefgh', 'gpt-secret-abcdefghijkl',
    'gpt-password-abcdefghijkl', 'gpt-credential-abcdefghijkl'];
  for (const key of ['modelUsage', 'todayTokensByModel']) {
    for (const name of readable) assert.deepEqual(names(key, name), [name], key);
    for (const name of hidden) {
      const [shown] = names(key, name);
      assert.equal(shown, A.safeHelp(name));
      assert.match(shown, /\[redacted\]/, name);
    }
  }
  const context = vm.createContext({Qt:{include() {}}, forecast() {}, windowHours() {}, measuredHours() {}});
  vm.runInContext(readFileSync(new URL('../lib/agents.js', import.meta.url), 'utf8'), context);
  for (const value of [undefined, null, 5, {}, ['gpt-6']]) assert.equal(context.modelName(value), '');
  // The filter for all other texts does not change.
  assert.equal(A.safeHelp('gemini-3.8-flash-high'), '[redacted]');
});

test('a model row hides each short text that the filter hides', () => {
  const show = name => A.parse(JSON.stringify({id:'x', modelUsage:{[name]:{inputTokens:1}}}), 'x', now).models[0].name;
  const families = ['claude', 'gpt', 'gemini', 'grok', 'codex', 'o3'];
  const prefixes = ['sk', 'pk', 'hf', 'ghp', 'gho', 'xai', 'aiza', 'eyj'];
  const texts = families.flatMap(family => prefixes.flatMap(prefix =>
    ['abc', 'abcdefgh', 'abcdefghijkl'].map(tail => family + '-' + prefix + '-' + tail)));
  texts.push('gpt-6.sk-abc', 'gpt-aizaabcd', 'gpt-eyjabcd', 'gpt-6.eyjabcd');
  let short = 0;
  for (const text of texts) {
    const filtered = A.safeHelp(text);
    if (text.length < 20 && filtered !== text) short++;
    // Long texts with a credential prefix go through the filter too.
    assert.equal(show(text), filtered, text);
  }
  assert.ok(short >= 40, String(short));
  for (const text of ['gemini-sk-abc', 'claude-sk-abcdefgh', 'gpt-pk-abcdefgh', 'grok-xai-abcdefgh', 'claude-hf-abcdefgh', 'gpt-ghp-abcdefgh'])
    assert.match(show(text), /\[redacted\]/, text);
  // An unknown part keeps the filter for the whole name.
  for (const text of ['gemini-flash-a1b2c3d4e5f6', 'gpt-large-preview-abcdefg1', 'claude-large-1.2.3.4a5b',
    'gemini-large-abcdefgh-high', 'gpt-large-preview-abcdef1', 'gpt-task-desk-large-high'])
    assert.equal(show(text), '[redacted]', text);
  assert.equal(show('claude-haiku-5-5-20260101'), 'claude-haiku-5-5-20260101');
});

test('a model row equals the filter unless each part is a listed word or a version', () => {
  const show = name => A.parse(JSON.stringify({id:'x', modelUsage:{[name]:{inputTokens:1}}}), 'x', now).models[0].name;
  const families = ['claude', 'gpt', 'gemini', 'grok', 'codex', 'o3'];
  const words = ('opus sonnet haiku fable sol terra luna astra neon helium flash lite pro ultra nano mini max build code codex fast ' +
    'thinking reasoning instant instruct chat image vision audio live turbo preview latest exp beta extra xhigh high medium low minimal none').split(' ');
  const versions = ['5', '12', '3.8', '12.34', '2025', '20260101', '09'];
  const others = ['purple', 'river', 'bearer', 'xoxb', 'sk', 'key', 'token', 'a1b2c3d', 'abcdefghijkl', '123', '12345', '1234567',
    '123456789012', '1.234', '1.2.3', '.5', '5.', 'v2', 'High', 'highs', 'constructor', 'toString', ''];
  for (const family of families) for (const part of [...words, ...versions]) {
    const text = [family, part, 'preview', 'preview', 'high'].join('-');
    assert.equal(show(text), text);
  }
  // A fixed seed gives the same synthetic texts in each run.
  let seed = 7, hidden = 0, readable = 0;
  const pick = list => { seed = (seed * 48271) % 2147483647; return list[seed % list.length]; };
  for (let i = 0; i < 5000; i++) {
    const parts = Array.from({length:pick([1, 2, 3, 4, 5, 6, 7, 8, 9])}, () => pick(pick([words, words, words, versions, versions, others])));
    const text = [pick([...families, ...families, 'unknown', 'o12', 'Gemini']), ...parts].join('-');
    const listed = families.includes(text.split('-')[0]) && text.length <= 64 && parts.length <= 8 &&
      parts.every(part => words.includes(part) || versions.includes(part)) && parts.filter(part => ['2025', '20260101'].includes(part)).length <= 1 &&
      parts.filter(part => versions.includes(part)).length <= 4;
    assert.equal(show(text), listed ? text : A.safeHelp(text), text);
    if (A.safeHelp(text) !== text) listed ? readable++ : hidden++;
  }
  assert.ok(hidden >= 500 && readable >= 500, hidden + ' ' + readable);
});

test('fails closed when targeted redaction leaves a credential pattern', () => {
  for (const secret of [
    'key_abcdefgh', 'token-abcdefgh', 'sk_abcdefgh', 'pk-abcdefgh',
    'user:pass@example.com', 'user:pa"ss@example.com',
  ]) {
    assert.equal(A.safeHelp('Before token=abc and ' + secret + ' after'), '[redacted]', secret);
  }
  assert.equal(A.safeHelp('Before ?auth='), '[redacted]');
  assert.equal(A.safeHelp('Before &auth='), '[redacted]');
  assert.equal(A.safeHelp('x '.repeat(101) + 'key_abcdefgh'), '[redacted]');
});

test('redacts quoted credential keys and values', () => {
  for (const [input, secret, expected] of [
    ['{"password":"hunter2"}', 'hunter2', '{"[redacted]}'],
    ["{'token': 'abc123'}", 'abc123', "{'[redacted]}"],
    ['{"api_key" : "x1"}', 'x1', '{"[redacted]}'],
    ['auth="s3"', 's3', '[redacted]'],
  ]) {
    assert.ok(!A.safeHelp(input).includes(secret), input);
    assert.equal(A.safeHelp(input), expected);
  }
});

test('handles long credential-like strings promptly', () => {
  for (const text of ['key-'.repeat(20000), 'key-'.repeat(1000)]) {
    const start = performance.now();
    assert.equal(A.safeHelp(text), '[redacted]');
    assert.ok(performance.now() - start < 200);
  }
});

test('overview sessions survive the full linger, are reused, and all stop on expiry', (t) => {
  t.mock.timers.enable({apis: ['Date'], now: 1000});
  const f = H.createFleet('local');
  const names = ['a', 'b', 'c', 'd'];
  H.applyConfig(f, H.parseHosts(JSON.stringify({hosts:names.map(x=>({name:x,ssh:x}))}), false), Date.now());
  H.setOverview(f, true, Date.now());
  for (const name of names) H.noteSample(f, name, f.sessions[name].generation, {}, Date.now());
  const original = H.desired(f).map(x => [x.ssh, x.generation]);
  f.activeSelected = false;
  H.setOverview(f, false, Date.now());
  t.mock.timers.tick(59999); H.tick(f, Date.now());
  assert.deepEqual(H.desired(f).map(x => [x.ssh, x.generation]), original);
  H.setOverview(f, true, Date.now());
  assert.deepEqual(H.desired(f).map(x => [x.ssh, x.generation]), original);
  assert.ok(names.every(name => f.sessions[name].phase === 'connected'));
  H.setOverview(f, false, Date.now());
  t.mock.timers.tick(59999); H.tick(f, Date.now());
  assert.deepEqual(H.desired(f).map(x => [x.ssh, x.generation]), original);
  t.mock.timers.tick(1); H.tick(f, Date.now());
  assert.deepEqual(H.desired(f), []);
  assert.ok(names.every(name => f.sessions[name].phase === 'idle'));
  assert.equal(f.overviewLinger, false);
});
test('overview starts all hosts, isolates failures and lingers all after exit', () => {
  const f = H.createFleet('local');
  H.applyConfig(f, H.parseHosts(JSON.stringify({hosts:['a','b','c'].map(x=>({name:x,ssh:x}))}),false), 1000);
  H.setOverview(f,true,1000); assert.equal(H.desired(f).length,3);
  H.noteExit(f,'b',f.sessions.b.generation,1,'unreachable',2000);
  assert.equal(f.sessions.b.phase,'unreachable'); assert.equal(H.desired(f).length,2);
  H.noteSample(f,'a',f.sessions.a.generation,{os:'darwin'},2000);
  const rows = H.overviewRows(f, {cpu:{percent:3}}, {a:{view:{cpu:{percent:8}}}});
  assert.equal(rows.length,4); assert.equal(rows[1].badge,'macOS'); assert.equal(rows[1].view.cpu.percent,8); assert.equal(rows[2].status,'unreachable');
  H.setOverview(f,false,3000); f.activeSelected = false;
  assert.equal(H.desired(f).length,2); H.tick(f,62999); assert.equal(H.desired(f).length,2);
  H.tick(f,63000); assert.equal(H.desired(f).length,0);
});

test('leaving overview for a host preserves every other collector until its deadline', () => {
  const f = H.createFleet('local');
  H.applyConfig(f, H.parseHosts(JSON.stringify({hosts:['a','b','c'].map(x=>({name:x,ssh:x}))}),false), 1000);
  H.setOverview(f,true,1000);
  for (const ssh of ['a','b','c']) H.noteSample(f,ssh,f.sessions[ssh].generation,{},2000);
  H.setOverview(f,false,3000); H.selectIndex(f,1,3000);
  assert.equal(H.desired(f).length,3);
  H.tick(f,63000); assert.deepEqual(H.desired(f).map(x=>x.ssh), ['a']);
  assert.equal(f.overviewLinger,false);
});

test('conditional login help follows status, availability, and limits', () => {
  const record = {name:'bob@', sharedStatsWith:'alice@', limits:[{percent:42}], authHelpText:'Run claude auth login'};
  let card = A.parse(JSON.stringify(record), 'account', now);
  assert.equal(card.help, '');
  card = A.parse(JSON.stringify({...record, usageStatusText:'Sign-in expired'}), 'account', now);
  assert.equal(card.help, 'Run claude auth login');
  assert.equal(A.parse(JSON.stringify({...record, ready:false}), 'account', now).help, 'Run claude auth login');
  assert.equal(A.parse(JSON.stringify({...record, limits:[], todayPrompts:1}), 'account', now).help, 'Run claude auth login');
});

test('shared projects folder name is exposed to the card', () => {
  const card = A.parse(JSON.stringify({sharedStatsWith:'alice@'}), 'account', now);
  assert.equal(card.sharedStatsWith, 'alice@');
});

test('sections group providers and sort the exact cards', () => {
  const records = [
    {name:'bob@', provider:'Claude'}, {name:'Grok', id:'bob-grok'},
    {name:'ElevenLabs', id:'bob-elevenlabs'}, {name:'Unknown', id:'mystery'},
    {name:'Codex', provider:'codex'}, {name:'Higgsfield', id:'bob-higgsfield'},
    {name:'Image custom', category:'ImAgE'}, {name:'alice@', provider:'claude'},
    {name:'A API', provider:'command', collectorProvider:'gemini', billing:'api'},
    {name:'B subscription', provider:'gemini', id:'gemini-api-plan', billing:'subscription'},
  ];
  const sections = A.sections(records.map(record => A.parse(JSON.stringify(record), 'fixture', now)));
  assert.deepEqual(sections.map(section => section.heading), ['Anthropic', 'OpenAI', 'Google', 'xAI', 'Other']);
  assert.deepEqual(sections.map(section => section.cards.map(card => card.name)), [
    ['alice@', 'bob@'], ['Codex'], ['B subscription', 'A API'], ['Grok'], ['ElevenLabs', 'Higgsfield', 'Image custom', 'Unknown']
  ]);
  assert.equal(A.category({provider:'unknown', id:'user-higgsfield', name:'Claude'}), 'video');
  assert.equal(A.category({provider:'Claude', category:'VOICE'}), 'voice');
  assert.equal(A.category({name:'notclaude'}), 'other');
  assert.deepEqual(A.sections([]), []);
  const original = {name:'Identity', category:'llm', provider:'claude'};
  assert.strictEqual(A.sections([original])[0].cards[0], original);
});

test('local statistics are hidden only when explicitly absent and empty', () => {
  const card = record => A.parse(JSON.stringify(record), 'fixture', now);
  assert.equal(card({hasLocalStats:false, limits:[{percent:3}], tierLabel:'Pro'}).showLocalStats, false);
  assert.equal(card({hasLocalStats:false, todayPrompts:1}).showLocalStats, true);
  assert.equal(card({hasLocalStats:false, todaySessions:1}).showLocalStats, true);
  assert.equal(card({hasLocalStats:false, todayTotalTokens:1}).showLocalStats, true);
  assert.equal(card({hasLocalStats:false, recentDays:[{messageCount:1}]}).showLocalStats, true);
  assert.equal(card({}).showLocalStats, true);
});

test('Gemini Team Premium stays visible with zero current quota meters', () => {
  const help = "No fresh quota readings are available. " +
    "Google's Antigravity CLI currently omits per-user quota values and reset dates for Team Premium.";
  const record = {
    id:'gemini-team-premium', name:'Gemini Team Premium', provider:'command', collectorProvider:'gemini',
    category:'llm', billing:'subscription', ready:true, hasLocalStats:false,
    updatedAt:new Date(now).toISOString(), authHelpText:help, limits:[]
  };
  const card = overrides => A.parse(JSON.stringify({...record, ...overrides}), 'gemini-team-premium.json', now);
  const fallback = card();
  assert.deepEqual(A.visible([fallback], false), [fallback]);
  assert.equal(A.sections([fallback])[0].heading, 'Google');
  assert.equal(fallback.name, 'Gemini');
  assert.equal(fallback.tier, 'Team Premium');
  assert.equal(card({tierLabel:'  '}).tier, 'Team Premium');
  assert.equal(card({tierLabel:'Team Premium trial'}).tier, 'Team Premium trial');
  assert.equal(card({tierLabel:'token=abc'}).tier, '[redacted]');
  assert.equal(fallback.help, help);
  assert.equal(fallback.showLocalStats, false);
  assert.equal(fallback.geminiUsage, null);

  const limits = [{label:'Session (5-hour)', percent:75, resetsAt:new Date(now - 1).toISOString()},
                  {label:'Weekly (7-day)', percent:0}];
  const fresh = card({limits, limitsFetchedAt:now});
  assert.deepEqual(fresh.limits.map(limit => limit.percent), [0]);
  assert.equal(fresh.help, '');
  for (const expired of [card({limits:[limits[0]], limitsFetchedAt:now}),
                         card({limits, limitsFetchedAt:now - 7200001}), card({limits})]) {
    assert.deepEqual(expired.limits, []);
    assert.equal(expired.help, help);
  }
  assert.deepEqual(A.visible([card({id:'another-gemini-command'})], false), []);
});

test('Gemini plan meters fill with the percentage used', () => {
  for (const [used, text, fraction, tone] of [
    [6, '6%', 0.06, 'accent'], [4.34, '4%', 0.0434, 'accent'], [0.75, '0.8%', 0.0075, 'accent'],
    [0, '0%', 0, 'accent'], [100, 'Critical · 100%', 1, 'critical'],
    [85, 'Warning · 85%', 0.85, 'warning'], [99.6, 'Critical · 100%', 0.996, 'critical']
  ]) {
    const card = A.parse(JSON.stringify({id:'gemini-team-premium', limitsFetchedAt:now,
      limits:[{label:'Weekly', percent:used}]}), 'fixture', now);
    const [limit] = card.limits;
    assert.equal(limit.percent, used);
    assert.equal(limit.readingPercent, used);
    const appearance = A.meterAppearance(limit);
    assert.equal(appearance.text, text);
    assert.ok(Math.abs(appearance.fraction - fraction) < 1e-12);
    assert.equal(appearance.tone, tone);
    assert.equal(appearance.critical, tone === 'critical');
  }
});

test('Gemini plan Session label displays the 5-hour window and percent used', () => {
  const card = A.parse(JSON.stringify({id:'gemini-team-premium', limitsFetchedAt:now,
    limits:[{label:'Session', percent:25}]}), 'fixture', now);
  const [limit] = card.limits;
  assert.equal(limit.label, 'Session (5-hour)');
  assert.equal(A.meterAppearance(limit).text, '25%');
});

test('legacy Team Premium shows used percentages for old readings and a dash for unknown readings', () => {
  for (const [used, text, fraction] of [[4.34, '≈4% · old', 0.0434], [null, '—', null]]) {
    const legacy = A.parse(JSON.stringify({id:'agy', tierLabel:'Team Premium', limitsFetchedAt:now - 7200001,
      limits:[{label:'Weekly', percent:used}]}), 'fixture', now);
    const [card] = A.fold([legacy]);
    const [limit] = card.limits;
    assert.equal(card.origin, legacy);
    assert.equal(limit.percent, used);
    assert.deepEqual(A.meterAppearance(limit), {text, fraction, tone:'neutral', critical:false});
  }
});

test('Claude, Codex and other Gemini accounts still display percent used', () => {
  for (const id of ['claude', 'codex', 'gemini-api-plan']) {
    const card = A.parse(JSON.stringify({id, limitsFetchedAt:now,
      limits:[{label:'Weekly', percent:85}]}), 'fixture', now);
    const [limit] = card.limits;
    assert.deepEqual(A.meterAppearance(limit), {text:'Warning · 85%', fraction:0.85, tone:'warning', critical:false});
  }
});

const fleetFixture = {
  schema:1, generated_at:'2026-07-14T22:10:00Z', timezone:'Europe/Amsterdam',
  days:[
    {date:'2026-07-09', tokens:50, input:30, output:20},
    {date:'2026-07-14', tokens:877},
    {date:'2026-07-15', tokens:123, input:100, output:23},
  ],
  partial:true, missing:['cli'], cost_usd:0.12
};
const fleetNow = Date.parse('2026-07-14T22:15:00Z');
const fleetCard = (geminiUsage = fleetFixture, at = fleetNow) =>
  A.parse(JSON.stringify({id:'gemini-team-premium', provider:'google', geminiUsage}), 'adapter.json', at);

test('Gemini counts known Amsterdam days and leaves gaps and unknown splits blank', () => {
  const card = fleetCard();
  const usage = A.geminiSummary(card.geminiUsage, fleetNow);
  assert.equal(card.name, 'Gemini');
  assert.equal(card.tier, 'Team Premium');
  assert.equal(card.providerGroup, 'google');
  assert.equal(card.unavailable, false);
  assert.equal(card.showLocalStats, false);
  assert.deepEqual(card.limits, []);
  assert.deepEqual(usage.today, fleetFixture.days[2]);
  assert.deepEqual(usage.seven, {tokens:1050, input:null, output:null});
  assert.equal(usage.partial, true);
  assert.equal(usage.stale, false);
  assert.equal(usage.costUsd, 0.12);
  assert.deepEqual(usage.days[1], {date:'2026-07-10', tokens:null});
  assert.equal(A.geminiTokens(usage.today), '123 tokens · 100 in · 23 out');
  assert.equal(A.geminiTokens(usage.days[1]), '—');
  assert.equal(A.geminiTokens({tokens:0, input:0}), '0 tokens · 0 in');
});

test('Gemini distinguishes an explicit zero from an absent report across Amsterdam midnight', () => {
  const days = ['09', '10', '11', '12', '13', '14', '15'].map(date =>
    ({date:'2026-07-' + date, tokens:0, input:0, output:0}));
  const usage = fleetCard({...fleetFixture, days, partial:false, missing:[], cost_usd:0}).geminiUsage;
  const complete = A.geminiSummary(usage, fleetNow);
  assert.equal(complete.today.tokens, 0);
  assert.deepEqual(complete.seven, {tokens:0, input:0, output:0});
  assert.equal(complete.partial, false);
  assert.equal(complete.costUsd, 0);
  const empty = A.geminiSummary(fleetCard({...fleetFixture, days:[]}).geminiUsage, fleetNow);
  assert.equal(empty.hasDays, false);
  assert.equal(empty.today, null);
  assert.equal(empty.seven.tokens, null);

  const aged = A.geminiSummary(fleetCard().geminiUsage, fleetNow + 3 * 3600000);
  assert.equal(aged.stale, true);
  assert.equal(aged.today.tokens, 123);
  const rollover = A.geminiSummary(fleetCard().geminiUsage, Date.parse('2026-07-15T22:00:00Z'));
  assert.equal(rollover.stale, true);
  assert.equal(rollover.today, null);
  assert.equal(rollover.costUsd, null);
  assert.deepEqual(rollover.seven, {tokens:1000, input:null, output:null});
  assert.equal(rollover.days[0].date, '2026-07-10');
});

test('Gemini Amsterdam day switches on the correct evenings around both DST changes', () => {
  for (const [generated_at, date] of [
    ['2026-03-28T22:30Z', '2026-03-28'],
    ['2026-03-29T22:30:00Z', '2026-03-30'],
    ['2026-10-24T22:30:00Z', '2026-10-25'],
    ['2026-10-25T22:30:00Z', '2026-10-25'],
  ]) {
    const time = Date.parse(generated_at);
    const card = fleetCard({...fleetFixture, generated_at, days:[{date, tokens:1}]}, time);
    const summary = A.geminiSummary(card.geminiUsage, time);
    assert.equal(summary.today.date, date);
  }
});

test('Gemini rejects malformed dates and invalid token counts at the adapter boundary', () => {
  for (const invalid of [
    {generated_at:'2026-02-31T12:00:00Z'},
    {days:[...fleetFixture.days].reverse()},
    {days:[fleetFixture.days[0], fleetFixture.days[0]]},
    {days:[{date:'2026-07-08', tokens:0}]},
    {days:[{date:'2026-07-16', tokens:0}]},
    {days:[{date:'2026-07-15', tokens:-1}]},
    {days:[{date:'2026-07-15', tokens:'123'}]},
    {days:[{date:'2026-07-15', tokens:1, input:null}]},
    {days:[{date:'2026-07-15', tokens:1, output:2}]},
    {cost_usd:-1},
    {missing:null}, {missing:[{}]}, {missing:Array(8).fill('cli')},
    {days:{}}, {days:[null]}, {days:[[]]},
  ]) {
    assert.equal(fleetCard({...fleetFixture, ...invalid}).geminiUsage, null);
  }
});

test('Gemini cache projection keeps only fixed source identifiers and published fields', () => {
  const usage = fleetCard({...fleetFixture, partial:false, extra:'private export detail',
    missing:['local', 'private collector detail', 'api'],
    days:fleetFixture.days.map(day => ({...day, extra:'private day detail'}))}).geminiUsage;
  assert.deepEqual(usage, {...fleetFixture, generated_at:'2026-07-14T22:10:00.000Z',
    missing:['local', 'api'], partial:true});
});

test('Gemini selects a usable export and the best current Team Premium readings independently', () => {
  const at = fleetNow + 3 * 3600000;
  const parse = record => A.parse(JSON.stringify(record), record.id + '.json', at);
  const plan = {id:'gemini-team-premium', provider:'command', collectorProvider:'gemini',
    billing:'subscription', ready:true, updatedAt:new Date(at).toISOString()};
  const session = {label:'Session (5-hour)', percent:25};
  const weekly = {label:'Weekly (7-day)', percent:0};
  const usage = fleetCard(fleetFixture, at);
  const empty = fleetCard({...fleetFixture, generated_at:new Date(at).toISOString(), days:[]}, at);
  const valid = parse({...plan, limitsFetchedAt:at - 3000, limits:[session]});
  const old = parse({...plan, limitsFetchedAt:at - 7200001, limits:[{...session, percent:90}]});
  const teamLegacy = {id:'agy', provider:'agy', tierLabel:'  Gemini Team Premium ', limitsFetchedAt:at - 1000};
  const weeklySource = parse({...teamLegacy, limits:[{...weekly, title:'Weekly'}]});
  const free = parse({...teamLegacy, tierLabel:'Free', limitsFetchedAt:at, limits:[{...session, percent:99}]});
  const expired = parse({...teamLegacy, limitsFetchedAt:at, limits:[{...session, percent:95, resetsAt:new Date(at).toISOString()}]});
  const rows = [usage, empty, valid, old, weeklySource, free, expired];
  const [card, ...rest] = A.fold(rows);
  assert.deepEqual(rest, []);
  assert.equal(card.name, 'Gemini');
  assert.equal(card.tier, 'Team Premium');
  assert.equal(card.origin, usage);
  assert.equal(card.geminiUsage, usage.geminiUsage);
  assert.equal(A.geminiSummary(card.geminiUsage, at).stale, true);
  assert.deepEqual(Object.fromEntries(card.limits.map(limit => [limit.label, limit.percent])),
    {'Session (5-hour)':25, 'Weekly (7-day)':0});
  const foldedWeekly = card.limits.find(limit => limit.label === 'Weekly (7-day)');
  assert.notEqual(foldedWeekly, weeklySource.limits[0]);
  assert.deepEqual(A.meterAppearance(foldedWeekly), {text:'0%', fraction:0, tone:'accent', critical:false});
  assert.equal(card.meterStale, false);
  assert.equal(card.meterAt, weeklySource.meterAt);
  assert.deepEqual(usage.limits, []);
});

test('legacy-only Gemini shows one card with provider meters and message history', () => {
  const at = Date.parse('2026-07-15T12:15:00Z');
  const parse = record => A.parse(JSON.stringify(record), record.id + '.json', at);
  const usage = parse({id:'agy', provider:'agy', tierLabel:'Pro', updatedAt:new Date(at - 60000).toISOString(),
    limitsFetchedAt:at - 60000, limits:[{label:'Provider quota', percent:37}], todayRequests:4,
    recentDays:[{date:'2026-07-15', messageCount:4}]});
  const empty = parse({id:'gemini-google', provider:'command', updatedAt:new Date(at).toISOString()});
  const other = parse({id:'gemini-unrelated', provider:'gemini', todayTotalTokens:42});
  const cards = A.fold(A.visible([usage, empty, other], false));
  const fallback = cards.find(card => card.name === 'Gemini');
  assert.equal(cards.length, 2);
  assert.ok(cards.includes(other));
  assert.equal(fallback.origin, usage);
  assert.equal(fallback.geminiUsage, null);
  assert.equal(fallback.tier, 'Pro');
  assert.equal(fallback.limits[0].percent, 37);
  assert.equal(fallback.geminiReportedStats, '4 requests');
  assert.deepEqual(fallback.activity, [{date:'2026-07-15', count:4}]);
});

test('Agents view keeps one canonical Gemini card and leaves source records and other accounts alone', () => {
  const retired = ['agy', 'gemini', 'gemini-shelby', 'gemini-google'].map(id =>
    A.parse(JSON.stringify({id, provider:'gemini', todayTotalTokens:999}), id + '.json', fleetNow));
  retired.push(A.parse('{"provider":"agy","todayTotalTokens":456}', 'agy.json', fleetNow));
  const canonical = fleetCard(), planOnly = fleetCard(null);
  const otherGoogle = A.parse('{"id":"gemini-api-plan","provider":"gemini","todayTotalTokens":42}', 'gemini.json', fleetNow);
  const claude = A.parse('{"id":"claude","provider":"claude","todayTotalTokens":3}', 'claude.json', fleetNow);
  const input = [...retired, planOnly, canonical, otherGoogle, claude];
  const original = JSON.stringify(input);
  const sections = A.sections(A.fold(input));
  assert.deepEqual(sections.map(section => section.heading), ['Anthropic', 'Google']);
  assert.deepEqual(sections[1].cards, [canonical, otherGoogle]);
  assert.equal(A.geminiSummary(canonical.geminiUsage, fleetNow).today.tokens, 123);
  assert.equal(JSON.stringify(input), original);
});

test('the Gemini plan card keeps its name next to another card named Gemini', () => {
  const other = A.parse('{"id":"gemini-api-plan","name":"Gemini","provider":"gemini","todayTotalTokens":42}', 'gemini.json', fleetNow);
  assert.deepEqual(A.fold([fleetCard(), other]).map(card => card.name).sort(), ['Gemini', 'Gemini (gemini-api-plan)']);
});

test('a card with the same ID and name gets its ID as a suffix only next to the plan card', () => {
  const twin = {id:'Gemini-Twin', name:'Gemini', limits:[]};
  const same = {id:'gemini', name:'Gemini', limits:[]};
  const names = cards => A.fold(cards).map(card => card.name).sort();
  // A synthetic plan name: foldGemini merges the ID "gemini" before the suffix step.
  assert.deepEqual(names([{...fleetCard(), name:'Grok'}, {id:'grok', name:'Grok', limits:[]}]), ['Grok', 'Grok (grok)']);
  assert.deepEqual(names([{id:'grok', name:'Grok', limits:[]}, {id:'other-grok', name:'Grok', limits:[]}]), ['Grok', 'Grok (other-grok)']);
  assert.deepEqual(names([fleetCard(), twin]), ['Gemini', 'Gemini (Gemini-Twin)']);
  assert.deepEqual(names([fleetCard(), same]), ['Gemini']);
});

test('shared stats links to the Gemini plan by its configured name show the card name', () => {
  const plan = A.parse(JSON.stringify({id:'gemini-team-premium', name:'Gemini Team Premium', provider:'google', geminiUsage:fleetFixture}), 'adapter.json', fleetNow);
  assert.equal(A.sharedStatsName({name:'Other', sharedStatsWith:'Gemini Team Premium'}, [plan]), 'Gemini');
});

test('a shared stats link named Gemini finds the same card for both row orders', () => {
  const plan = A.parse(JSON.stringify({id:'gemini-team-premium', name:'Gemini Team Premium', provider:'google', geminiUsage:fleetFixture}), 'adapter.json', fleetNow);
  const other = A.parse('{"id":"gemini-api-plan","name":"Gemini","provider":"gemini","todayTotalTokens":42}', 'gemini.json', fleetNow);
  const link = {name:'Other', sharedStatsWith:'Gemini'};
  // The view looks in the rows before the fold.
  assert.equal(A.sharedStatsName(link, [plan, other]), A.sharedStatsName(link, [other, plan]));
  assert.equal(A.sharedStatsName(link, A.fold([plan, other])), A.sharedStatsName(link, A.fold([other, plan])));
  // The configured plan name finds the plan card, also next to the other card.
  const planLink = {name:'Other', sharedStatsWith:'Gemini Team Premium'};
  for (const rows of [[plan, other], [other, plan]]) for (const list of [rows, A.fold(rows)])
    assert.equal(A.sharedStatsName(planLink, list), 'Gemini');
});

test('hidden shared stats owner leaves visible card stats intact', () => {
  const owner = {name:'owner', unavailable:true};
  const card = {name:'card', unavailable:false, sharedStatsWith:'owner', prompts:42, models:[{name:'model'}]};
  assert.deepEqual(A.visible([owner, card], false), [{...card, sharedStatsWith:''}]);
  assert.equal(A.visible([owner, card], true)[1].sharedStatsWith, 'owner');
  assert.equal(card.sharedStatsWith, 'owner');
});

test('shared stats links follow the owner display name', () => {
  const owner = A.parse(JSON.stringify({id:'cursor', name:'Cursor', todayPrompts:1}), 'cursor', now);
  const card = A.parse(JSON.stringify({id:'grokbot', name:'Grok Bot', sharedStatsWith:'Cursor', todayPrompts:2}), 'grokbot', now);
  const visible = A.visible([owner, card], false);
  assert.equal(visible[1].sharedStatsWith, 'Grok Build');
  assert.equal(A.sharedStatsName(card, [owner, card]), 'Grok Build');
  assert.equal(A.sharedStatsName(visible[1], visible), 'Grok Build');
  assert.equal(card.sharedStatsWith, 'Cursor');
  assert.equal(A.visible([owner, {...card, sharedStatsWith:'Grok Build'}], false)[1].sharedStatsWith, 'Grok Build');
  assert.equal(A.visible([{...owner, unavailable:true}, card], false)[0].sharedStatsWith, '');
});

test('category recognizes provider in full account id', () => {
  assert.equal(A.category({id:'claude-work'}), 'llm');
  assert.equal(A.category({id:'claude_work'}), 'llm');
  assert.equal(A.category({id:'notclaude_work'}), 'other');
});


test('services report credit balances without plan limits', () => {
  const updatedAt = new Date(now).toISOString();
  const balance = {remaining:1234.5, funded:0, spent:0, currency:'credits', estimated:false};
  const record = {provider:'other', ready:true, limits:[], updatedAt, balance};
  const parse = changes => A.parse(JSON.stringify({...record, ...changes}), 'service', now);
  const fresh = parse({});
  assert.deepEqual(A.visible([fresh], false), [fresh]);
  assert.equal(fresh.paidAllowance.text, 'Credits · 1234.50');
  assert.equal(fresh.paidAllowance.fraction, null);
  assert.equal(fresh.paidAllowance.muted, false);
  assert.equal(parse({balance:{...balance, remaining:0}}).paidAllowance.text, 'Credits · 0.00');
  for (const updatedAt of [undefined, new Date(now - 7200001).toISOString()]) {
    const row = parse({updatedAt});
    assert.equal(row.paidAllowance.text, 'Credits · 1234.50 · Last known');
    assert.equal(row.paidAllowance.muted, true);
  }
  for (const changes of [{ready:false}, {ready:undefined}, {ready:1}, {balance:{...balance, currency:'USD'}},
    {balance:{remaining:1234.5}}, ...[-1, '12', null].map(remaining => ({balance:{...balance, remaining}}))]) {
    const row = parse(changes);
    assert.equal(row.paidAllowance, null);
    assert.deepEqual(A.visible([row], false), []);
  }
  const infinite = A.parse('{"ready":true,"balance":{"remaining":1e999,"currency":"credits"}}', 'service', now);
  assert.equal(infinite.paidAllowance, null);
});

test('service allowances use the Codex credit format and require a ready report', () => {
  const paidAllowance = {state:'active', balance:'1234.5', fetched_at:now, stale:false};
  const parse = (provider, changes) => A.parse(JSON.stringify({provider, ready:true, limits:[], paidAllowance, ...changes}), 'service', now);
  for (const provider of ['openai', 'gemini', 'other']) {
    assert.equal(parse(provider).paidAllowance.text, 'Credits · 1234.50');
    assert.equal(parse(provider, {paidAllowance:{...paidAllowance, balance:1234.5, currency:'credits'}}).paidAllowance.text, 'Credits · 1234.50');
    assert.equal(parse(provider, {paidAllowance:{...paidAllowance, stale:true}}).paidAllowance.muted, true);
    for (const ready of [false, undefined, 'true']) {
      const unavailable = parse(provider, {ready});
      assert.equal(unavailable.paidAllowance, null);
      assert.equal(unavailable.unavailable, true);
    }
  }
  const balance = {remaining:10, currency:'credits'};
  for (const unusable of [null, [], {...paidAllowance, currency:'USD'}, {...paidAllowance, currency:null},
    {...paidAllowance, state:'unlimited'}, {...paidAllowance, balance:-1}, {...paidAllowance, balance:'bad'}]) {
    assert.equal(parse('other', {paidAllowance:unusable}).paidAllowance, null);
    assert.equal(parse('other', {paidAllowance:unusable, balance, updatedAt:new Date(now).toISOString()}).paidAllowance.text, 'Credits · 10.00');
  }
  const raw = '{"ready":true,"paidAllowance":{"state":"active","balance":1e999}';
  assert.equal(A.parse(raw + '}', 'service', now).paidAllowance, null);
  assert.equal(A.parse(raw + ',"balance":{"remaining":10,"currency":"credits"}}', 'service', now).paidAllowance.text,
    'Credits · 10.00 · Last known');
  const codex = parse('codex', {ready:false});
  assert.equal(codex.paidAllowance.text, 'Credits · 1234.50');
  assert.equal(codex.unavailable, false);
  const claude = parse('claude', {ready:false});
  assert.equal(claude.paidAllowance.text, 'Extra usage · Active');
  assert.equal(claude.unavailable, false);
  for (const provider of ['claude', 'codex']) {
    assert.equal(parse(provider, {paidAllowance:undefined, balance}).paidAllowance, null);
    assert.equal(parse(provider, {paidAllowance:[], balance}).paidAllowance, null);
  }
  assert.equal(parse('codex', {paidAllowance:{...paidAllowance, currency:'USD', credit_cap:'2500'}}).paidAllowance.text, 'Credits · 1234.50 / 2500.00');
  assert.equal(parse('codex', {paidAllowance:{...paidAllowance, balance:1234.5}, balance}).paidAllowance, null);
  assert.equal(parse('codex', {paidAllowance:{...paidAllowance, state:'unlimited'}}).paidAllowance.text, 'Credits · Unlimited');
  assert.equal(parse('codex', {paidAllowance:{...paidAllowance, state:'none'}}).paidAllowance.text, 'Credits · None');
  assert.equal(parse('other', {balance:{remaining:1234.5, currency:'credits'}, paidAllowance:{...paidAllowance, balance:'0'}})
    .paidAllowance.text, 'Credits · 0.00');
});

test('even rows fill the available width with balanced whole-pixel cells', () => {
  for (const minimum of [160, 340, 270]) {
    for (let count = 0; count <= 8; count++) {
      for (let width = 300; width <= 2600; width++) {
        const rows = A.evenRows(count, width, minimum);
        const max = Math.max(1, Math.floor((width + 10) / (minimum + 10)));
        assert.equal(rows.length, Math.ceil(count / max));
        assert.equal(rows.flat().length, count);
        if (!rows.length) continue;
        const sizes = rows.map(row => row.length);
        assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
        rows.forEach(row => {
          assert.ok(row.length <= max);
          const widths = row.map(cell => cell.width);
          assert.ok(Math.max(...widths) - Math.min(...widths) <= 1);
          let x = 0;
          row.forEach(cell => {
            assert.equal(cell.x, x);
            assert.ok(Number.isInteger(cell.width) && cell.width >= Math.min(width, minimum));
            x += cell.width + 10;
          });
          assert.equal(x - 10, width);
        });
      }
    }
  }
  assert.deepEqual(A.evenRows(6, 1750, 340).map(row => row.length), [3, 3]);
  const last = A.evenRows(4, 1400.75, 340)[0].at(-1);
  assert.equal(last.x + last.width, 1400);
});

test('four subscription cards use balanced rows down to the four-card threshold', () => {
  for (const [width, sizes] of [[1252, [4]], [1110, [4]], [1109, [2, 2]], [412, [1, 1, 1, 1]]]) {
    assert.deepEqual(A.evenRows(4, width, 270).map(row => row.length), sizes);
  }
});

test('account key status accepts only known values', () => {
  for (const status of ['ok', 'no-identity', 'identity-too-large', 'identity-unreadable']) {
    assert.equal(A.parse(JSON.stringify({accountKeysStatus:status}), 'x', now).accountKeysStatus, status);
  }
  for (const status of ['invalid', 'OK', null, 1, ['ok']]) {
    assert.equal(A.parse(JSON.stringify({accountKeysStatus:status}), 'x', now).accountKeysStatus, '');
  }
  assert.equal(A.parse('{}', 'x', now).accountKeysStatus, '');
});

test('account keys are validated and local activity starts at first day', () => {
  const key = 'claude:id:0123456789abcdef';
  const card = A.parse(JSON.stringify({accountKeys:[key, 'claude:unknown', 2, ...Array(10).fill(key)]}), 'x', now);
  assert.deepEqual(card.accountKeys, Array(8).fill(key));
  assert.deepEqual(A.activity([{date:'2026-10-30', messageCount:4}], now).map(x => x.count), [4, 0, 0]);
  assert.deepEqual(A.activity([{date:'2026-01-01', messageCount:1}], now), []);
  assert.deepEqual(A.activity([{date:'2026-01-01', messageCount:1}, {date:'2026-10-31', messageCount:3}], now).map(x => x.count), [3, 0]);
});

const meterNow = Date.parse('2026-12-09T12:00:00Z');
const meterReset = '2026-12-10T02:29:33.909000+00:00';
const meterUpdated = new Date(meterNow).toISOString();
// These fractions are the source readings. The reader converts them to percent.
function meterCard(record) {
  const normalized = {...record, limits:(record.limits || []).map(limit => ({...limit,
    percent:typeof limit.percent === 'number' ? Math.round(limit.percent * 10000) / 100 : limit.percent}))};
  return A.parse(JSON.stringify(normalized), record.id, meterNow);
}
function meterFixtures() {
  const cursor = {id:'cursor', name:'Cursor', ready:true, tierLabel:'Premium', updatedAt:meterUpdated,
    limitsFetchedAt:meterNow - 60000, hasLocalStats:false, limits:[
      {label:'Included total', title:'Weekly', percent:0.30899241603466954, resetsAt:meterReset},
      {label:'Auto models', title:'Auto models Weekly', percent:0.30899241603466954, resetsAt:meterReset}]};
  const bot = {id:'grokbot', name:'Grok Bot', ready:true, tierLabel:'Grok Bot Plan', updatedAt:meterUpdated,
    limitsFetchedAt:meterNow - 58000, hasLocalStats:false,
    limits:[{label:'Weekly', percent:0.30899241603466954, resetsAt:meterReset}]};
  const old = {id:'grok', name:'Grok', tierLabel:'SuperGrok', updatedAt:meterUpdated, limitsStale:true,
    limitsFetchedAt:meterNow - 3.3 * 86400000, usageStatusText:'Limits paused', authHelpText:'Run login',
    todayPrompts:0, todaySessions:0, todayTotalTokens:0, limits:[{label:'Weekly', percent:0.26, resetsAt:meterReset}]};
  const live = {id:'grok', name:'Grok', tierLabel:'SuperGrok', updatedAt:meterUpdated,
    limitsFetchedAt:meterNow - 4 * 60000, todayPrompts:3, todaySessions:2, todayTotalTokens:150,
    limits:[{label:'Weekly', percent:0.3, resetsAt:meterReset}]};
  const other = {id:'other-grok', name:'Grok', tierLabel:'Grok Pro', updatedAt:meterUpdated, limitsFetchedAt:meterNow - 60000, hasLocalStats:false,
    limits:[{label:'Weekly (7-day)', percent:0.3, resetsAt:'2026-12-10T02:29:33Z'}]};
  return {cursor, bot, old, live, other};
}
function permutations(values) {
  if (values.length < 2) return [values];
  return values.flatMap((value, i) => permutations(values.filter((_, j) => i !== j)).map(rest => [value, ...rest]));
}

function precisionCard(name, reset, percent = 0.3) {
  return meterCard({id:name.toLowerCase(), name:'Grok ' + name, updatedAt:meterUpdated,
    limitsFetchedAt:meterNow, hasLocalStats:false, limits:[{label:'Weekly', percent, resetsAt:reset}]});
}

test('equal fractional readings at whole-minute resets stay separate in every order', () => {
  const resets = ['2027-02-01T00:00Z', '2027-02-01T00:00:00Z', '2027-02-01T00:00:00.000Z'];
  for (const resetA of resets) for (const resetB of resets) {
    const make = (id, name, label, resetsAt) => meterCard({id, name, updatedAt:meterUpdated,
      limitsFetchedAt:meterNow, hasLocalStats:false, limits:[{label, percent:0.315, resetsAt}]});
    const first = make('alpha', 'Grok Alpha', 'Monthly', resetA);
    const second = make('beta', 'Grok Beta', 'Weekly', resetB);
    const expected = JSON.stringify(A.fold([first, second]));
    for (const order of permutations([first, second])) {
      assert.equal(order[0].meterStale, false);
      assert.equal(order[1].meterStale, false);
      assert.equal(A.sameLimit(order[0].limits[0], order[1].limits[0], order[0].meterAt, order[1].meterAt), false);
      const folded = A.fold(order);
      assert.equal(JSON.stringify(folded), expected);
      assert.deepEqual(folded.map(card => card.name), ['Grok Alpha', 'Grok Beta']);
      assert.deepEqual(folded.map(card => card.limits[0].label), ['Monthly', 'Weekly']);
      assert.deepEqual(folded.map(card => card.limits[0].percent), [31.5, 31.5]);
      for (const card of folded) assert.equal(card.alsoReportedAs, undefined);
    }
  }
});

test('reset field validation rejects invalid dates and times without relying on Date.parse', () => {
  const limit = precisionCard('Alpha', '2026-12-10T02:29:33.909Z', 0.309).limits[0];
  // Keep the parsed instant finite so every string must pass reset-field validation itself.
  for (const reset of [
    '2027-00-01T02:29:33.909Z', '2027-13-01T02:29:33.909Z',
    '2027-01-00T02:29:33.909Z', '2027-01-32T02:29:33.909Z',
    '2027-04-31T02:29:33.909Z', '2027-02-29T02:29:33.909Z',
    '2027-02-30T02:29:33.909Z', '2100-02-29T02:29:33.909Z',
    '2027-01-01T24:29:33.909Z', '2027-01-01T02:60:33.909Z',
    '2027-01-01T02:29:60.909Z', '2027-01-01T02:29:33.909+24:00',
    '2027-01-01T02:29:33.909-24:00', '2027-01-01T02:29:33.909+00:60',
    '2027-01-01T02:29:33.909-00:60',
  ]) {
    const other = {...limit, resetsAt:reset};
    assert.equal(A.sameLimit(limit, other, meterNow, meterNow), false, reset);
    assert.equal(A.sameLimit(other, limit, meterNow, meterNow), false, reset);
  }
  for (const reset of [
    '2028-02-29T02:29:33.909Z', '2000-02-29T02:29:33.909Z',
    '2400-02-29T02:29:33.909Z', '2027-04-30T23:59:59.909+23:59',
    '2027-01-01T00:00:00.909-23:59',
  ]) {
    const other = {...limit, resetsAt:reset};
    assert.equal(A.sameLimit(limit, other, meterNow, meterNow), true, reset);
    assert.equal(A.sameLimit(other, limit, meterNow, meterNow), true, reset);
  }
});

test('invalid calendar resets never fold, while leap day does', () => {
  for (const [invalid, valid] of [
    ['2027-02-30T02:29:33.909Z', '2027-03-02T02:29:33.909Z'],
    ['2027-13-01T02:29:33.909Z', '2028-01-01T02:29:33.909Z'],
    ['2027-01-01T24:29:33.909Z', '2027-01-02T00:29:33.909Z'],
    ['2027-01-01T02:29:33.909+24:00', '2026-12-31T02:29:33.909Z'],
  ]) {
    const first = precisionCard('Alpha', invalid, 0.309), second = precisionCard('Beta', valid, 0.309);
    if (invalid.indexOf('2027-02-30') === 0) assert.equal(first.limits[0].resetMs, second.limits[0].resetMs);
    for (const order of permutations([first, second])) {
      assert.equal(order[0].meterStale, false);
      assert.equal(order[1].meterStale, false);
      assert.equal(A.sameLimit(order[0].limits[0], order[1].limits[0], order[0].meterAt, order[1].meterAt), false, invalid);
      assert.equal(A.fold(order).length, 2, invalid);
    }
  }
  const leap = '2028-02-29T02:29:33.909Z';
  const first = precisionCard('Alpha', leap, 0.309), second = precisionCard('Beta', leap, 0.309);
  for (const order of permutations([first, second])) {
    assert.equal(A.sameLimit(order[0].limits[0], order[1].limits[0], order[0].meterAt, order[1].meterAt), true);
    assert.equal(A.fold(order).length, 1);
  }
});

test('unknown reset syntax keeps fresh same-family cards separate in every order', () => {
  const zoneless = '2026-12-10T02:29:33.909';
  const cases = [
    ['2026-12-10 02:29:33.909Z', '2026-12-10T02:29:34.909Z'],
    [zoneless, new Date(Date.parse(zoneless)).toISOString()],
    ['2027', '2027-01-01T00:00:34.909Z'],
    [2027, '2027-01-01T00:00:34.909Z'],
    ['December 10, 2026 02:29:33.909 GMT', '2026-12-10T02:29:34.909Z'],
    ['not a reset', '2026-12-10T02:29:34.909Z'],
  ];
  for (const [unknown, valid] of cases) {
    const first = precisionCard('Alpha', unknown), second = precisionCard('Beta', valid);
    assert.equal(first.meterStale, false);
    assert.equal(second.meterStale, false);
    assert.equal(first.limits[0].percent, 30);
    assert.equal(first.limits[0].reset, A.reset(unknown, meterNow));
    const expected = JSON.stringify(A.fold([first, second]));
    for (const order of permutations([first, second])) {
      assert.equal(A.sameLimit(order[0].limits[0], order[1].limits[0], order[0].meterAt, order[1].meterAt), false, String(unknown));
      const folded = A.fold(order);
      assert.equal(JSON.stringify(folded), expected);
      assert.equal(folded.length, 2, String(unknown));
      for (const card of folded) {
        assert.equal(card.limits.length, 1);
        assert.equal(card.alsoReportedAs, undefined);
        assert.equal(card.meterFoldedInto, undefined);
      }
    }
  }
});

test('folding recognizes only the complete reset grammar', () => {
  const limit = precisionCard('Alpha', '2026-12-10T02:29:33.909Z').limits[0];
  for (const reset of [
    '2026-12-10T02:29Z', '2026-12-10t02:29z',
    '2026-12-10T02:29:33Z', '2026-12-10t02:29:33z',
    '2026-12-10T02:29:33.9Z', '2026-12-10T02:29:33.90+00:00',
    '2026-12-10T02:29:33.909-01:30', '2026-12-10T02:29:33.909123456Z',
  ]) {
    const other = {...limit, resetsAt:reset};
    assert.equal(A.sameLimit(limit, other, meterNow, meterNow), true, reset);
    assert.equal(A.sameLimit(other, limit, meterNow, meterNow), true, reset);
  }
  for (const reset of [
    '', null, 2027, '2027', 'not a reset', '2026-12-10 02:29:33.909Z',
    '2026-12-10T02:29:33.909', '2026-12-10T02:29:33.909Z\n',
    ' 2026-12-10T02:29:33.909Z', '2026-12-10T02:29:33.909Z trailing',
    '2026-12-10T02:29:33.9090000000Z', '2026-12-10T02:29:33.Z',
    '2026-12-10T02:29.9Z', '2026-12-10T02:29:33+0000',
    '2026-12-10T02:29:33+00', '2026-12-10T02:29:33zZ',
  ]) {
    const other = {...limit, resetsAt:reset};
    assert.equal(A.sameLimit(limit, other, meterNow, meterNow), false, String(reset));
    assert.equal(A.sameLimit(other, limit, meterNow, meterNow), false, String(reset));
  }
});

test('millisecond reset differences keep fresh same-family cards separate in every order', () => {
  const reset = '2026-12-10T02:29:33.909Z';
  for (const [otherReset, agrees] of [
    ['2026-12-10T02:29:34.909Z', false],
    ['2026-12-10T02:29:33.910Z', false],
    [reset, true],
  ]) {
    const first = precisionCard('Alpha', reset), second = precisionCard('Beta', otherReset);
    const expected = JSON.stringify(A.fold([first, second]));
    for (const order of permutations([first, second])) {
      assert.equal(order[0].meterStale, false);
      assert.equal(order[1].meterStale, false);
      assert.equal(A.sameLimit(order[0].limits[0], order[1].limits[0], order[0].meterAt, order[1].meterAt), agrees);
      const folded = A.fold(order);
      assert.equal(JSON.stringify(folded), expected);
      assert.equal(folded.length, agrees ? 1 : 2);
      if (agrees) assert.deepEqual(folded[0].alsoReportedAs.map(report => report.name), ['Grok Beta']);
      else for (const card of folded) {
        assert.equal(card.limits.length, 1);
        assert.equal(card.alsoReportedAs, undefined);
        assert.equal(card.meterFoldedInto, undefined);
      }
    }
  }
});

test('resets agree only within the coarser declared precision', () => {
  const cases = [
    ['2026-12-10T02:29Z', '2026-12-10T02:29:59.999Z', true],
    ['2026-12-10T02:29Z', '2026-12-10T02:29:00Z', false],
    ['2026-12-10T02:29:00Z', '2026-12-10T02:29:00.000Z', false],
    ['2026-12-10T02:29:00Z', '2026-12-10T02:29:00.001Z', true],
    ['2026-12-10T02:29:00.001Z', '2026-12-10T02:29:00.001Z', true],
    ['2026-12-10T02:29Z', '2026-12-10T02:30:00.001Z', false],
    ['2026-12-10T02:29:33Z', '2026-12-10T02:29:33.909Z', true],
    ['2026-12-10T02:29:33Z', '2026-12-10T02:29:34Z', false],
    ['2026-12-10T02:29:33.999Z', '2026-12-10T02:29:34Z', false],
    ['2026-12-10T02:29:33.9Z', '2026-12-10T02:29:33.999Z', true],
    ['2026-12-10T02:29:33.9Z', '2026-12-10T02:29:33.899Z', false],
    ['2026-12-10T02:29:33.90Z', '2026-12-10T02:29:33.909Z', true],
    ['2026-12-10T02:29:33.90Z', '2026-12-10T02:29:33.899Z', false],
    ['2026-12-10T02:29:33.909001Z', '2026-12-10T02:29:33.909999Z', true],
    ['2026-12-10T02:29:33.909Z', '2026-12-10T03:29:33.909+01:00', true],
  ];
  for (const [resetA, resetB, agrees] of cases) {
    const first = precisionCard('Alpha', resetA), second = precisionCard('Beta', resetB, 0.309);
    const expected = JSON.stringify(A.fold([first, second]));
    for (const order of permutations([first, second])) {
      assert.equal(A.sameLimit(order[0].limits[0], order[1].limits[0], order[0].meterAt, order[1].meterAt), agrees, `${resetA} / ${resetB}`);
      const folded = A.fold(order);
      assert.equal(JSON.stringify(folded), expected);
      assert.equal(folded.length, agrees ? 1 : 2, `${resetA} / ${resetB}`);
      if (!agrees) for (const card of folded) {
        assert.equal(card.limits.length, 1);
        assert.equal(card.alsoReportedAs, undefined);
        assert.equal(card.meterFoldedInto, undefined);
      }
    }
  }
});

test('Grok Build rename is limited to the old exact identity', () => {
  for (const [record, expected] of [
    [{id:'cursor', name:'Cursor'}, 'Grok Build'], [{id:'CURSOR', name:'  cursor  '}, 'Grok Build'],
    [{provider:'cursor'}, 'Grok Build'], [{id:'cursor', name:'Grok Build'}, 'Grok Build'],
    [{id:'cursor', name:'Work Cursor'}, 'Work Cursor'], [{id:'grok', name:'Grok'}, 'Grok']
  ]) assert.equal(meterCard(record).name, expected);
  assert.equal(meterCard({id:'cursor', name:'Cursor'}).category, 'llm');
});

test('meter freshness uses the fetch time and ended windows hide their percent', () => {
  const {old} = meterFixtures();
  const card = meterCard({...old, limits:[{label:'Weekly', percent:0.96, resetsAt:meterReset,
    history:[[meterNow / 1000 - 7200, 80], [meterNow / 1000, 96]]}]});
  assert.equal(card.stale, false);
  assert.equal(card.meterStale, true);
  assert.equal(card.meterAge, '3 d');
  assert.equal(card.limits[0].stale, true);
  assert.equal(card.limits[0].forecast, null);
  assert.equal(card.limits[0].level, 'Critical');
  assert.equal(meterCard({...old, limitsStale:false}).meterStale, true);
  const freshFetch = meterCard({...old, limitsStale:false, updatedAt:'2026-12-01T12:00:00Z', limitsFetchedAt:meterNow-60000,
    limits:[{label:'Weekly', percent:0.4, resetsAt:meterReset, history:[[meterNow / 1000 - 7200, 20], [meterNow / 1000, 40]]}]});
  assert.equal(freshFetch.meterStale, false);
  assert.notEqual(freshFetch.limits[0].forecast, null);
  for (const value of [0, -1, null, false, {}, [], 'not a time', '2026-12-01T00:00:00', meterNow + 3600000]) {
    const unknown = meterCard({...old, limitsStale:false, updatedAt:meterUpdated, limitsFetchedAt:value});
    assert.equal(unknown.meterAt, null);
    assert.equal(unknown.meterStale, true);
    assert.equal(unknown.meterAge, 'age unknown');
    assert.equal(unknown.limits[0].forecast, null);
    assert.equal(unknown.limits[0].level, '');
  }
  const nonFinite = A.parse('{"name":"Agent","updatedAt":"2026-12-09T12:00:00Z","limitsFetchedAt":1e400,"limits":[{"percent":96}]}', 'agent', meterNow);
  assert.equal(nonFinite.meterAt, null);
  assert.equal(nonFinite.meterStale, true);
  assert.equal(nonFinite.meterAge, 'age unknown');
  const zoned = meterCard({...old, limitsStale:false, limitsFetchedAt:new Date(meterNow - 60000).toISOString()});
  assert.equal(zoned.meterAt, meterNow - 60000);
  for (const [value, expected] of [[meterNow + 300000, meterNow + 300000], [meterNow + 300001, null]])
    assert.equal(meterCard({...old, limitsStale:false, limitsFetchedAt:value}).meterAt, expected);
  const {limitsFetchedAt, ...withoutFetch} = old;
  const fallback = meterCard({...withoutFetch, limitsStale:false, updatedAt:meterUpdated});
  assert.equal(fallback.meterAt, meterNow);
  assert.equal(fallback.meterStale, false);
  const futureUpdated = meterCard({...withoutFetch, limitsStale:false, updatedAt:new Date(meterNow + 3600000).toISOString()});
  assert.equal(futureUpdated.age, 'Updated just now');
  assert.equal(futureUpdated.meterAt, meterNow);
  assert.equal(futureUpdated.meterStale, false);
  assert.equal(futureUpdated.meterAge, '0 min');
  const staleWithoutFetch = meterCard({...withoutFetch, limitsStale:true, updatedAt:meterUpdated});
  assert.equal(staleWithoutFetch.meterAt, null);
  const ended = meterCard({...old, limits:[{label:'Weekly', percent:0.26, resetsAt:'2026-12-09T11:59:59Z'}]});
  assert.equal(ended.limits[0].percent, null);
  assert.equal(ended.limits[0].reset, 'window ended');
  assert.equal(ended.limits[0].forecast, null);
});

test('meter timestamps use the strict shared date grammar', () => {
  const cases = [
    ['2026-01-01T00:00:00.123456+00:00', 1767225600123],
    ['2026-01-01T00:00:00.123Z', 1767225600123],
    ['2026-01-01T00:00:00Z', 1767225600000],
    ['2026-01-01T24:00:00Z', null],
    ['2026-02-30T00:00:00Z', null],
    ['2026-01-01t00:00:00z', null],
    ['2026-01-01T00:00:00+0200', null],
    ['2026-01-01T00:00:00', null],
  ];
  const extra = [
    ['2024-02-29T03:04:05.123456789+02:30', Date.UTC(2024, 1, 29, 0, 34, 5, 123)],
    ['2026-01-01T00:00:00-03:30', Date.UTC(2026, 0, 1, 3, 30)],
    ['2026-02-29T00:00:00Z', null], ['2026-04-31T12:00:00Z', null],
    ['2026-01-01T00:00Z', null], ['2026-01-01T00:00:00.1234567890Z', null],
    ['2026-01-01T00:00:00+24:00', null], ['2026-01-01T00:00:00+01:60', null],
    ['2026-01-01T00:00:00Z\n', null],
  ];
  for (const [value, expected] of cases.concat(extra)) {
    const record = {id:'grok', name:'Grok', limits:[{percent:96}], limitsFetchedAt:value};
    assert.equal(meterCard(record).meterAt, expected, value);
  }
});

test('fallback meter time uses the same date parsing as the card age', () => {
  for (const value of ['2026-12-09T11:58:30.123456+00:00', '2026-12-09T11:58:30Z',
    '2026-12-09T11:58:30', '2026-12-09t11:58:30z', '2026-02-30T00:00:00Z',
    new Date(meterNow + 1000).toISOString(), 'bad', null]) {
    const card = meterCard({id:'grok', name:'Grok', updatedAt:value, limits:[{percent:0.96}]});
    const parsed = Date.parse(value);
    const expected = Number.isFinite(parsed) ? Math.min(parsed, meterNow) : null;
    assert.equal(card.meterAt, expected, String(value));
    assert.equal(card.age, A.age(value, meterNow).text, String(value));
    assert.equal(card.meterAge === 'age unknown', expected === null, String(value));
    if (expected !== null && meterNow - expected <= 7200000) assert.equal(card.meterStale, false);
  }
  const futureRecord = {updatedAt:new Date(meterNow + 3600000).toISOString(),
    limits:[{label:'Weekly', percent:0.96, resetsAt:meterReset,
      history:[[meterNow / 1000 - 4 * 3600, 80], [meterNow / 1000, 96]]}]};
  const future = meterCard(futureRecord);
  const current = meterCard({...futureRecord, updatedAt:meterUpdated});
  assert.equal(future.age, 'Updated just now');
  assert.equal(future.stale, false);
  assert.equal(future.meterAt, meterNow);
  assert.equal(future.meterAge, '0 min');
  assert.equal(future.meterStale, false);
  assert.equal(future.limits[0].level, 'Critical');
  assert.equal(future.limits[0].forecast.kind, 'full');
  assert.deepEqual(future.limits[0].forecast, current.limits[0].forecast);
  const recent = meterCard({updatedAt:new Date(meterNow - 60000).toISOString(), limits:[{percent:0.96}]});
  assert.equal(recent.age, 'Updated 1 min ago');
  assert.equal(recent.meterAt, meterNow - 60000);
  assert.equal(recent.meterStale, false);
  const stale = meterCard({updatedAt:meterUpdated, limitsStale:true, limits:[{percent:0.96}]});
  assert.equal(stale.meterAt, null);
  assert.equal(stale.meterAge, 'age unknown');
});

test('meter source is optional, sanitized and limited to 40 characters', () => {
  for (const [value, expected] of [[undefined, ''], [null, ''], [123, ''], ['phone', 'phone'],
    ['phone token=abc', 'phone [redacted]'], ['a '.repeat(30), 'a '.repeat(20)]]) {
    assert.equal(meterCard({meterSource:value}).meterSource, expected);
  }
});

test('stale and unknown-age readings retain their warning levels', () => {
  const {old} = meterFixtures();
  for (const [value, level] of [[0.799, ''], [0.8, 'Warning'], [0.949, 'Warning'], [0.95, 'Critical']]) {
    for (const fetch of [0, meterNow - 3 * 86400000]) {
      const card = meterCard({...old, limitsStale:false, limitsFetchedAt:fetch,
        limits:[{label:'Weekly', percent:value, resetsAt:meterReset}]});
      assert.equal(card.limits[0].level, level);
      assert.equal(card.limits[0].forecast, null);
      assert.equal(card.limits[0].stale, true);
      const appearance = A.meterAppearance(card.limits[0]);
      assert.equal(appearance.text, (level ? level + ' · ' : '') + '≈' + A.percent(value * 100) + ' · old');
      assert.equal(appearance.tone, 'neutral');
      assert.equal(appearance.critical, false);
    }
  }
  for (const [value, level, tone, critical] of [[0.4, '', 'accent', false], [0.8, 'Warning', 'warning', false], [0.96, 'Critical', 'critical', true]]) {
    const card = meterCard({...old, limitsStale:false, limitsFetchedAt:meterNow,
      limits:[{label:'Weekly', percent:value, resetsAt:meterReset}]});
    assert.deepEqual(A.meterAppearance(card.limits[0]), {text:(level ? level + ' · ' : '') + A.percent(value * 100), fraction:value, tone, critical});
  }
});

test('same-meter cards fold fresh reports and keep the stale reading visible', () => {
  const {cursor, bot, old} = meterFixtures();
  const input = [cursor, bot, old].map(meterCard);
  const expected = JSON.stringify(A.fold(input));
  for (const order of permutations(input)) {
    const folded = A.fold(order);
    assert.equal(JSON.stringify(folded), expected);
    assert.equal(folded.length, 2);
    assert.equal(folded[0].name, 'Grok Build');
    assert.equal(folded[0].limits.length, 2);
    assert.equal(folded[0].meterStale, false);
    assert.deepEqual(folded[0].alsoReportedAs.map(report => report.name), ['Grok Bot']);
    assert.equal(folded[0].alsoReportedAs[0].percent, 30.9);
    assert.equal(folded[1].name, 'Grok');
    assert.equal(folded[1].meterAge, '3 d');
    assert.equal(folded[1].meterStale, true);
    assert.equal(folded[1].limits[0].percent, 26);
    assert.equal(folded[1].limits[0].stale, true);
    assert.equal(folded[1].limits[0].forecast, null);
    assert.equal(folded[1].limits[0].level, '');
    assert.equal(folded[0].origin, input[0]);
    assert.doesNotMatch(folded.map(card => card.name).join(' '), /Cursor/);
  }
});

test('live fractional reports with a distinctive reset still fold', () => {
  const reset = '2026-12-10T02:29:33.909Z', value = 30.899241603466954;
  const record = (id, name, limits) => A.parse(JSON.stringify({id, name, updatedAt:meterUpdated,
    limitsFetchedAt:meterNow, hasLocalStats:false, limits}), id, meterNow);
  const limit = label => ({label, percent:value, resetsAt:reset});
  const build = record('cursor', 'Cursor', [limit('Included total'), limit('Auto models')]);
  const bot = record('grokbot', 'Grok Bot', [limit('Weekly')]);
  const expected = JSON.stringify(A.fold([build, bot]));
  for (const order of permutations([build, bot])) {
    const folded = A.fold(order);
    assert.equal(JSON.stringify(folded), expected);
    assert.equal(folded.length, 1);
    assert.equal(folded[0].name, 'Grok Build');
    assert.deepEqual(folded[0].limits.map(item => item.readingPercent), [value, value]);
    assert.deepEqual(folded[0].alsoReportedAs.map(report => report.name), ['Grok Bot']);
  }
});

test('same-name fresh reports disclose their id and keep the real local activity', () => {
  const {live, other, cursor, bot} = meterFixtures();
  const unavailable = [cursor, bot].map(record => meterCard({...record, ready:false}));
  const local = [live, other].map(meterCard).concat(unavailable);
  const visible = A.visible(local, false);
  const folded = A.fold(visible);
  assert.equal(folded.length, 1);
  assert.equal(folded[0].name, 'Grok');
  assert.equal(folded[0].tier, 'SuperGrok');
  assert.equal(folded[0].alsoReportedAs[0].name, 'Grok (other-grok)');
  assert.equal(folded[0].tokens, 150);
  const combined = [cursor, bot, live].map(meterCard);
  const expected = JSON.stringify(A.fold(combined));
  for (const order of permutations(combined)) {
    const cards = A.fold(order);
    assert.equal(JSON.stringify(cards), expected);
    assert.deepEqual(cards.map(card => card.name), ['Grok Build', 'Grok']);
    assert.equal(cards[0].limits.length, 2);
    assert.equal(cards[1].limits.length, 0);
    assert.equal(cards[1].meterFoldedInto, 'Grok Build');
    assert.deepEqual(cards[1].meterFoldedLabels, ['Weekly']);
    assert.equal(cards[1].tokens, 150);
    assert.strictEqual(cards[1].origin, combined[2]);
  }
});

test('only the same family, category and level band can fold', () => {
  const {cursor, bot} = meterFixtures();
  const first = meterCard({...cursor, limits:[{...cursor.limits[0], percent:0.3}]});
  for (const other of [
    {...bot, id:'elevenlabs', name:'ElevenLabs', category:'llm', limits:[{...bot.limits[0], percent:0.31}]},
    {...bot, id:'video', name:'Grok Video', category:'video', limits:[{...bot.limits[0], percent:0.31}]},
    {...bot, id:'video-provider', name:'Runway', category:'video', limits:[{...bot.limits[0], percent:0.31}]},
  ]) for (const order of permutations([first, meterCard(other)])) assert.equal(A.fold(order).length, 2);

  for (const [low, high] of [[0.79, 0.8], [0.94, 0.95]]) {
    const older = meterCard({...cursor, limitsFetchedAt:meterNow-2000, todayPrompts:1,
      limits:[{...cursor.limits[0], percent:low}]});
    const newer = meterCard({...bot, limitsFetchedAt:meterNow,
      limits:[{...bot.limits[0], percent:high}]});
    for (const order of permutations([older, newer])) {
      const result = A.fold(order);
      assert.equal(result.length, 2);
      assert.equal(result.find(card => card.name === 'Grok Bot').limits[0].level, high === 0.95 ? 'Critical' : 'Warning');
    }
  }
});

test('folded labels use all absorbed meters and reports use the absorbed value', () => {
  const {cursor, bot} = meterFixtures();
  const build = meterCard({...cursor, limits:[...cursor.limits,
    {...cursor.limits[0], title:'Third'}]});
  const local = meterCard({...bot, todayPrompts:3, limits:[
    {...bot.limits[0], label:'Daily'}, {...bot.limits[0], label:'Monthly'}]});
  const report = meterCard({...bot, id:'third', name:'Grok Third', limits:[
    {...bot.limits[0], percent:0.3}, {...bot.limits[0], percent:0.3094}]});
  const result = A.fold([build, local, report]);
  assert.deepEqual(result.find(card => card.name === 'Grok Bot').meterFoldedLabels, ['Daily', 'Monthly']);
  assert.equal(result[0].limits[0].percent, 30.9);
  assert.equal(result[0].alsoReportedAs[0].percent, 30);
});

test('shared-stats partners cannot be absorbed and links still resolve', () => {
  const {cursor, bot} = meterFixtures();
  const owner = meterCard({...cursor, limits:[cursor.limits[0]]});
  const reporter = meterCard({...bot, limitsFetchedAt:meterNow});
  for (const link of ['Cursor', 'Grok Build']) {
    const shared = meterCard({id:'consumer', name:'Consumer', sharedStatsWith:link, todayPrompts:2});
    const source = [owner, reporter, shared];
    for (const order of permutations(source)) {
      const folded = A.fold(A.visible(order, false));
      const primary = folded.find(card => card.name === 'Grok Build');
      assert.ok(primary && primary.limits.length === 1);
      assert.deepEqual(primary.alsoReportedAs.map(report => report.name), ['Grok Bot']);
      assert.ok(!folded.some(card => card.name === 'Grok Bot'));
      const consumer = folded.find(card => card.name === 'Consumer');
      assert.equal(A.sharedStatsName(consumer, folded), 'Grok Build');
    }
  }
});

test('fold rejects ambiguous, incompatible, ended and account-owned meters', () => {
  const {cursor, live} = meterFixtures();
  const one = {...cursor, limits:[cursor.limits[0]]};
  const compare = (a, b) => A.fold([meterCard(a), meterCard(b)]).length;
  const changed = (percent, reset = meterReset) => ({...live, limits:[{label:'Weekly', percent, resetsAt:reset}]});
  assert.equal(compare({...one, limitsFetchedAt:meterNow - 5 * 60000}, {...changed(0.4), limitsFetchedAt:meterNow}), 2);
  assert.equal(compare(one, {...changed(0.4), limitsFetchedAt:meterNow - 20 * 60000}), 2);
  assert.equal(compare({...one, limitsFetchedAt:meterNow - 20 * 60000}, {...changed(0.30899241603466954), limitsFetchedAt:meterNow}), 2);
  assert.equal(compare({...one, limitsFetchedAt:meterNow - 2000}, {...changed(0.30899241603466954), limitsFetchedAt:meterNow}), 1);
  assert.equal(compare({...one, limitsFetchedAt:meterNow - 15 * 60000}, {...changed(0.30899241603466954), limitsFetchedAt:meterNow}), 1);
  assert.equal(compare({...one, limitsFetchedAt:meterNow - 15 * 60000 - 1}, {...changed(0.30899241603466954), limitsFetchedAt:meterNow}), 2);
  assert.equal(compare(one, {...changed(0.308), limitsFetchedAt:meterNow}), 1);
  assert.equal(compare(one, {...changed(0.3079), limitsFetchedAt:meterNow}), 2);
  const whole = {...one, limits:[{...one.limits[0], percent:0.3}]};
  assert.equal(compare(whole, {...changed(0.31), limitsFetchedAt:meterNow}), 2);
  assert.equal(compare(whole, {...changed(0.311), limitsFetchedAt:meterNow}), 2);
  assert.equal(compare({...one, limitsStale:true, limits:[{...one.limits[0], percent:0.05}]}, changed(0.30899241603466954)), 2);
  const parsedFresh = meterCard(one), parsedStale = meterCard({...one, limitsStale:true});
  assert.equal(A.sameLimit(parsedFresh.limits[0], parsedStale.limits[0], parsedFresh.meterAt, parsedStale.meterAt), false);
  assert.equal(A.sameLimit(parsedStale.limits[0], parsedFresh.limits[0], parsedStale.meterAt, parsedFresh.meterAt), false);
  for (const at of [meterNow - 1000, meterNow - 120000]) {
    const stale = {...one, limitsStale:true, limitsFetchedAt:at};
    const fresh = {...changed(0.30899241603466954), limitsFetchedAt:meterNow - 60000};
    for (const order of permutations([meterCard(stale), meterCard(fresh)])) {
      assert.equal(A.fold(order).length, 2);
    }
  }
  const oldLow = {...cursor, limitsFetchedAt:meterNow - 90 * 60000,
    limits:cursor.limits.map(limit => ({...limit, percent:0.2}))};
  const freshCritical = {...changed(0.96), limitsFetchedAt:meterNow};
  const separate = A.fold([meterCard(oldLow), meterCard(freshCritical)]);
  assert.equal(separate.length, 2);
  assert.equal(separate.find(card => card.name === 'Grok').limits[0].level, 'Critical');
  const minute = '2026-12-10T02:29:00Z';
  assert.equal(compare({...one, limits:[{...one.limits[0], resetsAt:minute}]}, changed(0.307, minute)), 2);
  const preciseMinute = '2026-12-10T02:29:00.000Z';
  const coarseSecond = '2026-12-10T02:28:59Z';
  assert.equal(compare({...one, limits:[{...one.limits[0], resetsAt:preciseMinute}]}, changed(0.3095, coarseSecond)), 2);
  const sameFraction = A.fold([meterCard({...one, limits:[{...one.limits[0], resetsAt:minute}]}), meterCard(changed(0.30899241603466954, minute))]);
  assert.equal(sameFraction.length, 2);
  assert.deepEqual(sameFraction.map(card => card.name), ['Grok', 'Grok Build']);
  const extra = {...changed(0.3), limitsStale:true, limitsFetchedAt:meterNow - 3 * 86400000,
    limits:[changed(0.3).limits[0], {label:'Monthly', percent:0.7, resetsAt:'2026-12-20T01:02:03Z'}]};
  assert.equal(compare(one, extra), 2);
  const past = '2026-12-09T11:59:00Z';
  assert.equal(compare({...one, limits:[{...one.limits[0], resetsAt:past}]}, changed(0.3, past)), 2);
  const accountKeys = ['claude:id:0123456789abcdef'];
  assert.equal(compare({...one, accountKeys}, {...changed(0.3), accountKeys}), 2);
  assert.equal(compare({...one, ready:false}, changed(0.3)), 2);
  assert.equal(compare({...one, limitsFetchedAt:0, updatedAt:null}, changed(0.3)), 2);
  const untouched = meterCard({...one, limits:[]});
  assert.strictEqual(A.fold([untouched])[0], untouched);
});

test('same-meter agreement respects whole-number rounding in either order', () => {
  const source = (name, value) => A.parse(JSON.stringify({id:name, name:'Grok ' + name,
    limitsFetchedAt:meterNow, limits:[{label:'Weekly', percent:value, resetsAt:meterReset}]}), name, meterNow);
  for (const [a, b, agrees] of [[30, 30.9, true], [30, 31, false], [30.0, 30.05, true],
    [30.9, 31.05, false], [31, 30.4, false], [31, 30.5, true], [30, 30, true],
    [30.1, 30.2, true], [30.2, 30.3, true], [30.1, 30.201, false], [30.1, 30.2000000005, false]]) {
    const alpha = source('Alpha', a), beta = source('Beta', b);
    for (const [first, second] of [[alpha, beta], [beta, alpha]]) {
      assert.equal(A.sameLimit(first.limits[0], second.limits[0], first.meterAt, second.meterAt), agrees, `${a} vs ${b}`);
      assert.equal(A.fold([first, second]).length, agrees ? 1 : 2, `${a} vs ${b}`);
    }
  }
});

test('fold prefers more limits and then local data over a newer report', () => {
  const {cursor, bot, live, other} = meterFixtures();
  const two = meterCard(cursor), one = meterCard(bot);
  const expected = JSON.stringify(A.fold([two, one]));
  for (const order of permutations([two, one])) {
    const folded = A.fold(order);
    assert.equal(JSON.stringify(folded), expected);
    assert.equal(folded.length, 1);
    assert.equal(folded[0].name, 'Grok Build');
    assert.equal(folded[0].limits.length, 2);
    assert.deepEqual(folded[0].alsoReportedAs.map(report => report.name), ['Grok Bot']);
  }
  const withLocal = meterCard(live), withoutLocal = meterCard(other);
  const localExpected = JSON.stringify(A.fold([withLocal, withoutLocal]));
  for (const order of permutations([withLocal, withoutLocal])) {
    const folded = A.fold(order);
    assert.equal(JSON.stringify(folded), localExpected);
    assert.equal(folded.length, 1);
    assert.equal(folded[0].name, 'Grok');
    assert.equal(folded[0].tier, 'SuperGrok');
    assert.equal(folded[0].tokens, 150);
    assert.deepEqual(folded[0].alsoReportedAs.map(report => report.name), ['Grok (other-grok)']);
  }
});

test('fold counts local counts, models and activity as real data', () => {
  const {other} = meterFixtures();
  const withoutLocal = meterCard(other);
  for (const stats of [
    {todayPrompts:1}, {todaySessions:1}, {todayTotalTokens:1},
    {todayTokensByModel:{model:0}}, {recentDays:[{date:meterUpdated.slice(0, 10), messageCount:1}]}
  ]) {
    const withLocal = meterCard({...other, ...stats, id:'grok', limitsFetchedAt:meterNow - 4 * 60000});
    const expected = JSON.stringify(A.fold([withLocal, withoutLocal]));
    for (const order of permutations([withLocal, withoutLocal])) {
      const folded = A.fold(order);
      assert.equal(JSON.stringify(folded), expected);
      assert.equal(folded.length, 1);
      assert.equal(folded[0].id, 'grok');
      assert.equal(folded[0].alsoReportedAs[0].name, 'Grok (other-grok)');
    }
  }
});

test('fold uses freshness, reading time, display name and id as ordered tie-breakers', () => {
  const {cursor, bot} = meterFixtures();
  const stale = meterCard({...cursor, limitsStale:true});
  const fresh = meterCard(bot);
  for (const order of permutations([stale, fresh])) {
    assert.deepEqual(A.fold(order).map(card => card.name), ['Grok Bot', 'Grok Build']);
  }
  const earlier = meterCard({...bot, id:'earlier', name:'Grok Alpha', limitsFetchedAt:meterNow - 120000});
  const later = meterCard({...bot, id:'later', name:'Grok Zeta', limitsFetchedAt:meterNow - 60000});
  for (const order of permutations([earlier, later])) assert.equal(A.fold(order)[0].name, 'Grok Zeta');
  const namedFirst = meterCard({...bot, id:'z', name:'Grok Alpha'});
  const namedLast = meterCard({...bot, id:'a', name:'Grok Zeta'});
  for (const order of permutations([namedFirst, namedLast])) assert.equal(A.fold(order)[0].name, 'Grok Alpha');
  const idFirst = meterCard({...bot, id:'a', name:'Same'});
  const idLast = meterCard({...bot, id:'z', name:'Same'});
  for (const order of permutations([idFirst, idLast])) {
    const folded = A.fold(order);
    assert.equal(folded.length, 1);
    assert.equal(folded[0].id, 'a');
    assert.equal(folded[0].alsoReportedAs[0].name, 'Same (z)');
  }
});

test('fold uses stars and never chains through an absorbed report', () => {
  const {cursor, bot, live} = meterFixtures();
  const one = meterCard({...cursor, limitsFetchedAt:meterNow-58000,
    limits:cursor.limits.map(limit => ({...limit, percent:0.3}))});
  const middle = meterCard({...bot, limitsFetchedAt:meterNow-60000,
    limits:[{...bot.limits[0], percent:0.309}]});
  const end = meterCard({...live, limitsFetchedAt:meterNow-180000,
    limits:[{...live.limits[0], percent:0.318}]});
  const expected = JSON.stringify(A.fold([one, middle, end]));
  for (const order of permutations([one, middle, end])) {
    const result = A.fold(order);
    assert.equal(JSON.stringify(result), expected);
    assert.equal(result.length, 2);
    assert.equal(result[0].name, 'Grok Build');
    assert.equal(result[0].alsoReportedAs[0].name, 'Grok Bot');
    assert.equal(result[1].name, 'Grok');
    assert.equal(result[1].limits.length, 1);
  }
});

test('every report in a fold group agrees pairwise in sorted order', () => {
  const {cursor, bot} = meterFixtures();
  for (const local of [false, true]) {
    const primary = meterCard({...cursor, limitsFetchedAt:meterNow,
      limits:cursor.limits.map(limit => ({...limit, percent:0.3}))});
    const first = meterCard({...bot, id:'alpha', name:'Grok Alpha', limitsFetchedAt:meterNow,
      todayPrompts:local ? 1 : 0, limits:[{...bot.limits[0], percent:0.301}]});
    const second = meterCard({...bot, id:'beta', name:'Grok Beta', limitsFetchedAt:meterNow,
      limits:[{...bot.limits[0], percent:0.309}]});
    assert.equal(A.sameLimit(primary.limits[0], first.limits[0], primary.meterAt, first.meterAt), true);
    assert.equal(A.sameLimit(primary.limits[0], second.limits[0], primary.meterAt, second.meterAt), true);
    assert.equal(A.sameLimit(first.limits[0], second.limits[0], first.meterAt, second.meterAt), false);
    const expected = JSON.stringify(A.fold([primary, first, second]));
    for (const order of permutations([primary, first, second])) {
      const result = A.fold(order);
      assert.equal(JSON.stringify(result), expected);
      assert.equal(result[0].name, 'Grok Build');
      assert.equal(result[0].limits.length, 2);
      if (local) {
        assert.deepEqual(result.map(card => card.name), ['Grok Build', 'Grok Alpha', 'Grok Beta']);
        assert.equal(result[1].meterFoldedInto, 'Grok Build');
        assert.equal(result[1].limits.length, 0);
      } else {
        assert.deepEqual(result.map(card => card.name), ['Grok Build', 'Grok Beta']);
        assert.deepEqual(result[0].alsoReportedAs.map(report => report.name), ['Grok Alpha']);
      }
      assert.equal(result.at(-1).limits[0].percent, 30.9);
    }
  }
});

test('pairwise agreement also checks reading time and reset for every absorbed report', () => {
  const {cursor, bot} = meterFixtures();
  const preciseReset = '2026-12-10T02:29:33.500Z';
  for (const variants of [
    [{at:meterNow - 10 * 60000}, {at:meterNow}, {at:meterNow - 19 * 60000}],
    [{reset:'2026-12-10T02:29:33Z'}, {reset:'2026-12-10T02:29:33.501Z'}, {reset:'2026-12-10T02:29:33.499Z'}],
  ]) {
    const card = (source, name, variant) => meterCard({...source, name,
      limitsFetchedAt:variant.at ?? meterNow,
      limits:source.limits.map(limit => ({...limit, percent:0.3,
        resetsAt:variant.reset ?? preciseReset}))});
    const primary = card(cursor, 'Grok Build', variants[0]);
    const first = card(bot, 'Grok Alpha', variants[1]);
    const second = card({...bot, id:'beta'}, 'Grok Beta', variants[2]);
    assert.equal(A.sameLimit(primary.limits[0], first.limits[0], primary.meterAt, first.meterAt), true);
    assert.equal(A.sameLimit(primary.limits[0], second.limits[0], primary.meterAt, second.meterAt), true);
    assert.equal(A.sameLimit(first.limits[0], second.limits[0], first.meterAt, second.meterAt), false);
    const expected = JSON.stringify(A.fold([primary, first, second]));
    for (const order of permutations([primary, first, second])) {
      const result = A.fold(order);
      assert.equal(JSON.stringify(result), expected);
      assert.deepEqual(result.map(item => item.name), ['Grok Build', 'Grok Beta']);
      assert.deepEqual(result[0].alsoReportedAs.map(report => report.name), ['Grok Alpha']);
      assert.equal(result[1].limits.length, 1);
    }
  }
});

test('a later report must agree with every previously absorbed report', () => {
  const {cursor, bot} = meterFixtures();
  const primary = meterCard({...cursor, limitsFetchedAt:meterNow,
    limits:cursor.limits.map(limit => ({...limit, percent:0.3}))});
  const report = (id, name, percent) => meterCard({...bot, id, name, limitsFetchedAt:meterNow,
    limits:[{...bot.limits[0], percent}]});
  const first = report('alpha', 'Grok Alpha', 0.305);
  const second = report('beta', 'Grok Beta', 0.304);
  const last = report('gamma', 'Grok Gamma', 0.306);
  assert.equal(A.sameLimit(first.limits[0], last.limits[0], first.meterAt, last.meterAt), true);
  assert.equal(A.sameLimit(second.limits[0], last.limits[0], second.meterAt, last.meterAt), false);
  const expected = JSON.stringify(A.fold([primary, first, second, last]));
  for (const order of permutations([primary, first, second, last])) {
    const result = A.fold(order);
    assert.equal(JSON.stringify(result), expected);
    assert.deepEqual(result.map(card => card.name), ['Grok Build', 'Grok Gamma']);
    assert.deepEqual(result[0].alsoReportedAs.map(report => report.name), ['Grok Alpha', 'Grok Beta']);
    assert.equal(result[1].limits[0].percent, 30.6);
  }
});

test('a just-ended reading cannot fold with an open reset within one second', () => {
  const {live, other} = meterFixtures();
  const earlier = meterCard({...other, limitsFetchedAt:meterNow-120000,
    limits:[{label:'Weekly', percent:0.3, resetsAt:new Date(meterNow-400).toISOString()}]});
  const newer = meterCard({...live, limitsFetchedAt:meterNow-60000,
    limits:[{label:'Weekly', percent:0.3, resetsAt:new Date(meterNow+500).toISOString()}]});
  assert.equal(earlier.limits[0].percent, null);
  assert.equal(earlier.limits[0].reset, 'window ended');
  const folded = A.fold([earlier, newer]);
  assert.equal(folded.length, 2);
  assert.equal(folded[0].limits[0].percent, 30);
  assert.equal(folded[1].limits[0].percent, null);
});

test('fold disambiguates visible names without mutating input cards', () => {
  const {live, other} = meterFixtures();
  const cards = [meterCard(live), meterCard({...other, limits:[]})];
  const folded = A.fold(cards);
  assert.deepEqual(folded.map(card => card.name), ['Grok', 'Grok (other-grok)']);
  assert.strictEqual(folded[0], cards[0]);
  assert.strictEqual(folded[1].origin, cards[1]);
  assert.equal(cards[1].name, 'Grok');
});
