// Aggregate account tokens by the viewer's local calendar day.
function localDay(date) {
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function build(entries, cards, now) {
  entries = Array.isArray(entries) ? entries : []; cards = Array.isArray(cards) ? cards : [];
  var clock = now === undefined ? new Date() : new Date(now), dates = [], day = new Date(clock);
  for (var i = 13; i >= 0; i--) { day = new Date(clock); day.setDate(day.getDate() - i); dates.push(localDay(day)); }
  var scope = {label:'', short:'', reported:[], stale:[], missing:[], partial:false}, remoteReported = false;
  var keys = Object.create(null), providers = ['claude', 'codex'];
  entries.forEach(function(entry) {
    if (!object(entry)) return;
    var name = typeof entry.host === 'string' && entry.host ? entry.host : 'this machine', usage = entry.usage;
    if (!object(usage) || !object(usage.accounts)) { scope.missing.push(name); return; }
    scope.reported.push(name); if (!entry.local) remoteReported = true;
    var scanned = Date.parse(usage.scanned_at);
    if (entry.status === 'offline' || !isFinite(scanned) || clock.getTime() - scanned > 45 * 60000) scope.stale.push(name);
    if (usage.partial || (object(usage.accounts_meta) && usage.accounts_meta.truncated)) scope.partial = true;
    Object.keys(usage.accounts).forEach(function(hour) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour) || !object(usage.accounts[hour])) return;
      var dt = new Date(hour + ':00:00Z'); if (!isFinite(dt.getTime()) || dt.toISOString().slice(0, 13) !== hour) return;
      var date = localDay(dt); if (dates.indexOf(date) < 0) return;
      Object.keys(usage.accounts[hour]).forEach(function(key) {
        if (!/^(claude|codex):(?:(?:id|email|dir):[0-9a-f]{16}|unknown)$/.test(key)) return;
        var fields = usage.accounts[hour][key]; if (!object(fields)) return;
        var provider = key.split(':')[0], names = provider === 'claude' ? ['input','output','cache_read','cache_write_5m','cache_write_1h'] : ['input','output','cached_input'];
        var byDay = keys[key] || (keys[key] = Object.create(null));
        var bucket = byDay[date] || (byDay[date] = {tokens:0, fields:{}});
        names.forEach(function(field) {
          var value = fields[field]; if (typeof value !== 'number' || !isFinite(value) || value < 0) return;
          bucket.fields[field] = (bucket.fields[field] || 0) + value;
          if (field !== 'cached_input') bucket.tokens += value;
        });
      });
    });
  });
  if (entries.length <= 1 || !remoteReported) { scope.short = 'THIS MACHINE ONLY'; scope.label = 'This machine only' + (scope.reported.length ? ': ' + scope.reported.join(', ') : '') + (scope.missing.length ? ' · missing ' + scope.missing.join(', ') : ''); }
  else if (!scope.missing.length) { scope.short = 'ALL MACHINES'; scope.label = 'All machines: ' + scope.reported.join(', '); }
  else { scope.short = scope.reported.length + ' OF ' + entries.length + ' MACHINES'; scope.label = scope.reported.length + ' of ' + entries.length + ' machines: ' + scope.reported.join(', ') + ' · missing ' + scope.missing.join(', '); }
  if (scope.stale.length) scope.label += ' · stale ' + scope.stale.join(', ');
  var first = dates.length;
  Object.keys(keys).forEach(function(key) { dates.forEach(function(date, index) { if (keys[key][date] && keys[key][date].tokens > 0) first = Math.min(first, index); }); });
  dates = dates.slice(first);
  function series() { return {days:dates.map(function(date) { return {date:date, tokens:0, fields:{}}; }), total:0}; }
  function add(target, data) { target.days.forEach(function(d) { var source = data[d.date]; if (!source) return; d.tokens += source.tokens; target.total += source.tokens; Object.keys(source.fields).forEach(function(f) { d.fields[f] = (d.fields[f] || 0) + source.fields[f]; }); }); }
  var result = {dates:dates, cards:{}, unknown:{claude:series(), codex:series()}, other:{claude:series(), codex:series()}, peak:{claude:0,codex:0}, footer:{claude:{parts:[],unknown:0,other:0,total:0}, codex:{parts:[],unknown:0,other:0,total:0}}, scope:scope};
  var partTotals = {claude:{},codex:{}};
  Object.keys(keys).forEach(function(key) {
    var provider = key.split(':')[0], matched = [];
    cards.forEach(function(card, index) { if (object(card) && card.provider === provider && Array.isArray(card.accountKeys) && card.accountKeys.indexOf(key) >= 0) matched.push(index); });
    if (key === provider + ':unknown') add(result.unknown[provider], keys[key]);
    else if (!matched.length) add(result.other[provider], keys[key]);
    else {
      matched.forEach(function(index) { if (!result.cards[index]) result.cards[index] = series(); add(result.cards[index], keys[key]); });
      var index = matched[0], own = series(); add(own, keys[key]); partTotals[provider][index] = (partTotals[provider][index] || 0) + own.total;
    }
  });
  providers.forEach(function(provider) {
    var footer = result.footer[provider];
    Object.keys(partTotals[provider]).forEach(function(index) { if (partTotals[provider][index] > 0) footer.parts.push({name:cards[index].name || 'Agent', total:partTotals[provider][index]}); });
    footer.unknown = result.unknown[provider].total; footer.other = result.other[provider].total;
    footer.total = footer.parts.reduce(function(sum, part) { return sum + part.total; }, footer.unknown + footer.other);
    var all = [result.unknown[provider], result.other[provider]];
    Object.keys(result.cards).forEach(function(index) { if (cards[index].provider === provider) all.push(result.cards[index]); });
    all.forEach(function(s) { s.days.forEach(function(d) { result.peak[provider] = Math.max(result.peak[provider], d.tokens); }); });
  });
  return result;
}
if (typeof module !== 'undefined' && module.exports) module.exports = {build:build, localDay:localDay};
