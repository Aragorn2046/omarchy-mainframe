// Aggregate account tokens by UTC calendar day.
function localDay(date) {
  return date.toISOString().slice(0, 10);
}
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function build(entries, cards, now) {
  entries = Array.isArray(entries) ? entries : []; cards = Array.isArray(cards) ? cards : [];
  var clock = now === undefined ? new Date() : new Date(now), dates = [], day = new Date(clock);
  for (var i = 13; i >= 0; i--) { day = new Date(clock); day.setUTCDate(day.getUTCDate() - i); dates.push(localDay(day)); }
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
    Object.keys(usage.accounts).sort().reverse().slice(0, 400).forEach(function(hour) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour) || !object(usage.accounts[hour])) return;
      var dt = new Date(hour + ':00:00Z'); if (!isFinite(dt.getTime()) || dt.toISOString().slice(0, 13) !== hour) return;
      var date = hour.slice(0, 10); if (dates.indexOf(date) < 0) return;
      Object.keys(usage.accounts[hour]).slice(0, 64).forEach(function(key) {
        if (!/^(claude|codex):(?:(?:id|email|dir):[0-9a-f]{16}|unknown)$/.test(key)) return;
        var fields = usage.accounts[hour][key]; if (!object(fields)) return;
        var provider = key.split(':')[0], names = provider === 'claude' ? ['input','output','cache_read','cache_write_5m','cache_write_1h'] : ['input','output','cached_input'];
        var byDay = keys[key] || (keys[key] = Object.create(null));
        var bucket = byDay[date] || (byDay[date] = {tokens:0, fields:{}});
        names.forEach(function(field) {
          var value = fields[field]; if (typeof value !== 'number' || !isFinite(value) || value < 0 || value > 1e13) return;
          bucket.fields[field] = (bucket.fields[field] || 0) + value;
          if (field !== 'cached_input') bucket.tokens += value;
        });
      });
    });
  });
  if (!scope.reported.length) { scope.short = 'NO ACCOUNT DATA'; scope.label = 'No machine has reported per-account usage yet' + (scope.missing.length ? ' · missing ' + scope.missing.join(', ') : ''); }
  else if (entries.length <= 1 || !remoteReported) { scope.short = 'THIS MACHINE ONLY'; scope.label = 'This machine only' + (scope.reported.length ? ': ' + scope.reported.join(', ') : '') + (scope.missing.length ? ' · missing ' + scope.missing.join(', ') : ''); }
  else if (!scope.missing.length) { scope.short = 'ALL MACHINES'; scope.label = 'All machines: ' + scope.reported.join(', '); }
  else { scope.short = scope.reported.length + ' OF ' + entries.length + ' MACHINES'; scope.label = scope.reported.length + ' of ' + entries.length + ' machines: ' + scope.reported.join(', ') + ' · missing ' + scope.missing.join(', '); }
  if (scope.stale.length) scope.label += ' · stale ' + scope.stale.join(', ');
  var first = dates.length;
  Object.keys(keys).forEach(function(key) { dates.forEach(function(date, index) { if (keys[key][date] && keys[key][date].tokens > 0) first = Math.min(first, index); }); });
  dates = dates.slice(first);
  function series() { return {days:dates.map(function(date) { return {date:date, tokens:0, fields:{}}; }), total:0}; }
  function add(target, data) { target.days.forEach(function(d) { var source = data[d.date]; if (!source) return; d.tokens += source.tokens; target.total += source.tokens; Object.keys(source.fields).forEach(function(f) { d.fields[f] = (d.fields[f] || 0) + source.fields[f]; }); }); }
  var result = {dates:dates, cards:{}, aliases:{}, unknown:{claude:series(), codex:series()}, other:{claude:[], codex:[]}, peak:{claude:0,codex:0}, footer:{claude:{parts:[],unknown:0,other:0,total:0}, codex:{parts:[],unknown:0,other:0,total:0}}, scope:scope};
  var unmatched = {claude:[], codex:[]};
  Object.keys(keys).forEach(function(key) {
    var provider = key.split(':')[0], matched = [];
    cards.forEach(function(card, index) { if (object(card) && card.provider === provider && Array.isArray(card.accountKeys) && card.accountKeys.indexOf(key) >= 0) matched.push(index); });
    if (key === provider + ':unknown') add(result.unknown[provider], keys[key]);
    else if (!matched.length) { var other = series(); add(other, keys[key]); unmatched[provider].push({key:key, data:keys[key], series:other}); }
    else {
      matched.sort(function(a, b) {
        var ai = key.indexOf(':id:') >= 0 && cards[a].accountKeys.indexOf(key) >= 0 ? 0 : 1;
        var bi = key.indexOf(':id:') >= 0 && cards[b].accountKeys.indexOf(key) >= 0 ? 0 : 1;
        var an = String(cards[a].name || '').toLowerCase(), bn = String(cards[b].name || '').toLowerCase();
        return ai - bi || (an < bn ? -1 : an > bn ? 1 : a - b);
      });
      var index = matched[0]; if (!result.cards[index]) result.cards[index] = series(); add(result.cards[index], keys[key]);
      matched.slice(1).forEach(function(alias) { result.aliases[alias] = {sameAccountAs:cards[index].name || 'Agent'}; });
    }
  });
  providers.forEach(function(provider) {
    var footer = result.footer[provider];
    unmatched[provider].sort(function(a, b) { return b.series.total - a.series.total || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0); });
    unmatched[provider].forEach(function(item, index) {
      if (index < 4) { item.series.label = 'Other account ' + (index + 1); result.other[provider].push(item.series); }
      else { if (index === 4) { var rest = series(); rest.label = 'Other accounts (rest)'; result.other[provider].push(rest); } add(result.other[provider][4], item.data); }
    });
    Object.keys(result.cards).forEach(function(index) { if (cards[index].provider === provider) footer.parts.push({name:cards[index].name || 'Agent', total:result.cards[index].total}); });
    footer.unknown = result.unknown[provider].total; footer.other = result.other[provider].reduce(function(sum, item) { return sum + item.total; }, 0);
    footer.total = footer.parts.reduce(function(sum, part) { return sum + part.total; }, footer.unknown + footer.other);
    var all = [result.unknown[provider]].concat(result.other[provider]);
    Object.keys(result.cards).forEach(function(index) { if (cards[index].provider === provider) all.push(result.cards[index]); });
    all.forEach(function(s) { s.days.forEach(function(d) { result.peak[provider] = Math.max(result.peak[provider], d.tokens); }); });
  });
  return result;
}
if (typeof module !== 'undefined' && module.exports) module.exports = {build:build, localDay:localDay};
