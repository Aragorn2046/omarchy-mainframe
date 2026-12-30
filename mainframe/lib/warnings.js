var warningWhen;
if (typeof module !== 'undefined' && module.exports) warningWhen = require('./forecast.js').when;
else { Qt.include('forecast.js'); warningWhen = forecastWhen; }

var minuteMs = 60000;
var hourMs = 60 * minuteMs;
var hostWatchMs = 2 * minuteMs;
var hostWatchGapMs = 30000;
var limitDelayMs = 60 * minuteMs;
var earlyMs = 12 * hourMs;
var byteGB = 1e9;
var kindOrder = {host:0, disk:1, limit:2};

function finite(value) { return typeof value === 'number' && isFinite(value); }
function record(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
function list(value) { return Array.isArray(value) ? value : []; }

function advanceHostWatch(previous, now) {
  var continuous = previous && now >= previous.checked && now - previous.checked <= hostWatchGapMs;
  return {since:continuous ? previous.since : now, checked:now};
}

function hostLastSeen(watch, session, lastSeen) {
  if (watch.checked - watch.since < hostWatchMs || !session || session.phase === 'idle') return null;
  var waiting = !session.failures && (session.lastGood || 0) < session.since && watch.checked - session.since < hostWatchMs;
  return waiting ? null : lastSeen;
}

function validMemory(memory) {
  return record(memory) && record(memory.disks) && record(memory.limits) &&
    Object.keys(memory.disks).every(function(key) {
      var drives = memory.disks[key];
      return key.charAt(0) === ':' && record(drives) && Object.keys(drives).every(function(label) {
        var saved = drives[label];
        return label.charAt(0) === ':' && record(saved) && finite(saved.since) && finite(saved.free);
      });
    }) && Object.keys(memory.limits).every(function(key) {
      var saved = memory.limits[key];
      return record(saved) && typeof saved.shown === 'boolean' && typeof saved.subject === 'string' &&
        finite(saved.since) && finite(saved.firstReset) && finite(saved.reset) && finite(saved.percent) &&
        (saved.full === null || finite(saved.full)) && (saved.pending === null ||
        (record(saved.pending) && finite(saved.pending.elapsed) &&
        (saved.pending.checked === null || finite(saved.pending.checked))));
    });
}

function evaluate(input, memory, now) {
  if (!validMemory(memory)) memory = {disks:{}, limits:{}};
  var next = {disks:{}, limits:{}};
  var warnings = [];

  list(input.hosts).forEach(function(host) {
    if (host.always_on && !host.answering && finite(host.last_seen) && now - host.last_seen >= 15 * minuteMs) {
      warnings.push({id:'host:' + host.id + ':' + host.last_seen, kind:'host', subject:host.name, since:host.last_seen});
    }
    var key = ':' + host.id;
    var remembered = memory.disks[key] || {};
    var reported = host.answering ? list(host.drives).filter(function(drive) {
      return drive && typeof drive.label === 'string' && drive.label.length;
    }) : [];
    var drives = reported.length ? {} : remembered;
    reported.forEach(function(drive) {
      var driveKey = ':' + drive.label;
      var saved = remembered[driveKey];
      if (!finite(drive.free) || !finite(drive.total)) {
        if (saved) drives[driveKey] = saved;
      } else if (saved ? drive.free < 60 * byteGB : drive.total >= 64 * byteGB && drive.free < 50 * byteGB) {
        drives[driveKey] = {since:saved ? saved.since : now, free:drive.free};
      }
    });
    var keys = Object.keys(drives);
    if (keys.length) next.disks[key] = drives;
    keys.forEach(function(driveKey) {
      var saved = drives[driveKey], label = driveKey.slice(1);
      warnings.push({id:'disk:' + host.id + ':' + label + ':' + saved.since, kind:'disk', subject:host.name,
        since:saved.since, drive:label, free:saved.free});
    });
  });

  var limits = Object.create(null), hidden = list(input.hidden);
  list(input.limits).forEach(function(limit) { limits[JSON.stringify([limit.account, limit.label])] = limit; });
  Object.keys(memory.limits).forEach(function(key) {
    if (!limits[key] && list(memory.limits[key].cardIds).some(function(id) {
      return typeof id === 'string' && hidden.indexOf(id) < 0;
    })) limits[key] = {fresh:false};
  });
  Object.keys(limits).forEach(function(key) {
    var pair;
    try { pair = JSON.parse(key); } catch (e) { return; }
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') return;
    var limit = limits[key];
    var saved = limitState(limit, memory.limits[key], now);
    if (!saved) return;
    next.limits[key] = limit.cardIds ? Object.assign({}, saved, {cardIds:limit.cardIds}) : saved;
    if (saved.shown) warnings.push({id:'limit:' + pair[0] + ':' + pair[1] + ':' + saved.firstReset,
      kind:'limit', subject:saved.subject, since:saved.since, full_at:saved.full, resets_at:saved.reset, percent:saved.percent});
  });

  warnings.sort(function(a, b) {
    return kindOrder[a.kind] - kindOrder[b.kind] || a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return {warnings:warnings.slice(0, 20), memory:next};
}

function limitState(limit, saved, now) {
  var reset = limit.resets_at;
  if (finite(reset) && now >= reset) return null;
  var fresh = limit.fresh !== false && finite(reset) && finite(limit.percent);
  if (saved && ((!fresh && now >= saved.reset) || (finite(reset) && reset - saved.reset > earlyMs))) saved = null;
  if (!fresh) {
    if (saved && saved.pending && saved.pending.checked !== null) {
      return Object.assign({}, saved, {pending:{elapsed:saved.pending.elapsed, checked:null}});
    }
    return saved;
  }

  var full = finite(limit.full_at) ? limit.full_at : null;
  var qualifies = limit.window_hours >= 24 && limit.percent >= 50 &&
    (limit.percent >= 100 || (full !== null && reset - full >= earlyMs));
  var shown = !!(saved && saved.shown);
  if (!shown && !qualifies) return null;
  var pending = null;
  if (qualifies !== shown) {
    var previous = saved && saved.pending;
    var elapsed = previous ? previous.elapsed + (previous.checked === null ? 0 : Math.max(0, now - previous.checked)) : 0;
    if (elapsed >= limitDelayMs) {
      if (shown) return null;
      shown = true;
    } else pending = {elapsed:elapsed, checked:now};
  }
  return {shown:shown, subject:limit.name, since:saved ? saved.since : now,
    firstReset:saved ? saved.firstReset : reset, reset:reset, full:full, percent:limit.percent, pending:pending};
}

function line(warning, now) {
  var since = 'since ' + warningWhen(warning.since, now).replace(/^today /, '');
  if (warning.kind === 'host') return {text:'does not answer', since:since};
  if (warning.kind === 'disk') return {text:Math.floor(warning.free / byteGB) + ' GB free on ' + warning.drive, since:since};
  if (warning.percent >= 100) return {text:'is full until ' + warningWhen(warning.resets_at, now), since:since};
  if (warning.full_at === null) return {text:'is close to its limit', since:since};
  var hours = Math.floor((warning.resets_at - warning.full_at) / hourMs);
  var days = Math.floor(hours / 24);
  var duration = hours >= 48 ? days + ' days' : hours + (hours === 1 ? ' hour' : ' hours');
  return {text:'runs out ' + warningWhen(warning.full_at, now) + ', ' + duration + ' before its reset', since:since};
}

if (typeof module !== 'undefined' && module.exports) module.exports = {
  advanceHostWatch:advanceHostWatch, hostLastSeen:hostLastSeen, evaluate:evaluate, line:line
};
