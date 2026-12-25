// Load the same pure forecast functions in Node and QML.
var forecastForLimit;
if (typeof module !== 'undefined' && module.exports) forecastForLimit = require('./forecast.js').forecast;
else { Qt.include('forecast.js'); forecastForLimit = forecast; }
// Normalize each untrusted usage record without depending on its schema version.
function isCount(value) { return typeof value === 'number' && isFinite(value) && value >= 0; }
function number(value) { return isCount(value) ? value : 0; }
function units(n) {
  n = number(n); var suffix = ['', 'K', 'M', 'B', 'T']; var i = 0;
  while (n >= 1000 && i < suffix.length - 1) { n /= 1000; i++; }
  return (i ? (Math.round(n * 10) / 10) : Math.round(n)) + suffix[i];
}
function modelsTotal(models) {
  var today = models.length > 0 && models[0].total !== undefined, sum = 0;
  for (var i = 0; i < models.length; i++) {
    var model = models[i], counts = today ? [model.total] : [model.input, model.output, model.cache];
    if (model.incomplete || (model.total !== undefined) !== today || !counts.every(isCount)) return null;
    counts.forEach(function(count) { sum += count; });
  }
  return models.length && isFinite(sum) ? sum : null;
}
function age(updated, now) {
  var t = Date.parse(updated); if (!isFinite(t)) return { text: 'Update time unknown', stale: true };
  var mins = Math.max(0, Math.floor((now - t) / 60000));
  return { text: mins < 1 ? 'Updated just now' : 'Updated ' + mins + ' min ago', stale: now - t > 7200000 };
}
function reset(value, now) {
  var t = Date.parse(value); if (!isFinite(t)) return '';
  var mins = Math.ceil((t - now) / 60000); if (mins <= 0) return 'resets now';
  if (mins < 60) return 'resets in ' + mins + ' min';
  var hours = Math.floor(mins / 60); if (hours < 48) return 'resets in ' + hours + ' h ' + (mins % 60) + ' min';
  return 'resets in ' + Math.floor(hours / 24) + ' d ' + (hours % 24) + ' h';
}
function safeHelp(text) {
  if (typeof text !== 'string') return '';
  if (text.length > 4096) return '[redacted]';
  // Redact before truncating, so a secret crossing the display limit stays hidden.
  text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>]+/gi, function(url) {
    return /^[a-z][a-z0-9+.-]*:\/\/[^\/?#\s]*@/i.test(url) || /[?&](?:[^=&\s]*(?:token|key|secret|password|credential|auth)[^=&\s]*)=/i.test(url) ? '[redacted]' : url;
  });
  text = text.replace(/\bauthorization\s*:\s*[^\s,:;]+\s+(?:"[^"]*"|'[^']*'|[^\s,;]+)(?:\s*,\s*[\w-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;]+))*/gi, '[redacted]');
  text = text.replace(/\b(?:bearer|basic)\s*[: ]\s*[^\s,;]+/gi, '[redacted]');
  var tokens = /\b[\w-]+/g, assignment = /["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&]+)/y, keyword = /key|token|secret|password|credential|auth/i;
  var match, result = '', start = 0;
  while ((match = tokens.exec(text))) {
    if (!keyword.test(match[0])) continue;
    assignment.lastIndex = tokens.lastIndex;
    if (assignment.exec(text)) {
      result += text.slice(start, match.index) + '[redacted]';
      start = tokens.lastIndex = assignment.lastIndex;
    }
  }
  text = result + text.slice(start);
  text = text.replace(/\b(?:hf_|pk_|sk-|xai-|ghp_|gho_|github_pat_|AIza|eyJ)[A-Za-z0-9+\/_=.-]*/g, '[redacted]');
  text = text.replace(/[A-Za-z0-9+\/_=.-]{20,}/g, '[redacted]');
  // Fail closed if a targeted replacement missed any known credential form.
  tokens.lastIndex = 0;
  assignment = /["']?\s*[:=]\s*\S+/y;
  while ((match = tokens.exec(text))) {
    if (keyword.test(match[0])) {
      assignment.lastIndex = tokens.lastIndex;
      if (assignment.test(text)) return '[redacted]';
    }
  }
  if (/\bBearer\s+\S+|\b(?:ghp|github_pat|hf|sk|pk|key|token)[_-][A-Za-z0-9_-]{8,}|\b[A-Za-z0-9_-]{24,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[?&](?:token|key|password|secret|credential|auth)=|\b(?:bearer|token|api[_ -]?key|secret|password)\s*[:=]\s*\S+|\b(?:sk|pk|key|token)[_-][A-Za-z0-9_-]{8,}|\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@|\b[^\s/:@]+:[^\s/@]+@|\b(?:hf_|pk_|sk-|xai-|ghp_|gho_|github_pat_|AIza|eyJ)[A-Za-z0-9+\/_=.-]*|[A-Za-z0-9+\/_=.-]{20,}/i.test(text)) return '[redacted]';
  return text.slice(0, 200);
}
// A model name shows as it is only when each part is a listed word, a version or a date.
// It has at most one date part (4 or 8 digits) and four number parts in total. safeHelp filters every other text.
// An unknown word hides only a name of 20 or more characters. Add a new model word to this list.
var modelWords = ('opus sonnet haiku fable sol terra luna astra neon helium flash lite pro ultra nano mini max build code codex fast ' +
  'thinking reasoning instant instruct chat image vision audio live turbo preview latest exp beta extra xhigh high medium low minimal none').split(' ');
function modelName(text) {
  if (typeof text !== 'string' || text.length > 64) return safeHelp(text);
  var parts = text.split('-'), family = parts.shift(), dates = 0, numbers = 0;
  var known = /^(?:claude|gpt|gemini|grok|codex|o\d)$/.test(family) && parts.length <= 8 && parts.every(function(part) {
    if (modelWords.indexOf(part) >= 0) return true;
    if (/^(?:\d{4}|\d{8})$/.test(part)) dates++;
    else if (!/^\d{1,2}(?:\.\d{1,2})?$/.test(part)) return false;
    return dates <= 1 && ++numbers <= 4;
  });
  return known ? text : safeHelp(text);
}
function activity(days, now) {
  var map = {}, out = [], i; if (!Array.isArray(days)) days = [];
  for (i = 0; i < days.length; i++) if (days[i] && typeof days[i].date === 'string') map[days[i].date.slice(0,10)] = number(days[i].messageCount);
  var date = new Date(now); var start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  var found = false; for (i = 13; i >= 0; i--) { var key = new Date(start - i * 86400000).toISOString().slice(0,10); if (Object.prototype.hasOwnProperty.call(map, key)) found = true; if (found) out.push({date:key, count:map[key] || 0}); }
  return out;
}
function displayName(d) {
  var id = String(d.id || '').toLowerCase(), provider = String(d.provider || '').toLowerCase();
  if ((id === 'cursor' || provider === 'cursor') && (!d.name || /^\s*cursor\s*$/i.test(String(d.name)))) return 'Grok Build';
  return safeHelp(d.name);
}
function fetchTime(value, now) {
  var t = null;
  if (typeof value === 'number' && isFinite(value) && value > 0) t = value;
  else if (typeof value === 'string') {
    var match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match || match[0] !== value) return null;
    var year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
    var hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6]);
    var leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    var days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    // Years below 100 cannot produce a positive timestamp and Date.UTC treats them as 1900-1999.
    if (year < 100 || month < 1 || month > 12 || day < 1 || day > days[month - 1] ||
        hour > 23 || minute > 59 || second > 59) return null;
    var zone = match[8], offset = 0;
    if (zone !== 'Z') {
      var zoneHours = Number(zone.slice(1, 3)), zoneMinutes = Number(zone.slice(4, 6));
      if (zoneHours > 23 || zoneMinutes > 59) return null;
      offset = (zoneHours * 60 + zoneMinutes) * (zone.charAt(0) === '+' ? 1 : -1);
    }
    var millis = Number(((match[7] || '') + '000').slice(0, 3));
    t = Date.UTC(year, month - 1, day, hour, minute - offset, second, millis);
  }
  return t !== null && isFinite(t) && t > 0 && t <= now + 300000 ? t : null;
}
function readingAge(t, now) {
  if (t === null) return 'age unknown';
  var mins = Math.max(0, Math.floor((now - t) / 60000));
  if (mins < 60) return mins + ' min';
  if (mins < 1440) return Math.floor(mins / 60) + ' h';
  return Math.floor(mins / 1440) + ' d';
}
var geminiTeamId = 'gemini-team-premium';
var geminiSources = ['local', 'cli', 'api', 'project', 'host', 'export'];
var dayMs = 86400000;
function amsterdamDay(time) {
  // QML JavaScript has no Intl time-zone formatting. The EU switches at 01:00 UTC
  // on the last Sundays of March and October.
  var year = new Date(time).getUTCFullYear();
  function transition(month) {
    var last = new Date(Date.UTC(year, month, 31, 1));
    return last.getTime() - last.getUTCDay() * dayMs;
  }
  var hours = time >= transition(2) && time < transition(9) ? 2 : 1;
  return Math.floor((time + hours * 3600000) / dayMs) * dayMs;
}
function dayKey(time) { return new Date(time).toISOString().slice(0, 10); }
function tokenCount(value) { return Number.isSafeInteger(value) && value >= 0; }
function normalizeGeminiUsage(usage, now) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage) ||
      usage.schema !== 1 || usage.timezone !== 'Europe/Amsterdam' ||
      typeof usage.partial !== 'boolean' || !Array.isArray(usage.missing) ||
      usage.missing.length > 7 || usage.missing.some(function(item) { return typeof item !== 'string'; }) ||
      !Array.isArray(usage.days) || usage.days.length > 7 ||
      typeof usage.generated_at !== 'string' || !/(Z|[+-]00:00)$/i.test(usage.generated_at)) return null;
  var timestamp = usage.generated_at.toUpperCase().replace(/(T\d{2}:\d{2})(?=Z|[+-])/, '$1:00');
  var stamp = fetchTime(timestamp, now);
  if (stamp === null) return null;
  var lastDay = amsterdamDay(stamp), first = dayKey(lastDay - 6 * dayMs), last = dayKey(lastDay);
  var days = [], previous = '';
  for (var i = 0; i < usage.days.length; i++) {
    var day = usage.days[i];
    if (!day || typeof day !== 'object' || Array.isArray(day) ||
        typeof day.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date) ||
        day.date < first || day.date > last || day.date <= previous || !tokenCount(day.tokens) ||
        ['input', 'output'].some(function(key) {
          return day[key] !== undefined && (!tokenCount(day[key]) || day[key] > day.tokens);
        })) return null;
    var date = Date.parse(day.date + 'T00:00:00Z');
    if (!isFinite(date) || dayKey(date) !== day.date) return null;
    var clean = {date:day.date, tokens:day.tokens};
    if (day.input !== undefined) clean.input = day.input;
    if (day.output !== undefined) clean.output = day.output;
    days.push(clean);
    previous = day.date;
  }
  var missing = usage.missing.filter(function(item) { return geminiSources.indexOf(item) >= 0; });
  var result = {schema:1, generated_at:new Date(stamp).toISOString(), timezone:'Europe/Amsterdam',
    days:days, partial:usage.partial || missing.length !== usage.missing.length, missing:missing};
  if (usage.cost_usd !== undefined) {
    if (typeof usage.cost_usd !== 'number' || !isFinite(usage.cost_usd) || usage.cost_usd < 0) return null;
    result.cost_usd = usage.cost_usd;
  }
  return result;
}
function geminiSummary(usage, now) {
  if (!usage) return null;
  var generated = Date.parse(usage.generated_at), today = amsterdamDay(now), days = [], known = [];
  var byDate = Object.create(null);
  usage.days.forEach(function(day) { byDate[day.date] = day; });
  for (var i = 6; i >= 0; i--) {
    var key = dayKey(today - i * dayMs), day = byDate[key];
    if (day) known.push(day);
    days.push(day || {date:key, tokens:null});
  }
  function total(key) {
    if (!known.length || known.some(function(day) { return day[key] === undefined; })) return null;
    var sum = known.reduce(function(sum, day) { return sum + day[key]; }, 0);
    return tokenCount(sum) ? sum : null;
  }
  var current = amsterdamDay(generated) === today;
  return {today:byDate[dayKey(today)] || null, seven:{tokens:total('tokens'), input:total('input'), output:total('output')},
    days:days, hasDays:known.length > 0, age:age(usage.generated_at, now).text,
    partial:usage.partial || usage.missing.length > 0 || known.length < days.length,
    stale:!current || now - generated > 7200000,
    costUsd:current && usage.cost_usd !== undefined ? usage.cost_usd : null};
}
function geminiTokens(counts) {
  if (!counts || counts.tokens == null) return '—';
  return units(counts.tokens) + ' tokens' + (counts.input == null ? '' : ' · ' + units(counts.input) + ' in') +
    (counts.output == null ? '' : ' · ' + units(counts.output) + ' out');
}
function legacyGeminiId(id) {
  return ['agy', 'gemini', 'gemini-shelby', 'gemini-google'].indexOf(String(id || '').toLowerCase()) >= 0;
}
function geminiWindow(label) {
  var name = typeof label === 'string' ? label.trim().toLowerCase().replace(/\s+/g, ' ') : '';
  if (name === 'session' || name === 'session (5-hour)') return 'Session (5-hour)';
  if (name === 'weekly' || name === 'weekly (7-day)') return 'Weekly (7-day)';
  return '';
}
function legacyGeminiStats(record) {
  return [['todayRequests', 'requests'], ['todayPrompts', 'prompts'],
    ['todaySessions', 'sessions'], ['todayTotalTokens', 'tokens']].filter(function(field) {
    return tokenCount(record[field[0]]);
  }).map(function(field) { return units(record[field[0]]) + ' ' + field[1]; }).join(' · ');
}
function paidAllowance(d, now) {
  var a = d.paidAllowance;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  var provider = d.provider || String(d.id || '').split('-')[0];
  var state = a.state, text = '', fraction = null;
  var stamp = fetchTime(a.fetched_at, now);
  var stale = a.stale === true || stamp === null || now - stamp > 7200000;
  var critical = state === 'cap_reached' || state === 'blocked';
  function amount(minor) {
    if (typeof minor !== 'number' || !isFinite(minor) || minor < 0) return '';
    var code = a.currency;
    var symbol = ({USD:'$', EUR:'€', GBP:'£'})[code] || code + ' ';
    return symbol + (minor / Math.pow(10, a.exponent)).toFixed(a.exponent);
  }
  function credits(value) {
    return typeof value === 'string' && /^\d{1,12}(?:\.\d{1,16})?$/.test(value) ? Number(value) : null;
  }
  if (provider === 'claude') {
    var states = {off:'Off', active:'Active', cap_reached:'Cap reached', blocked:'Blocked until reset'};
    if (!Object.prototype.hasOwnProperty.call(states, state)) return null;
    var spent = '', cap = '';
    if (state !== 'off' && typeof a.currency === 'string' && /^[A-Z]{3}$/.test(a.currency) &&
        [0,1,2,3,4].indexOf(a.exponent) >= 0) {
      spent = amount(a.spent_minor); cap = amount(a.cap_minor);
      if (spent && cap && a.cap_minor > 0) fraction = Math.min(1, a.spent_minor / a.cap_minor);
    }
    text = 'Extra usage · ' + (spent ? spent + (cap ? ' / ' + cap : '') + ' · ' : '') + states[state];
  } else if (provider === 'codex') {
    if (state === 'unlimited') text = 'Credits · Unlimited';
    else if (state === 'none') text = 'Credits · None';
    else if (state === 'active') {
      var balance = credits(a.balance), creditCap = credits(a.credit_cap);
      if (balance === null) return null;
      text = 'Credits · ' + balance.toFixed(2) + (creditCap ? ' / ' + creditCap.toFixed(2) : '');
      if (creditCap) fraction = Math.min(1, balance / creditCap);
    } else return null;
  } else return null;
  var resetAt = Date.parse(a.resets_at);
  return {text:text + (stale ? ' · Last known' : ''), fraction:fraction, critical:critical && !stale,
    muted:stale || state === 'off' || state === 'none', reset:isFinite(resetAt) ? 'Reset ' + new Date(resetAt).toLocaleString() : ''};
}
function parse(text, filename, now, account) {
  var legacyFile = legacyGeminiId(String(filename || '').replace(/\.json$/i, ''));
  var d; try { d = JSON.parse(text); if (!d || typeof d !== 'object' || Array.isArray(d)) throw 0; }
  catch (e) { return { name: safeHelp(filename) || 'Agent', reportKey:reportKey(String(filename || '').replace(/\.json$/i, '')), legacyGemini:legacyFile, unavailable: true, broken: true, age: '', stale: false, limits: [], models: [], activity: [] }; }
  var updated = age(d.updatedAt, now), limits = [], models = [], skippedModel = false, seenModels = Object.create(null), k, v;
  var canonicalGemini = d.id === geminiTeamId;
  var legacyGemini = d.id ? legacyGeminiId(d.id) : legacyFile;
  var reportedStats = legacyGemini ? legacyGeminiStats(d) : '';
  var geminiUsage = canonicalGemini ? normalizeGeminiUsage(d.geminiUsage, now) : null;
  var geminiTeam = canonicalGemini && d.provider === 'command' &&
    d.collectorProvider === 'gemini' && d.billing === 'subscription' && d.ready === true;
  var meterAt = fetchTime(d.limitsFetchedAt, now);
  var legacyTeamQuota = legacyGemini && meterAt !== null && d.ready !== false && !apiBilling(d) &&
    /^(gemini )?team premium$/i.test(String(d.tierLabel || '').trim().replace(/\s+/g, ' '));
  if (!canonicalGemini && !Object.prototype.hasOwnProperty.call(d, 'limitsFetchedAt') && d.limitsStale !== true) {
    var updatedAt = Date.parse(d.updatedAt);
    meterAt = isFinite(updatedAt) ? Math.min(updatedAt, now) : null;
  }
  var meterStale = d.limitsStale === true || meterAt === null || now - meterAt > 7200000;
  var meterAge = readingAge(meterAt, now);
  if (Array.isArray(d.limits)) d.limits.forEach(function(l) {
    if (!l || typeof l !== 'object') return;
    var pct = typeof l.percent === 'number' && isFinite(l.percent) ? Math.max(0, Math.min(100, l.percent)) : null;
    var history = Array.isArray(l.history) ? l.history.filter(function(p) { return Array.isArray(p) && p.length === 2 && typeof p[0] === 'number' && isFinite(p[0]) && p[0] * 1000 <= now && typeof p[1] === 'number' && isFinite(p[1]) && p[1] >= 0 && p[1] <= 100; }).sort(function(a, b) { return a[0] - b[0]; }).slice(-200) : [];
    var readingPercent = pct, resetMs = Date.parse(l.resetsAt); if (!isFinite(resetMs)) resetMs = null;
    var open = resetMs === null ? null : resetMs > now;
    var window = '';
    if ((canonicalGemini || legacyTeamQuota) && d.ready !== false && !meterStale && meterAt <= now &&
        open !== false && pct !== null && pct === l.percent &&
        (l.resetsAt == null || l.resetsAt === '' || resetMs !== null && resetPrecision(l.resetsAt) >= 0)) {
      window = geminiWindow(l.label === undefined ? l.title : l.label);
      if (l.title !== undefined && geminiWindow(l.title) !== window) window = '';
    }
    if (canonicalGemini && !window) return;
    if (open === false) pct = null;
    var limit = {label:canonicalGemini ? window : safeHelp(l.title) || safeHelp(l.label) || 'Limit', percent:pct, readingPercent:readingPercent, reset:open === false ? 'window ended' : reset(l.resetsAt, now), resetsAt:l.resetsAt, resetMs:resetMs, open:open, stale:meterStale, history:history, level:pct >= 95 ? 'Critical' : pct >= 80 ? 'Warning' : ''};
    if (canonicalGemini || legacyTeamQuota) limit.remaining = true;
    if (window) {
      limit.geminiWindow = window;
      limit.geminiQuotaAt = meterAt;
    }
    limit.forecast = meterStale || meterAt === null || open === false ? null : forecastForLimit(limit, now, limit.remaining); limits.push(limit);
  });
  if (d.modelUsage && typeof d.modelUsage === 'object' && !Array.isArray(d.modelUsage)) for (k in d.modelUsage) if (Object.prototype.hasOwnProperty.call(d.modelUsage,k)) { v=d.modelUsage[k]; if (!v || typeof v !== 'object') { skippedModel = true; continue; } seenModels[k] = true; models.push({name:modelName(k), input:number(v.inputTokens), output:number(v.outputTokens), cache:number(v.cacheReadInputTokens)+number(v.cacheCreationInputTokens), incomplete:![v.inputTokens, v.outputTokens, v.cacheReadInputTokens, v.cacheCreationInputTokens].every(isCount)}); }
  if (d.todayTokensByModel && typeof d.todayTokensByModel === 'object') for (k in d.todayTokensByModel) if (Object.prototype.hasOwnProperty.call(d.todayTokensByModel,k) && !seenModels[k]) models.push({name:modelName(k), total:number(d.todayTokensByModel[k]), input:0, output:0, cache:0, incomplete:!isCount(d.todayTokensByModel[k])});
  if (skippedModel) models.forEach(function(model) { model.incomplete = true; });
  models.sort(function(a,b) { return a.name.localeCompare(b.name); });
  var hasReport = geminiTeam || reportedStats || (Array.isArray(d.limits) && d.limits.length) ||
    d.modelUsage || d.todayTokensByModel || d.todayTotalTokens || d.todayPrompts || d.todaySessions ||
    (Array.isArray(d.recentDays) && d.recentDays.length);
  var unavailable = !(geminiUsage || limits.some(function(limit) { return !!limit.geminiWindow; })) &&
    (d.ready === false || /unavailable|sign[ -]?in|not configured/i.test(String(d.usageStatusText || '')) || !hasReport);
  var hasToday = number(d.todayPrompts) || number(d.todaySessions) || number(d.todayTotalTokens) || (Array.isArray(d.recentDays) && d.recentDays.some(function(day) { return day && number(day.messageCount); }));
  var paid = paidAllowance(d, now);
  var days = legacyGemini && Array.isArray(d.recentDays) ? d.recentDays.filter(function(day) {
    return day && tokenCount(day.messageCount);
  }) : d.recentDays;
  return {geminiPlan:canonicalGemini, geminiUsage:geminiUsage, legacyGemini:legacyGemini, geminiReportedStats:reportedStats,
    paidAllowance:paid, providerGroup:canonicalGemini || legacyGemini ? 'google' : providerGroup(d), apiBilling:apiBilling(d),
    accountKeys:Array.isArray(d.accountKeys) ? d.accountKeys.filter(function(key) { return typeof key === 'string' && /^(claude|codex):(id|email|dir):[0-9a-f]{16}$/.test(key); }).slice(0, 8) : [],
    accountKeysStatus:['ok', 'no-identity', 'identity-too-large', 'identity-unreadable'].indexOf(d.accountKeysStatus) >= 0 ? d.accountKeysStatus : '',
    category:category(d), showLocalStats:!canonicalGemini && (d.hasLocalStats !== false || !!hasToday || !!reportedStats),
    // Unredacted ID for matching settings only; never display it. The owner comes
    // from agents_usage.py, never from the record itself.
    usageId:typeof account === 'string' && /^[a-z0-9-]{1,64}$/.test(account) ? account : '',
    reportKey:reportKey(d.id, d.name, d.dir, d.provider), id:safeHelp(d.id), provider:safeHelp(d.provider), dir:safeHelp(d.dir), updatedAt:d.updatedAt || '', unavailable:unavailable && !paid,
    name:canonicalGemini ? 'Gemini' : displayName(d) || safeHelp(d.id) || safeHelp(filename) || 'Agent',
    rawName:safeHelp(d.name), tier:canonicalGemini ? safeHelp(d.tierLabel).trim() || 'Team Premium' : safeHelp(d.tierLabel), broken:false, age:updated.text, stale:updated.stale,
    meterAt:meterAt, meterStale:meterStale, meterAge:meterAge, meterSource:safeHelp(d.meterSource).slice(0, 40),
    limits:limits, models:models, activity:activity(days, now), prompts:number(d.todayPrompts), sessions:number(d.todaySessions),
    tokens:number(d.todayTotalTokens), status:geminiUsage ? '' : safeHelp(d.usageStatusText),
    help:!geminiUsage && (d.usageStatusText || unavailable || !limits.length) ? safeHelp(d.authHelpText) : '',
    sharedStatsWith:safeHelp(d.sharedStatsWith), sharedProjectsFolder:d.sharedProjectsFolder === true};
}
function percent(n) { if (n == null || !isFinite(n)) return '—'; return (n > 0 && n < 1 ? Math.max(0.1, Math.round(n * 10) / 10).toFixed(1) : Math.round(n)) + '%'; }
function reportPercent(n) { return n > 0 && n < 1 ? percent(n) : (Math.round(n * 10) / 10) + '%'; }
function meterAppearance(limit) {
  var stale = !!limit.stale, level = limit.level || '';
  var displayed = limit.percent == null ? null : limit.remaining ? 100 - limit.percent : limit.percent;
  return {text:(level ? level + ' · ' : '') + (displayed === null ? '—' : (stale ? '≈' : '') + percent(displayed) + (limit.remaining ? ' left' : '') + (stale ? ' · old' : '')),
    fraction:displayed === null ? null : Math.max(0, Math.min(1, displayed / 100)),
    tone:stale ? 'neutral' : level === 'Critical' ? 'critical' : level === 'Warning' ? 'warning' : 'accent',
    critical:!stale && level === 'Critical'};
}
function sharedStatsPartner(card, items) {
  return items.filter(function(item) {
    return item !== card && item !== card.origin && (item.name === card.sharedStatsWith || item.rawName === card.sharedStatsWith ||
      (item.origin && (item.origin.name === card.sharedStatsWith || item.origin.rawName === card.sharedStatsWith)));
  })[0];
}
function sharedStatsName(card, items) {
  var partner = sharedStatsPartner(card, items);
  return partner ? partner.name : card.sharedStatsWith || '';
}
function visible(items, show) {
  var shown = items.filter(function(x) { return show || !x.unavailable; });
  return shown.map(function(x) {
    if (!x.sharedStatsWith) return x;
    var partner = sharedStatsPartner(x, shown);
    var name = partner ? partner.name : '';
    if (name === x.sharedStatsWith) return x;
    var copy = {}; for (var key in x) if (Object.prototype.hasOwnProperty.call(x, key)) copy[key] = x[key];
    copy.sharedStatsWith = name; return copy;
  });
}
var categories = {llm:['claude','codex','openai','gpt','grok','gemini','fireworks','openrouter','mistral','deepseek','qwen','kimi'], video:['higgsfield','runway','kling','pika','luma','sora','veo','seedance'], image:['midjourney','ideogram','leonardo','flux','stability'], voice:['elevenlabs','cartesia','playht','suno']};
function category(d) {
  var explicit = typeof d.category === 'string' ? d.category.toLowerCase() : '';
  if (['llm','video','image','voice','other'].indexOf(explicit) >= 0) return explicit;
  var fields = [d.provider, d.id, String(d.id || '').replace(/^\w+-/, ''), displayName(d)];
  for (var i = 0; i < fields.length; i++) for (var kind in categories) for (var j = 0; j < categories[kind].length; j++)
    if (new RegExp('\\b' + categories[kind][j] + '\\b', 'i').test(String(fields[i] || '').replace(/_/g, ' '))) return kind;
  return 'other';
}
function resetPrecision(value) {
  if (typeof value !== 'string') return -1;
  var match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!match || match[0] !== value) return -1;
  var year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  var hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6] || 0);
  var leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  var days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] ||
      hour > 23 || minute > 59 || second > 59) return -1;
  var zone = match[8];
  if (zone.toUpperCase() !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return -1;
  if (match[7]) return 1 + Math.min(3, match[7].length);
  return match[6] ? 1 : 0;
}
function sameLimit(a, b, atA, atB) {
  if (!a || !b || a.stale !== false || b.stale !== false) return false;
  var percentA = a.readingPercent === undefined ? a.percent : a.readingPercent;
  var percentB = b.readingPercent === undefined ? b.percent : b.readingPercent;
  if (typeof percentA !== 'number' || typeof percentB !== 'number' || !isFinite(percentA) || !isFinite(percentB) ||
      typeof a.resetMs !== 'number' || typeof b.resetMs !== 'number' || !isFinite(a.resetMs) || !isFinite(b.resetMs) ||
      typeof atA !== 'number' || typeof atB !== 'number' || !isFinite(atA) || !isFinite(atB)) return false;
  if ((percentA >= 95 ? 2 : percentA >= 80 ? 1 : 0) !== (percentB >= 95 ? 2 : percentB >= 80 ? 1 : 0)) return false;
  var precisionA = resetPrecision(a.resetsAt), precisionB = resetPrecision(b.resetsAt);
  if (precisionA === -1 || precisionB === -1) return false;
  var resetUnit = [60000, 1000, 100, 10, 1][Math.min(precisionA, precisionB)];
  if (Math.floor(a.resetMs / resetUnit) !== Math.floor(b.resetMs / resetUnit)) return false;
  if (a.open !== true || b.open !== true) return false;
  var wholeA = percentA % 1 === 0, wholeB = percentB % 1 === 0;
  var distinctive = precisionA > precisionB ? a.resetMs % 60000 !== 0 :
    precisionB > precisionA ? b.resetMs % 60000 !== 0 : a.resetMs % 60000 !== 0 && b.resetMs % 60000 !== 0;
  if (!distinctive) return false;
  var agrees;
  if (wholeA && wholeB) agrees = percentA === percentB;
  else if (wholeA || wholeB) {
    var whole = wholeA ? percentA : percentB, fraction = wholeA ? percentB : percentA;
    agrees = whole === Math.floor(fraction) || whole === Math.round(fraction);
  } else agrees = Math.abs(percentA - percentB) <= 0.1 + 2.220446049250313e-16 * Math.max(1, Math.abs(percentA), Math.abs(percentB));
  return Math.abs(atA - atB) <= 900000 && agrees;
}
function realLocalData(card) {
  return !!(number(card.prompts) || number(card.sessions) || number(card.tokens) ||
    (Array.isArray(card.models) && card.models.length) ||
    (Array.isArray(card.activity) && card.activity.some(function(day) { return day && number(day.count); })));
}
function family(card) {
  return String(card.name || '').trim().split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9]/g, '');
}
function canFold(card) {
  var provider = String(card.provider || '').toLowerCase(), id = String(card.id || '').toLowerCase();
  return !!family(card) && card.meterStale === false && !card.unavailable && !card.broken && !(card.accountKeys && card.accountKeys.length) &&
    id !== geminiTeamId && !card.legacyGemini && provider !== 'claude' && provider !== 'codex' && !/^(claude|codex)(?:$|[-_])/.test(id) &&
    Array.isArray(card.limits) && card.limits.length > 0;
}
function covers(primary, candidate, protectedPartners) {
  if (apiBilling(primary) !== apiBilling(candidate)) return false;
  return primary.category === candidate.category && family(primary) === family(candidate) &&
    protectedPartners.indexOf(candidate) < 0 && canFold(primary) && canFold(candidate) && candidate.limits.every(function(limit) {
    return primary.limits.some(function(other) { return sameLimit(other, limit, primary.meterAt, candidate.meterAt); });
  });
}
function copyCard(card) {
  var copy = {}; for (var key in card) if (Object.prototype.hasOwnProperty.call(card, key)) copy[key] = card[key];
  copy.origin = card.origin || card;
  return copy;
}
function foldGemini(items) {
  var canonical = [], legacy = [], others = [];
  items.forEach(function(card) {
    if (card.id === geminiTeamId) canonical.push(card);
    else if (card.legacyGemini || legacyGeminiId(card.id)) legacy.push(card);
    else others.push(card);
  });
  function currentLimits(card) {
    return (card.limits || []).filter(function(limit) {
      return limit.stale === false && limit.percent != null && limit.open !== false;
    });
  }
  function updated(card) { return Date.parse(card.updatedAt) || 0; }
  if (!canonical.length) {
    if (!legacy.length) return items;
    legacy.sort(function(a, b) {
      return Number(!b.unavailable) - Number(!a.unavailable) ||
        Number(!!currentLimits(b).length) - Number(!!currentLimits(a).length) ||
        (b.meterAt || 0) - (a.meterAt || 0) || Number(realLocalData(b)) - Number(realLocalData(a)) ||
        updated(b) - updated(a);
    });
    var fallback = copyCard(legacy[0]);
    fallback.name = 'Gemini';
    fallback.legacyGemini = true;
    return others.concat(fallback);
  }

  // Select usage and quota independently. A report can have either or both.
  canonical.sort(function(a, b) {
    var aDays = a.geminiUsage ? a.geminiUsage.days.length : 0;
    var bDays = b.geminiUsage ? b.geminiUsage.days.length : 0;
    return Number(bDays > 0) - Number(aDays > 0) ||
      Number(!!b.geminiUsage) - Number(!!a.geminiUsage) ||
      (b.geminiUsage ? Date.parse(b.geminiUsage.generated_at) : 0) -
      (a.geminiUsage ? Date.parse(a.geminiUsage.generated_at) : 0) || bDays - aDays ||
      Number(!b.unavailable) - Number(!a.unavailable) || updated(b) - updated(a);
  });
  var card = canonical[0], windows = Object.create(null), quotaSource = null;
  canonical.concat(legacy).sort(function(a, b) { return (b.meterAt || 0) - (a.meterAt || 0); }).forEach(function(source) {
    currentLimits(source).forEach(function(limit) {
      if (limit.geminiWindow && !windows[limit.geminiWindow]) {
        windows[limit.geminiWindow] = limit;
        if (!quotaSource) quotaSource = source;
      }
    });
  });
  var limits = Object.keys(windows).map(function(key) { return windows[key]; });
  if (limits.length !== (card.limits || []).length || limits.some(function(limit, index) { return limit !== card.limits[index]; })) {
    card = copyCard(card);
    card.limits = limits.map(function(limit) {
      return limit.label === limit.geminiWindow ? limit : Object.assign({}, limit, {label:limit.geminiWindow});
    });
    if (quotaSource) {
      card.meterAt = quotaSource.meterAt;
      card.meterAge = quotaSource.meterAge;
      card.meterSource = quotaSource.meterSource;
      card.meterStale = false;
      card.unavailable = false;
      card.help = '';
      card.status = '';
    }
  }
  return others.concat(card);
}
function hash(text) {
  var a = 0xdeadbeef, b = 0x41c6ce57;
  for (var i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 2654435761);
    b = Math.imul(b ^ text.charCodeAt(i), 1597334677);
  }
  a = Math.imul(a ^ a >>> 16, 2246822507) ^ Math.imul(b ^ b >>> 13, 3266489909);
  b = Math.imul(b ^ b >>> 16, 2246822507) ^ Math.imul(a ^ a >>> 13, 3266489909);
  return (b >>> 0).toString(36) + (a >>> 0).toString(36);
}
// The hash of the source keeps reports with the same ID apart, also when only one of them is there.
function reportKey(id, name, dir, provider) {
  var key = String(id || name || ''), source = [name, dir, provider].map(function(value) { return typeof value === 'string' ? value : ''; });
  // An ID can hold a secret, and settings.json must not.
  if (!/^[\w .-]{1,40}$/.test(key) || safeHelp(key) !== key) key = '~' + hash(key);
  return key + ':' + hash(JSON.stringify(source));
}
function cardId(card) {
  if (card.geminiPlan || card.legacyGemini || card.id === geminiTeamId) return 'gemini';
  var original = card.origin || card;
  // The reader gives a usage ID to one record only, and it stays the same when the account is renamed.
  return providerGroup(card) + (card.usageId ? ':account:' + card.usageId :
    ':report:' + (card.reportKey || reportKey(card.id, original.rawName || original.name, card.dir, card.provider)));
}
function fold(items) {
  items = foldGemini(items);
  function compareText(a, b) { a = String(a || ''); b = String(b || ''); return a < b ? -1 : a > b ? 1 : 0; }
  var protectedPartners = items.filter(function(item) {
    return items.some(function(other) {
      return other !== item && !!other.sharedStatsWith && (item.name === other.sharedStatsWith || item.rawName === other.sharedStatsWith);
    });
  });
  var ordered = items.slice().sort(function(a, b) {
    return (a.meterStale === false ? 0 : 1) - (b.meterStale === false ? 0 : 1) ||
      Number(protectedPartners.indexOf(b) >= 0) - Number(protectedPartners.indexOf(a) >= 0) ||
      ((b.limits || []).length - (a.limits || []).length) || Number(realLocalData(b)) - Number(realLocalData(a)) ||
      ((typeof b.meterAt === 'number' ? b.meterAt : 0) - (typeof a.meterAt === 'number' ? a.meterAt : 0)) ||
      compareText(a.name, b.name) || compareText(a.id, b.id) || compareText(JSON.stringify(a), JSON.stringify(b));
  });
  var primaries = [], kept = [];
  ordered.forEach(function(card) {
    var primary = null;
    for (var i = 0; i < primaries.length; i++) if (primaries[i].members.every(function(member) {
      return covers(member, card, protectedPartners);
    })) { primary = primaries[i]; break; }
    if (!primary) {
      primary = {card:card, reports:[], members:[card]}; primaries.push(primary); kept.push({card:card, primary:primary});
    } else {
      primary.members.push(card);
      if (realLocalData(card)) kept.push({card:card, primary:primary, folded:true});
      else primary.reports.push(card);
    }
  });
  kept.forEach(function(entry) {
    var name = String(entry.card.name || '');
    var duplicates = kept.filter(function(other) { return String(other.card.name || '').toLowerCase() === name.toLowerCase(); });
    entry.name = name;
    var besidePlan = duplicates.some(function(other) { return other.card.geminiPlan; });
    // The plan card keeps its plain name; each other card gets its ID as a suffix, also when the ID is the same as the name.
    if (duplicates.length > 1 && !entry.card.geminiPlan && entry.card.id && (besidePlan || String(entry.card.id).toLowerCase() !== name.toLowerCase())) entry.name += ' (' + entry.card.id + ')';
  });
  return kept.map(function(entry) {
    var card = entry.card, primary = entry.primary, result = card;
    if (entry.name !== card.name || entry.folded || primary.card === card && primary.reports.length) result = copyCard(card);
    if (entry.name !== card.name) result.name = entry.name;
    if (entry.folded) {
      result.meterFoldedLabels = card.limits.map(function(limit) { return limit.label; });
      result.limits = [];
      var target = kept.filter(function(item) { return item.card === primary.card; })[0];
      result.meterFoldedInto = target.name;
      result.meterFoldedIntoId = cardId(primary.card);
    }
    if (primary.card === card && primary.reports.length) {
      result.foldedIds = primary.reports.map(cardId);
      result.alsoReportedAs = (card.alsoReportedAs || []).concat(primary.reports.map(function(report) {
        var name = report.name;
        if (report.id && (String(name).toLowerCase() === String(card.name).toLowerCase() || primary.reports.some(function(other) { return other !== report && String(other.name).toLowerCase() === String(name).toLowerCase(); }))) name += ' (' + report.id + ')';
        return {name:name, tier:report.tier, age:report.meterAge, stale:report.meterStale === true,
          percent:Math.round(report.limits[0].percent * 10) / 10};
      }));
    }
    return result;
  });
}
function providerGroup(item) {
  var groups = ['anthropic', 'openai', 'xai', 'google', 'other'];
  if (groups.indexOf(item.providerGroup) >= 0) return item.providerGroup;
  var source = String(item.collectorProvider || item.provider || '').toLowerCase();
  var fields = source && source !== 'command' && source !== 'other' ? [source] : [item.id];
  for (var i = 0; i < fields.length; i++) {
    var tokens = String(fields[i] || '').toLowerCase().split(/[^a-z0-9]+/);
    if (tokens.some(function(t) { return t === 'anthropic' || t === 'claude'; })) return 'anthropic';
    if (tokens.some(function(t) { return t === 'openai' || t === 'codex'; })) return 'openai';
    if (tokens.some(function(t) { return t === 'xai' || t === 'grok' || t === 'grokbot' || t === 'supergrok' || t === 'cursor'; })) return 'xai';
    if (tokens.some(function(t) { return t === 'google' || t === 'gemini' || t === 'agy'; })) return 'google';
  }
  return 'other';
}
function apiBilling(item) {
  if (typeof item.apiBilling === 'boolean') return item.apiBilling;
  if (typeof item.billing === 'string') return item.billing === 'api';
  return /(^|[^a-z0-9])api([^a-z0-9]|$)/i.test([item.collectorProvider, item.provider, item.id].join(' ')) ||
    /^(?:api|pay.per.token)\b/i.test(String(item.tierLabel || ''));
}
var apiCreditPools = ['claude-1', 'claude-2', 'openai-1'];
var apiCreditProviders = ['anthropic', 'anthropic', 'openai'];
var apiCreditLabels = ['API 1', 'API 2', 'API'];
function apiCreditTime(value, allowDate, roundUp) {
  if (typeof value !== 'string' || value.slice(0, 4) === '0000') return NaN;
  var dateOnly = allowDate && /^\d{4}-\d{2}-\d{2}$/.test(value) && value.length === 10;
  var stamp = dateOnly ? value + 'T00:00:00Z' : value;
  if (resetPrecision(stamp) < 0) return NaN;
  // Date-only grants remain valid through the end of their UTC expiry date.
  var fraction = /\.(\d{4,9})/.exec(stamp);
  var milliseconds = Date.parse((fraction ? stamp.replace(fraction[0], fraction[0].slice(0, 4)) : stamp).toUpperCase());
  if (dateOnly) return milliseconds + dayMs;
  return roundUp && fraction && /[1-9]/.test(fraction[1].slice(3)) ? milliseconds + 1 : milliseconds;
}
function normalizeApiCredits(value, now) {
  if (!Array.isArray(value) || value.length > apiCreditPools.length) return [];
  var rows = {};
  value.forEach(function(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || apiCreditPools.indexOf(row.pool) < 0 || rows[row.pool]) return;
    rows[row.pool] = null;
    if (['ok', 'sign_in_needed', 'unavailable'].indexOf(row.status) < 0) return;
    var clean = {pool:row.pool, status:row.status};
    if (Object.prototype.hasOwnProperty.call(row, 'reading')) {
      var r = row.reading;
      if (!r || typeof r !== 'object' || Array.isArray(r) || !Number.isInteger(r.remaining_cents) || !Number.isInteger(r.total_cents) ||
          r.remaining_cents < 0 || r.remaining_cents > r.total_cents || r.total_cents < 1 || r.total_cents > 100000000 ||
          !isFinite(apiCreditTime(r.expires_at, true)) || !(apiCreditTime(r.observed_at, false, true) <= now)) return;
      clean.reading = {remaining_cents:r.remaining_cents, total_cents:r.total_cents,
        expires_at:r.expires_at, observed_at:r.observed_at};
    } else if (row.status === 'ok') return;
    rows[row.pool] = clean;
  });
  return apiCreditPools.filter(function(pool) { return pool in rows; }).map(function(pool) { return rows[pool] || unavailableCredit(pool); });
}
function unavailableCredit(pool) { return {pool:pool, status:'unavailable'}; }
function apiCreditsAfterRead(result, now) {
  if (result && result.status === 'ok' && Array.isArray(result.api_credits)) {
    var rows = normalizeApiCredits(result.api_credits, now);
    if (rows.length || !result.api_credits.length) return rows;
  }
  if (result && result.status === 'missing' && !Object.prototype.hasOwnProperty.call(result, 'api_credits')) return [];
  return apiCreditPools.map(unavailableCredit);
}
function apiCreditLine(row, now) {
  var parts = [apiCreditLabels[apiCreditPools.indexOf(row.pool)]];
  var reading = row.reading, warned = false;
  var observed = reading ? apiCreditTime(reading.observed_at, false, true) : NaN;
  var status = reading && !(observed <= now) ? 'unavailable' : row.status;
  var muted = status !== 'ok';
  if (reading && observed <= now) {
    var expiry = apiCreditTime(reading.expires_at, true, true), expired = expiry <= now;
    var readAt = apiCreditTime(reading.observed_at, false), old = now - readAt > dayMs;
    warned = !expired && reading.remaining_cents > 5000 && expiry - now <= 7 * dayMs;
    muted = muted || old || expired;
    parts.push('$' + (reading.remaining_cents / 100).toFixed(2) + ' / $' + (reading.total_cents / 100).toFixed(2));
    parts.push((expired ? 'expired ' : warned ? 'expires soon ' : 'expires ') + reading.expires_at.slice(0, 10));
    if (old) parts.push('old, read ' + new Date(readAt).toISOString().slice(0, 10));
  }
  if (status !== 'ok') parts.push(status === 'sign_in_needed' ? 'sign-in needed' : 'unavailable');
  return {text:parts.join(' · '), tone:warned ? 'warning' : muted ? 'muted' : 'normal'};
}
function sections(items, apiCredits, creditAccounts) {
  var labels = [['anthropic','Anthropic'],['openai','OpenAI'],['xai','xAI'],['google','Google'],['other','Other']];
  function rank(card) {
    if (card.kind === 'api-credits' || apiBilling(card)) return 2;
    return card.paidAllowance && !(card.limits || []).length ? 1 : 0;
  }
  return labels.map(function(pair) {
    var cards = items.filter(function(item) { return providerGroup(item) === pair[0]; });
    var credits = (apiCredits || []).filter(function(row) {
      return apiCreditProviders[apiCreditPools.indexOf(row.pool)] === pair[0];
    });
    var separate = {kind:'api-credits', name:'API credits'};
    var owners = credits.map(function(row) {
      var id = (creditAccounts || {})[row.pool];
      // Only a mapping with exactly one matching card names the owner of a balance.
      var matches = typeof id === 'string' && id ? cards.filter(function(card) { return card.usageId === id; }) : [];
      return matches.length === 1 ? matches[0] : separate;
    });
    if (owners.indexOf(separate) >= 0) cards.push(separate);
    cards.sort(function(a,b) {
      return rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, {sensitivity:'base'});
    });
    var ids = cards.map(function(card) {
      var id = card.kind === 'jev' ? 'jev' : card.kind === 'api-credits' ? 'credits:' + pair[0] : cardId(card);
      return [id].concat(card.foldedIds || []);
    });
    return {key:pair[0], heading:pair[1], cards:cards, ids:ids, ranks:cards.map(rank),
      credits:cards.map(function(card) { return credits.filter(function(row, index) { return owners[index] === card; }); })};
  }).filter(function(section) { return section.cards.length > 0; });
}
function arrangeItems(sections) {
  var items = [{id:'live', ids:['live'], name:'Running now', subtitle:'All machines'}];
  sections.forEach(function(section) {
    section.cards.forEach(function(card, index) {
      var ids = section.ids[index];
      items.push({id:ids[0], ids:ids, name:card.name || '', subtitle:section.heading,
        key:section.key, card:card, rank:section.ranks[index], credits:section.credits[index]});
    });
  });
  return items;
}
// One section for each unbroken run of cards of a provider. The live card stands before section liveIndex.
function sectionRuns(items, reordered) {
  var sections = [], liveIndex = -1, run = null;
  items.forEach(function(item) {
    if (!item.card) { liveIndex = sections.length; run = null; return; }
    if (!run || run.key !== item.key) {
      run = {key:item.key, heading:item.subtitle, cards:[], ids:[], ranks:[], credits:[]};
      sections.push(run);
    }
    run.cards.push(item.card);
    run.ids.push(item.ids);
    run.ranks.push(reordered ? 0 : item.rank);
    run.credits.push(item.credits);
  });
  return {sections:sections, liveIndex:liveIndex};
}
// Place sections in horizontal bands, then pack cards within their columns.
function pack(blocks, width, options) {
  options = options || {};
  var gap = options.gap === undefined ? 10 : options.gap;
  var pixelGap = Math.floor(gap);
  var minWidth = options.minCardWidth === undefined ? 340 : options.minCardWidth;
  var maxColumns = options.maxColumns === undefined ? 6 : options.maxColumns;
  width = isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  var columns = Math.max(1, Math.min(maxColumns, Math.floor((width + gap) / (minWidth + gap))));
  var available = width - (columns - 1) * pixelGap;
  var columnWidth = Math.floor(available / columns), extra = available - columnWidth * columns;
  var starts = [], widths = [], result = [], bands = [], band = null, i, nextX = 0;
  for (i = 0; i < columns; i++) {
    starts.push(nextX); widths.push(columnWidth + (i < extra ? 1 : 0));
    nextX += widths[i] + pixelGap;
  }
  blocks.forEach(function(block, index) {
    var desired = Math.min(block.cardHeights.length, columns);
    if (!desired) {
      result[index] = {key:block.key, x:0, y:0, width:0, heading:{x:0, y:0, width:0}, cards:[]};
      return;
    }
    if (!band || columns - band.used < Math.ceil(desired / 2)) {
      band = {used:0, headingHeight:0, hasHeading:false, sections:[]};
      bands.push(band);
    }
    var span = Math.min(desired, columns - band.used);
    band.sections.push({block:block, index:index, start:band.used, span:span});
    band.used += span;
    if (!block.noHeading) {
      band.hasHeading = true;
      band.headingHeight = Math.max(band.headingHeight, number(block.headingHeight));
    }
  });
  var top = 0, bottom = 0;
  bands.forEach(function(current) {
    var cardTop = top + (current.hasHeading ? current.headingHeight + gap : 0), skyline = [], liveColumn = -1;
    for (var c = 0; c < columns; c++) skyline.push(cardTop);
    current.sections.forEach(function(section) {
      var block = section.block, start = section.start, last = start + section.span - 1;
      var headingX = starts[start], headingWidth = starts[last] + widths[last] - headingX;
      var cards = [], minColumn = start, maxColumn = last;
      block.cardHeights.forEach(function(height, index) {
        height = number(height);
        if (block.cardRanks && index > 0 && block.cardRanks[index] !== block.cardRanks[index - 1]) {
          var nextRow = Math.max.apply(null, skyline.slice(start, last + 1));
          for (var c = start; c <= last; c++) skyline[c] = nextRow;
        }
        var chosen = start;
        for (var k = start + 1; k <= last; k++) if (skyline[k] < skyline[chosen]) chosen = k;
        if (block.flowAround && liveColumn >= 0 && skyline[liveColumn] < skyline[chosen]) chosen = liveColumn;
        cards.push({x:starts[chosen], y:skyline[chosen], width:widths[chosen], height:height});
        minColumn = Math.min(minColumn, chosen); maxColumn = Math.max(maxColumn, chosen);
        bottom = Math.max(bottom, skyline[chosen] + height);
        skyline[chosen] += height + gap;
      });
      liveColumn = block.noHeading && section.span === 1 && block.cardHeights.length === 1 ? start : -1;
      result[section.index] = {key:block.key, x:starts[minColumn], y:top,
        width:starts[maxColumn] + widths[maxColumn] - starts[minColumn],
        heading:{x:headingX, y:top, width:headingWidth}, cards:cards};
    });
    top = bottom + gap;
  });
  return {columns:columns, columnWidth:columnWidth, height:bottom, blocks:result};
}
function sorted(items) { return items.slice().sort(function(a,b) { return a.name.localeCompare(b.name, undefined, {sensitivity:'base'}); }); }
var api = {modelsTotal:modelsTotal, percent:percent, reportPercent:reportPercent, meterAppearance:meterAppearance, visible:visible, sharedStatsName:sharedStatsName, parse:parse, sorted:sorted, age:age, reset:reset, units:units, activity:activity, safeHelp:safeHelp, category:category, displayName:displayName, sameLimit:sameLimit, fold:fold, sections:sections, arrangeItems:arrangeItems, sectionRuns:sectionRuns, pack:pack, geminiSummary:geminiSummary, geminiTokens:geminiTokens, normalizeApiCredits:normalizeApiCredits, apiCreditsAfterRead:apiCreditsAfterRead, apiCreditLine:apiCreditLine};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
