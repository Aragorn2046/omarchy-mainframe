// Aggregate account tokens by UTC calendar day.
function localDay(date) {
  return date.toISOString().slice(0, 10);
}
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function hasDays(usage) { return object(usage) && object(usage.days) && Object.keys(usage.days).length > 0; }
function entriesFor(localName, localUsage, hosts, remote, sessions, cache, now) {
  localName = typeof localName === 'string' && localName ? localName : 'this machine';
  hosts = Array.isArray(hosts) ? hosts : []; remote = remote || {};
  var clock = now === undefined ? Date.now() : now;
  var entries = [{host:localName, usage:localUsage, local:true}];
  hosts.forEach(function(host) {
    if (!object(host) || (typeof host.name === 'string' && host.name.toLowerCase() === localName.toLowerCase())) return;
    var session = sessions && sessions[host.ssh];
    var history = host.os === 'windows' || (host.pending === true && !(session && session.activated));
    var report = remote[host.ssh];
    var current = !sessions || (session && (session.phase === 'connected' || session.phase === 'lingering') && report && report.generation === session.generation);
    var usage = current && report ? report.usage : null;
    var entry = cache && cache[host.ssh];
    var cached = entry && typeof entry.at === 'number' && isFinite(entry.at) && entry.at > 0 && Math.max(0, clock - entry.at) <= (history ? 31 : 8) * 86400000 && entry.usage;
    if (history) {
      if (cached) entries.push({host:host.name, alias:host.ssh, usage:cached, local:false, cached:true, historyOnly:true});
      return;
    }
    var selected = hasDays(cached) && !hasDays(usage) ? cached : (usage || cached || null);
    // Set while the last reading is late, also when the connection is still open.
    var note = session && session.reachText || '';
    entries.push({host:host.name, alias:host.ssh, usage:selected, local:false, cached:!!selected && (!!note || selected === cached), note:note});
  });
  return entries;
}
function build(entries, cards, now) {
  entries = Array.isArray(entries) ? entries : []; cards = Array.isArray(cards) ? cards : [];
  var clock = now === undefined ? new Date() : new Date(now), dates = [], day = new Date(clock);
  for (var i = 13; i >= 0; i--) { day = new Date(clock); day.setUTCDate(day.getUTCDate() - i); dates.push(localDay(day)); }
  var scope = {short:'', reported:[], missing:[], partial:false, partialHosts:[]}, remoteReported = false;
  var partialAliases = Object.create(null);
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
    function markPartial() {
      if (entry.historyOnly) return;
      scope.partial = true;
      var key = typeof entry.alias === 'string' && entry.alias ? 'ssh:' + entry.alias : (entry.local ? 'local:' : 'name:') + name;
      if (!partialAliases[key]) { partialAliases[key] = true; scope.partialHosts.push(name + (entry.note ? ' (' + entry.note + ')' : '')); }
    }
    if (!object(usage) || !object(usage.accounts)) { if (object(usage) && (usage.partial || (object(usage.accounts_meta) && usage.accounts_meta.truncated))) markPartial(); if (!entry.historyOnly) scope.missing.push(name); return; }
    if (!entry.historyOnly) { scope.reported.push(name); if (!entry.local) remoteReported = true; }
    if (entry.cached || usage.partial || (object(usage.accounts_meta) && usage.accounts_meta.truncated)) markPartial();
    var hours = Object.keys(usage.accounts).filter(function(hour) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour)) { markPartial(); return false; }
      var dt = new Date(hour + ':00:00Z');
      if (!isFinite(dt.getTime()) || dt.toISOString().slice(0, 13) !== hour) { markPartial(); return false; }
      if (dates.indexOf(hour.slice(0, 10)) < 0) return false;
      if (!object(usage.accounts[hour])) { markPartial(); return false; }
      return true;
    }).sort().reverse();
    if (hours.length > 400) markPartial();
    hours.slice(0, 400).forEach(function(hour) {
      var date = hour.slice(0, 10), valid = [];
      Object.keys(usage.accounts[hour]).forEach(function(key) {
        if (!/^(claude|codex):(?:(?:id|email|dir):[0-9a-f]{16}|unknown)$/.test(key)) { markPartial(); return; }
        var fields = usage.accounts[hour][key]; if (!object(fields)) { markPartial(); return; }
        var provider = key.split(':')[0], names = provider === 'claude' ? ['input','output','cache_read','cache_write_5m','cache_write_1h'] : ['input','output','cached_input'];
        var clean = {};
        Object.keys(fields).forEach(function(field) {
          var value = fields[field];
          if (names.indexOf(field) < 0 || typeof value !== 'number' || !isFinite(value) || value < 0 || value > 1e13) { markPartial(); return; }
          clean[field] = value;
        });
        valid.push({key:key, provider:provider, fields:clean});
      });
      var unowned = {claude:0, codex:0};
      valid.forEach(function(item) {
        var key = item.key;
        if (!keyGroups[key] && key !== item.provider + ':unknown' && ++unowned[item.provider] > 64) { markPartial(); key = item.provider + ':rest'; }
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
  if (!scope.reported.length) scope.short = 'NO ACCOUNT DATA';
  else if (entries.filter(function(entry) { return entry && !entry.historyOnly; }).length <= 1 || !remoteReported) scope.short = 'THIS MACHINE ONLY';
  else if (!scope.missing.length) scope.short = 'ALL MACHINES';
  else scope.short = scope.reported.length + ' OF ' + entries.filter(function(entry) { return entry && !entry.historyOnly; }).length + ' MACHINES';
  var first = dates.length;
  Object.keys(keys).forEach(function(key) { dates.forEach(function(date, index) { if (keys[key][date] && keys[key][date].tokens > 0) first = Math.min(first, index); }); });
  dates = dates.slice(first);
  var providerDates = {};
  providers.forEach(function(provider) {
    var start = dates.length;
    Object.keys(keys).forEach(function(key) { if (key.split(':')[0] === provider) dates.forEach(function(date, index) { if (keys[key][date] && keys[key][date].tokens > 0) start = Math.min(start, index); }); });
    providerDates[provider] = dates.slice(start);
  });
  function series(provider) { return {days:providerDates[provider].map(function(date) { return {date:date, tokens:0, fields:{}}; }), total:0}; }
  function add(target, data) { target.days.forEach(function(d) { var source = data[d.date]; if (!source) return; d.tokens += source.tokens; target.total += source.tokens; Object.keys(source.fields).forEach(function(f) { d.fields[f] = (d.fields[f] || 0) + source.fields[f]; }); }); }
  var result = {dates:dates, providerDates:providerDates, cards:{}, aliases:{}, unknown:{claude:series('claude'), codex:series('codex')}, other:{claude:[], codex:[]}, peak:{claude:0,codex:0}, scope:scope};
  var unmatched = {claude:[], codex:[]}, overflow = {claude:null, codex:null};
  cards.forEach(function(card, index) { if (object(card) && Array.isArray(card.accountKeys) && card.accountKeys.length && owners[find(index)] !== index) result.aliases[index] = {sameAccountAs:cards[owners[find(index)]].name || 'Agent'}; });
  Object.keys(keys).forEach(function(key) {
    var provider = key.split(':')[0], index = keyOwners[key];
    if (key === provider + ':unknown') add(result.unknown[provider], keys[key]);
    else if (key === provider + ':rest') overflow[provider] = keys[key];
    else if (ambiguous[key]) { var uncertain = series(provider); add(uncertain, keys[key]); result.other[provider].push(uncertain); }
    else if (index === undefined) { var other = series(provider); add(other, keys[key]); unmatched[provider].push({key:key, data:keys[key], series:other}); }
    else {
      if (!result.cards[index]) result.cards[index] = series(provider); add(result.cards[index], keys[key]);
    }
  });
  providers.forEach(function(provider) {
    var restSeries = null;
    unmatched[provider].sort(function(a, b) { return b.series.total - a.series.total || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0); });
    unmatched[provider].forEach(function(item, index) {
      if (index < 4) result.other[provider].push(item.series);
      else { if (!restSeries) { restSeries = series(provider); result.other[provider].push(restSeries); } add(restSeries, item.data); }
    });
    if (overflow[provider]) {
      if (!restSeries) { restSeries = series(provider); result.other[provider].push(restSeries); }
      add(restSeries, overflow[provider]);
    }
    var all = [result.unknown[provider]].concat(result.other[provider]);
    Object.keys(result.cards).forEach(function(index) { if (cards[index].provider === provider) all.push(result.cards[index]); });
    all.forEach(function(s) { s.days.forEach(function(d) { result.peak[provider] = Math.max(result.peak[provider], d.tokens); }); });
  });
  return result;
}
if (typeof module !== 'undefined' && module.exports) module.exports = {build:build, entriesFor:entriesFor, localDay:localDay};
