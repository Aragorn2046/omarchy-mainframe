// Pure fleet value calculation. Dates use the viewer's local calendar.
function localDay(date) {
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}
function normalizedModel(model) {
  return model.replace(/\[[^\]]+\]$/, '').replace(/-\d{8}$/, '');
}
function priceFor(table, provider, model) {
  var models = table && table[provider] && table[provider].models || {};
  if (Object.prototype.hasOwnProperty.call(models, model)) return models[model];
  var normalized = normalizedModel(model);
  return Object.prototype.hasOwnProperty.call(models, normalized) ? models[normalized] : null;
}
function zero() { return {today: 0, seven: 0, thirty: 0}; }
function money(value, decimals) {
  var digits = decimals !== undefined ? decimals : value < 10 ? 2 : value < 100 ? 1 : 0;
  var parts = Number(value || 0).toFixed(digits).split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return '$' + parts.join('.');
}
function missingText(models) {
  if (!models || !models.length) return '';
  return 'price missing for ' + models.slice(0, 2).join(', ') + (models.length > 2 ? ' and ' + (models.length - 2) + ' more' : '');
}
function hasDays(usage) {
  return !!(usage && typeof usage === 'object' && usage.days && typeof usage.days === 'object' && !Array.isArray(usage.days) && Object.keys(usage.days).length);
}
function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  var aKeys = Object.keys(a), bKeys = Object.keys(b);
  return aKeys.length === bKeys.length && aKeys.every(function(key) {
    return Object.prototype.hasOwnProperty.call(b, key) && sameValue(a[key], b[key]);
  });
}
function sameContent(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return false;
  var aKeys = Object.keys(a).filter(function(key) { return key !== 'scanned_at'; });
  var bKeys = Object.keys(b).filter(function(key) { return key !== 'scanned_at'; });
  return aKeys.length === bKeys.length && aKeys.every(function(key) {
    return Object.prototype.hasOwnProperty.call(b, key) && sameValue(a[key], b[key]);
  });
}
function preferredUsage(live, cached) {
  return hasDays(cached) && !hasDays(live) ? cached : (live || cached || null);
}
function entriesFor(localUsage, hosts, sessions, remote, cache, now) {
  var entries = [{host:'this machine', usage:localUsage}];
  var clock = now === undefined ? Date.now() : now;
  (Array.isArray(hosts) ? hosts : []).forEach(function(host) {
    if (!host || typeof host !== 'object') return;
    var session = sessions && sessions[host.ssh], report = remote && remote[host.ssh];
    var history = host.os === 'windows' || (host.pending === true && !(session && session.activated));
    var connected = session && (session.phase === 'connected' || session.phase === 'lingering');
    var live = connected && report && report.generation === session.generation && report.usage;
    var entry = cache && cache[host.ssh];
    var cached = entry && typeof entry.at === 'number' && isFinite(entry.at) && entry.at > 0 && Math.max(0, clock - entry.at) <= (history ? 31 : 8) * 86400000 && entry.usage;
    if (history) {
      if (cached) entries.push({host:host.name, usage:cached, cached:true, historyOnly:true, status:'history'});
      return;
    }
    var reach = session && (session.reach || session.phase);
    var offline = reach === 'unreachable' || reach === 'error';
    var selected = preferredUsage(live, cached);
    // Set while the last reading is late, also when the connection is still open.
    var note = session && session.reachText || '';
    entries.push({host:host.name, usage:selected, cached:!!selected && (!!note || selected === cached),
      status:offline ? 'offline' : '', note:note});
  });
  return entries;
}
function calculate(hosts, prices, now) {
  var date = now === undefined ? new Date() : new Date(now);
  var today = localDay(date), sevenDate = new Date(date), thirtyDate = new Date(date);
  sevenDate.setDate(sevenDate.getDate() - 6); thirtyDate.setDate(thirtyDate.getDate() - 29);
  var seven = localDay(sevenDate), thirty = localDay(thirtyDate);
  var result = {totals:zero(), providers:{claude:zero(), codex:zero()}, hosts:[], partial:false, stale:false, unpriced:[], unpricedTokens:{}, excluded:0,
    atLeast:{today:false, seven:false, thirty:false}, missing:{today:[], seven:[], thirty:[]}};
  var unknown = {}, periodTokens = zero(), missingTokens = {today:Object.create(null), seven:Object.create(null), thirty:Object.create(null)};
  (hosts || []).forEach(function(entry) {
    if (entry.pending === true) return;
    var row = {host: entry.host || 'this machine', status: entry.status || '', totals:zero()};
    if (entry.cached) row.cached = true;
    result.hosts.push(row);
    if (entry.usage && entry.usage.error && (!entry.usage.days || !Object.keys(entry.usage.days).length)) {
      row.status = row.status === 'offline' ? 'offline' : 'usage scan failed'; if (!entry.historyOnly) { result.excluded++; result.partial = true; result.stale = true; } return;
    }
    if (!entry.usage || !entry.usage.days) {
      row.status = row.status === 'offline' ? 'offline' : 'waiting'; if (!entry.historyOnly) { result.excluded++; result.partial = true; } return;
    }
    var offline = row.status === 'offline';
    row.status = entry.historyOnly ? 'history' : (offline ? (entry.note || 'offline') : (entry.cached ? (entry.note || 'cached') : 'ready'));
    if (entry.cached && !entry.historyOnly) { result.partial = true; result.stale = true; }
    // The total counts a late machine, so its row shows the amount next to the age.
    if (entry.cached && entry.note) row.note = entry.note;
    var scanned = Date.parse(entry.usage.scanned_at);
    if (!entry.historyOnly && (offline || entry.usage.stale === true || !isFinite(scanned) || date.getTime() - scanned > 45 * 60000)) result.stale = true;
    if (!entry.historyOnly && entry.usage.partial) result.partial = true;
    Object.keys(entry.usage.days).forEach(function(hour) {
      var bucket = /^\d{4}-\d{2}-\d{2}T\d{2}:(00|15|30|45)$/.test(hour) ? new Date(hour + ':00Z') : null;
      var day = bucket && isFinite(bucket.getTime()) ? localDay(bucket) : hour;
      if (day < thirty || day > today) return;
      var models = entry.usage.days[hour] || {};
      Object.keys(models).forEach(function(key) {
        var slash = key.indexOf('/'), provider = key.slice(0, slash), model = key.slice(slash + 1);
        var rate = priceFor(prices, provider, model), tokens = models[key] || {};
        var fields = provider === 'claude' ? ['input','output','cache_read','cache_write_5m','cache_write_1h'] : ['input','cached_input','output'];
        function n(k) { return Math.max(0, Number(tokens[k]) || 0); }
        if (!fields.some(function(k) { return n(k) > 0; })) return;
        // Codex input already contains the cached input.
        var count = n('input') + n('output');
        if (provider === 'claude') count += n('cache_read') + n('cache_write_5m') + n('cache_write_1h');
        var periods = ['thirty'];
        if (day >= seven) periods.push('seven');
        if (day === today) periods.push('today');
        periods.forEach(function(period) { periodTokens[period] += count; });
        if (!rate || fields.some(function(k) { return typeof rate[k] !== 'number' || !isFinite(rate[k]) || rate[k] < 0; })) {
          unknown[key] = true;
          var name = normalizedModel(model);
          periods.forEach(function(period) { missingTokens[period][name] = (missingTokens[period][name] || 0) + count; });
          result.unpricedTokens[key] = (result.unpricedTokens[key] || 0) + count;
          if (!entry.historyOnly) result.partial = true; return;
        }
        if (rate.at_least === true) periods.forEach(function(period) { result.atLeast[period] = true; });
        var cost = provider === 'claude' ? n('input')*rate.input + n('output')*rate.output + n('cache_read')*rate.cache_read + n('cache_write_5m')*rate.cache_write_5m + n('cache_write_1h')*rate.cache_write_1h : Math.max(0,n('input')-n('cached_input'))*rate.input + n('cached_input')*rate.cached_input + n('output')*rate.output;
        cost /= 1000000;
        [result.totals, result.providers[provider], row.totals].forEach(function(total) {
          if (!total) return;
          total.thirty += cost; if (day >= seven) total.seven += cost; if (day === today) total.today += cost;
        });
      });
    });
    if (entry.historyOnly) row.status = 'history · ' + money(row.totals.today) + '  /  ' + money(row.totals.seven) + '  /  ' + money(row.totals.thirty);
  });
  Object.keys(missingTokens).forEach(function(period) {
    var counts = missingTokens[period], names = Object.keys(counts);
    var sum = names.reduce(function(total, name) { return total + counts[name]; }, 0);
    // More than 5% of all tokens, in whole numbers so that exactly 5% stays out.
    if (sum * 20 > periodTokens[period]) result.missing[period] = names.sort(function(a, b) { return counts[b] - counts[a] || a.localeCompare(b); });
  });
  result.unpriced = Object.keys(unknown).sort(function(a, b) { return result.unpricedTokens[b] - result.unpricedTokens[a] || a.localeCompare(b); });
  if (result.unpriced.length > 12) {
    var rest = result.unpriced.slice(12);
    var other = rest.reduce(function(sum, key) { return sum + result.unpricedTokens[key]; }, 0);
    rest.forEach(function(key) { delete result.unpricedTokens[key]; });
    result.unpriced = result.unpriced.slice(0, 12);
    result.unpriced.push('other');
    result.unpricedTokens.other = other;
  }
  return result;
}
// Real money, unlike the estimate above. The credits and the Jev month cover different periods, so they are never added.
function realSpend(creditRows, jev, now) {
  var used = 0, readAt = null, unread = false, parts = [];
  (creditRows || []).forEach(function(row) {
    var reading = row.reading;
    // The QML engine reads at most three decimals of a second.
    var at = reading ? Date.parse(String(reading.observed_at).replace(/(\.\d{3})\d+/, '$1').toUpperCase()) : NaN;
    if (!(at <= now) || !Number.isFinite(reading.total_cents) || !Number.isFinite(reading.remaining_cents)) { unread = true; return; }
    used += Math.max(0, reading.total_cents - reading.remaining_cents);
    readAt = readAt === null ? at : Math.min(readAt, at);
  });
  if (readAt !== null) parts.push('credits used ' + (unread ? 'at least ' : '') + money(used / 100, 2));
  if (jev && jev.present && Number.isFinite(jev.month_usd))
    parts.push('Jev this month ' + (jev.scope === 'ALL MACHINES' ? '' : 'at least ') + money(jev.month_usd, 2));
  return {text:parts.length ? 'Real API spend: ' + parts.join(' · ') : '', readAt:readAt};
}
if (typeof module !== 'undefined') module.exports = {calculate:calculate, entriesFor:entriesFor, priceFor:priceFor, money:money, missingText:missingText, realSpend:realSpend, localDay:localDay, hasDays:hasDays, sameContent:sameContent, preferredUsage:preferredUsage};
