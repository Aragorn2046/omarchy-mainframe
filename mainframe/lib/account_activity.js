// Aggregate account tokens by UTC calendar day.
function localDay(date) {
  return date.toISOString().slice(0, 10);
}
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function entriesFor(localName, localUsage, hosts, remote, sessions) {
  localName = typeof localName === 'string' && localName ? localName : 'this machine';
  hosts = Array.isArray(hosts) ? hosts : []; remote = remote || {}; sessions = sessions || {};
  var entries = [{host:localName, usage:localUsage, local:true}];
  hosts.forEach(function(host) {
    if (!object(host) || (typeof host.name === 'string' && host.name.toLowerCase() === localName.toLowerCase())) return;
    var session = sessions[host.ssh], report = remote[host.ssh];
    entries.push({host:host.name, usage:report ? report.usage : null, status:session && (session.phase === 'unreachable' || session.phase === 'error') ? 'offline' : '', local:false});
  });
  return entries;
}
function build(entries, cards, now) {
  entries = Array.isArray(entries) ? entries : []; cards = Array.isArray(cards) ? cards : [];
  var clock = now === undefined ? new Date() : new Date(now), dates = [], day = new Date(clock);
  for (var i = 13; i >= 0; i--) { day = new Date(clock); day.setUTCDate(day.getUTCDate() - i); dates.push(localDay(day)); }
  var scope = {label:'', short:'', reported:[], stale:[], missing:[], untracked:[], untrackedText:{claude:'',codex:''}, partial:false, ignored:0, partialText:''}, partialReasons = [], logEntries = [], remoteReported = false;
  function ignored(count) { scope.partial = true; scope.ignored += count || 1; }
  var keys = Object.create(null), providers = ['claude', 'codex'];
  var parents = cards.map(function(_, i) { return i; }), owners = Object.create(null), idOwners = Object.create(null);
  var keyGroups = Object.create(null), keyOwners = Object.create(null), ambiguous = Object.create(null), groupIds = Object.create(null);
  function find(i) { while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; } return i; }
  cards.forEach(function(card, index) {
    if (!object(card) || !Array.isArray(card.accountKeys)) return;
    card.accountKeys.forEach(function(key) {
      if (typeof key !== 'string' || key.split(':')[0] !== card.provider || key.indexOf(':id:') < 0) return;
      if (idOwners[key] !== undefined) parents[find(index)] = find(idOwners[key]);
      else idOwners[key] = index;
    });
  });
  // Join shared directory keys, then e-mail keys only when all associated IDs agree.
  var secondary = Object.create(null);
  cards.forEach(function(card, index) {
    if (!object(card) || !Array.isArray(card.accountKeys)) return;
    card.accountKeys.forEach(function(key) {
      if (typeof key !== 'string' || key.split(':')[0] !== card.provider || !/:(dir|email):/.test(key)) return;
      (secondary[key] || (secondary[key] = [])).push(index);
    });
  });
  Object.keys(secondary).filter(function(key) { return key.indexOf(':dir:') >= 0; }).forEach(function(key) {
    var members = secondary[key]; members.forEach(function(i) { parents[find(i)] = find(members[0]); });
  });
  Object.keys(secondary).filter(function(key) { return key.indexOf(':email:') >= 0; }).sort().forEach(function(key) {
    var members = secondary[key], ids = Object.create(null), roots = members.map(find);
    cards.forEach(function(card, i) {
      if (roots.indexOf(find(i)) < 0 || !object(card) || !Array.isArray(card.accountKeys)) return;
      card.accountKeys.forEach(function(id) { if (typeof id === 'string' && id.split(':')[0] === card.provider && id.indexOf(':id:') >= 0) ids[id] = true; });
    });
    if (Object.keys(ids).length <= 1) members.forEach(function(i) { parents[find(i)] = find(members[0]); });
  });
  function rank(index) { var k = cards[index].accountKeys; return k.some(function(x) { return typeof x === 'string' && x.indexOf(':id:') >= 0; }) && k.some(function(x) { return typeof x === 'string' && x.indexOf(':email:') >= 0; }) ? 0 : 1; }
  cards.forEach(function(card, index) {
    if (!object(card) || !Array.isArray(card.accountKeys) || !card.accountKeys.length) return;
    var group = find(index), current = owners[group], name = String(card.name || '').toLowerCase();
    if (current === undefined || rank(index) < rank(current) || (rank(index) === rank(current) && (name < String(cards[current].name || '').toLowerCase() || (name === String(cards[current].name || '').toLowerCase() && index < current)))) owners[group] = index;
    card.accountKeys.forEach(function(key) {
      if (typeof key !== 'string' || key.split(':')[0] !== card.provider) return;
      var groups = keyGroups[key] || (keyGroups[key] = []);
      if (groups.indexOf(group) < 0) groups.push(group);
      if (key.indexOf(':id:') >= 0) (groupIds[group] || (groupIds[group] = Object.create(null)))[key] = true;
    });
  });
  Object.keys(keyGroups).forEach(function(key) {
    var groups = keyGroups[key];
    if (groups.length === 1 && (key.indexOf(':email:') < 0 || Object.keys(groupIds[groups[0]] || {}).length <= 1)) keyOwners[key] = owners[groups[0]];
    else if (key.indexOf(':email:') >= 0) ambiguous[key] = true;
  });
  entries.forEach(function(entry) {
    if (!object(entry)) return;
    var name = typeof entry.host === 'string' && entry.host ? entry.host : 'this machine', usage = entry.usage;
    if (object(usage) && usage.partial && typeof usage.reason === 'string' && usage.reason.trim() && partialReasons.length < 3) { var reason = usage.reason.trim(); if (reason.length > 60) reason = reason.slice(0, 59) + '…'; partialReasons.push(name + ': ' + reason); }
    if (!object(usage) || !object(usage.accounts)) { if (object(usage) && usage.partial) scope.partial = true; scope.missing.push(name); return; }
    scope.reported.push(name); var meta = object(usage.accounts_meta) ? usage.accounts_meta : {}; if (meta.log !== 'ok') scope.untracked.push(name); logEntries.push({host:name, log:meta.log, since:meta.log_since}); if (!entry.local) remoteReported = true;
    var scanned = Date.parse(usage.scanned_at);
    if (entry.status === 'offline' || !isFinite(scanned) || clock.getTime() - scanned > 45 * 60000) scope.stale.push(name);
    if (usage.partial || (object(usage.accounts_meta) && usage.accounts_meta.truncated)) scope.partial = true;
    var hours = Object.keys(usage.accounts).filter(function(hour) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour)) { ignored(); return false; }
      var dt = new Date(hour + ':00:00Z');
      if (!isFinite(dt.getTime()) || dt.toISOString().slice(0, 13) !== hour) { ignored(); return false; }
      if (dates.indexOf(hour.slice(0, 10)) < 0) return false;
      if (!object(usage.accounts[hour])) { ignored(); return false; }
      return true;
    }).sort().reverse();
    if (hours.length > 400) ignored(hours.length - 400);
    hours.slice(0, 400).forEach(function(hour) {
      var date = hour.slice(0, 10), valid = [];
      Object.keys(usage.accounts[hour]).forEach(function(key) {
        if (!/^(claude|codex):(?:(?:id|email|dir):[0-9a-f]{16}|unknown)$/.test(key)) { ignored(); return; }
        var fields = usage.accounts[hour][key]; if (!object(fields)) { ignored(); return; }
        var provider = key.split(':')[0], names = provider === 'claude' ? ['input','output','cache_read','cache_write_5m','cache_write_1h'] : ['input','output','cached_input'];
        var clean = {};
        Object.keys(fields).forEach(function(field) {
          var value = fields[field];
          if (names.indexOf(field) < 0 || typeof value !== 'number' || !isFinite(value) || value < 0 || value > 1e13) { ignored(); return; }
          clean[field] = value;
        });
        valid.push({key:key, provider:provider, fields:clean});
      });
      var unowned = {claude:0, codex:0};
      valid.forEach(function(item) {
        var key = item.key;
        if (!keyGroups[key] && key !== item.provider + ':unknown' && ++unowned[item.provider] > 64) { ignored(); key = item.provider + ':rest'; }
        var byDay = keys[key] || (keys[key] = Object.create(null));
        var bucket = byDay[date] || (byDay[date] = {tokens:0, fields:{}});
        Object.keys(item.fields).forEach(function(field) {
          var value = item.fields[field];
          bucket.fields[field] = (bucket.fields[field] || 0) + value;
          if (field !== 'cached_input') bucket.tokens += value;
        });
      });
    });
  });
  if (scope.partial) scope.partialText = 'Some machines report incomplete data; totals may be low.' + partialReasons.map(function(reason) { return ' (' + reason + ')'; }).join('');
  if (!scope.reported.length) { scope.short = 'NO ACCOUNT DATA'; scope.label = 'No machine has reported per-account usage yet' + (scope.missing.length ? ' · missing ' + scope.missing.join(', ') : ''); }
  else if (entries.length <= 1 || !remoteReported) { scope.short = 'THIS MACHINE ONLY'; scope.label = 'This machine only' + (scope.reported.length ? ': ' + scope.reported.join(', ') : '') + (scope.missing.length ? ' · missing ' + scope.missing.join(', ') : ''); }
  else if (!scope.missing.length) { scope.short = 'ALL MACHINES'; scope.label = 'All machines: ' + scope.reported.join(', '); }
  else { scope.short = scope.reported.length + ' OF ' + entries.length + ' MACHINES'; scope.label = scope.reported.length + ' of ' + entries.length + ' machines: ' + scope.reported.join(', ') + ' · missing ' + scope.missing.join(', '); }
  if (scope.stale.length) scope.label += ' · stale ' + scope.stale.join(', ');
  var first = dates.length;
  Object.keys(keys).forEach(function(key) { dates.forEach(function(date, index) { if (keys[key][date] && keys[key][date].tokens > 0) first = Math.min(first, index); }); });
  dates = dates.slice(first);
  var providerDates = {};
  providers.forEach(function(provider) {
    var start = dates.length;
    Object.keys(keys).forEach(function(key) { if (key.split(':')[0] === provider) dates.forEach(function(date, index) { if (keys[key][date] && keys[key][date].tokens > 0) start = Math.min(start, index); }); });
    providerDates[provider] = dates.slice(start);
    var notes = [], dated = Object.create(null);
    logEntries.forEach(function(entry) {
      if (entry.log !== 'ok') {
        var detail = entry.log === 'unsafe' ? 'account log ignored: unsafe permissions' : entry.log === 'error' ? 'account log unreadable' : 'no account log';
        notes.push(entry.host + ' (' + detail + ')');
      } else if (providerDates[provider].length && typeof entry.since === 'string') {
        var timestamp = Date.parse(entry.since);
        if (isFinite(timestamp)) { var date = localDay(new Date(timestamp)); if (date > providerDates[provider][0]) (dated[date] || (dated[date] = [])).push(entry.host); }
      }
    });
    var messages = notes.length ? ['Account switches not tracked on: ' + notes.join(', ') + '.'] : [];
    Object.keys(dated).sort().forEach(function(date) { messages.push('Account switches not tracked before ' + date + ' on: ' + dated[date].join(', ') + '.'); });
    scope.untrackedText[provider] = messages.join(' ');
  });
  function series(provider) { return {days:providerDates[provider].map(function(date) { return {date:date, tokens:0, fields:{}}; }), total:0}; }
  function add(target, data) { target.days.forEach(function(d) { var source = data[d.date]; if (!source) return; d.tokens += source.tokens; target.total += source.tokens; Object.keys(source.fields).forEach(function(f) { d.fields[f] = (d.fields[f] || 0) + source.fields[f]; }); }); }
  var result = {dates:dates, providerDates:providerDates, cards:{}, aliases:{}, unknown:{claude:series('claude'), codex:series('codex')}, other:{claude:[], codex:[]}, peak:{claude:0,codex:0}, footer:{claude:{parts:[],unknown:0,other:0,total:0}, codex:{parts:[],unknown:0,other:0,total:0}}, scope:scope};
  var unmatched = {claude:[], codex:[]}, overflow = {claude:null, codex:null};
  cards.forEach(function(card, index) { if (object(card) && Array.isArray(card.accountKeys) && card.accountKeys.length && owners[find(index)] !== index) result.aliases[index] = {sameAccountAs:cards[owners[find(index)]].name || 'Agent'}; });
  Object.keys(keys).forEach(function(key) {
    var provider = key.split(':')[0], index = keyOwners[key];
    if (key === provider + ':unknown') add(result.unknown[provider], keys[key]);
    else if (key === provider + ':rest') overflow[provider] = keys[key];
    else if (ambiguous[key]) { var uncertain = series(provider); add(uncertain, keys[key]); uncertain.label = 'Other account (ambiguous e-mail)'; result.other[provider].push(uncertain); }
    else if (index === undefined) { var other = series(provider); add(other, keys[key]); unmatched[provider].push({key:key, data:keys[key], series:other}); }
    else {
      if (!result.cards[index]) result.cards[index] = series(provider); add(result.cards[index], keys[key]);
    }
  });
  providers.forEach(function(provider) {
    var footer = result.footer[provider];
    unmatched[provider].sort(function(a, b) { return b.series.total - a.series.total || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0); });
    unmatched[provider].forEach(function(item, index) {
      if (index < 4) { item.series.label = 'Other account ' + (index + 1); result.other[provider].push(item.series); }
      else { if (index === 4) { var rest = series(provider); rest.label = 'Other accounts (rest)'; result.other[provider].push(rest); } add(result.other[provider][result.other[provider].length - 1], item.data); }
    });
    if (overflow[provider]) {
      var restSeries = result.other[provider].filter(function(item) { return item.label === 'Other accounts (rest)'; })[0];
      if (!restSeries) { restSeries = series(provider); restSeries.label = 'Other accounts (rest)'; result.other[provider].push(restSeries); }
      add(restSeries, overflow[provider]);
    }
    Object.keys(result.cards).forEach(function(index) { if (cards[index].provider === provider) footer.parts.push({name:cards[index].name || 'Agent', total:result.cards[index].total}); });
    footer.unknown = result.unknown[provider].total; footer.other = result.other[provider].reduce(function(sum, item) { return sum + item.total; }, 0);
    footer.total = footer.parts.reduce(function(sum, part) { return sum + part.total; }, footer.unknown + footer.other);
    var all = [result.unknown[provider]].concat(result.other[provider]);
    Object.keys(result.cards).forEach(function(index) { if (cards[index].provider === provider) all.push(result.cards[index]); });
    all.forEach(function(s) { s.days.forEach(function(d) { result.peak[provider] = Math.max(result.peak[provider], d.tokens); }); });
  });
  return result;
}
if (typeof module !== 'undefined' && module.exports) module.exports = {build:build, entriesFor:entriesFor, localDay:localDay};
