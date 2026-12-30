var warningWhen;
if (typeof module !== 'undefined' && module.exports) warningWhen = require('./forecast.js').when;
else { Qt.include('forecast.js'); warningWhen = forecastWhen; }

var minuteMs = 60000;
var hourMs = 60 * minuteMs;
var hostWatchMs = 2 * minuteMs;
var hostWatchGapMs = 30000;
var longWatchGapMs = 30 * minuteMs;
var limitDelayMs = 60 * minuteMs;
var earlyMs = 12 * hourMs;
var byteGB = 1e9;
var maxDateMs = 8.64e15;
var kindOrder = {host:0, disk:1, limit:2};

function finite(value) { return typeof value === 'number' && isFinite(value); }
function record(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
function list(value) { return Array.isArray(value) ? value : []; }
function stamp(value, latest) { return finite(value) && value > 0 && value <= latest && value <= maxDateMs; }
function percent(value) { return finite(value) && value >= 0 && value <= 100; }

function advanceHostWatch(previous, now, settings) {
  var continuous = previous && previous.settings === settings && now >= previous.checked && now - previous.checked <= hostWatchGapMs;
  return {since:continuous ? previous.since : now, checked:now, settings:settings};
}

function hostLastSeen(watch, lastSeen) {
  return watch && watch.checked - watch.since >= hostWatchMs ? lastSeen : null;
}

function validTimer(timer, now) {
  return record(timer) && finite(timer.elapsed) && timer.elapsed >= 0 && timer.elapsed <= limitDelayMs &&
    (timer.checked === null || stamp(timer.checked, now));
}

function validMemory(memory, now) {
  return record(memory) && record(memory.disks) && record(memory.limits) &&
    Object.keys(memory.disks).every(function(key) {
      var drives = memory.disks[key];
      return key.charAt(0) === ':' && record(drives) && Object.keys(drives).every(function(label) {
        var saved = drives[label];
        return label.charAt(0) === ':' && record(saved) && stamp(saved.since, now) &&
          finite(saved.free) && saved.free >= 0 && saved.free < 60 * byteGB;
      });
    }) && Object.keys(memory.limits).every(function(key) {
      var saved = memory.limits[key];
      var pair;
      try { pair = JSON.parse(key); } catch (e) { return false; }
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') return false;
      return record(saved) && typeof saved.shown === 'boolean' && typeof saved.subject === 'string' &&
        stamp(saved.since, now) && stamp(saved.firstReset, Infinity) && stamp(saved.reset, Infinity) &&
        percent(saved.percent) && (saved.full === null || stamp(saved.full, saved.reset)) &&
        (saved.pending === null || validTimer(saved.pending, now)) &&
        (saved.absent === undefined || validTimer(saved.absent, now)) &&
        (saved.cardIds === undefined || Array.isArray(saved.cardIds) && saved.cardIds.every(function(id) { return typeof id === 'string'; }));
    });
}

function evaluate(input, memory, now) {
  if (!validMemory(memory, now)) memory = {disks:{}, limits:{}};
  var next = {disks:{}, limits:{}};
  var warnings = [];

  list(input.hosts).forEach(function(host) {
    if (host.always_on && !host.answering && stamp(host.last_seen, now) && now - host.last_seen >= 15 * minuteMs) {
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
      if (finite(drive.total) && drive.total < 64 * byteGB) return;
      if (!finite(drive.free) || drive.free < 0 || !finite(drive.total)) {
        if (saved) drives[driveKey] = saved;
      } else if (drive.free < (saved ? 60 : 50) * byteGB) {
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

  var savedKeys = Object.keys(memory.limits), readings = list(input.limits), hidden = list(input.hidden);
  var groups = Object.create(null);
  function sharesCard(key, reading) {
    return JSON.parse(key)[1] === reading.label && list(memory.limits[key].cardIds).some(function(id) {
      return list(reading.cardIds).indexOf(id) >= 0;
    });
  }
  readings.forEach(function(reading) {
    if (typeof reading.account !== 'string' || typeof reading.label !== 'string') return;
    var key = JSON.stringify([reading.account, reading.label]);
    var source = memory.limits[key] ? key : savedKeys.find(function(savedKey) { return sharesCard(savedKey, reading); }) || key;
    var group = groups[source];
    if (!group) groups[source] = {key:key, reading:reading, ids:list(reading.cardIds).slice()};
    else {
      list(reading.cardIds).forEach(function(id) { if (group.ids.indexOf(id) < 0) group.ids.push(id); });
      var freshness = Number(freshLimit(reading)) - Number(freshLimit(group.reading));
      var age = (reading.at || 0) - (group.reading.at || 0);
      if ((freshness || age || Number(key === source) - Number(group.key === source)) > 0) {
        group.key = key;
        group.reading = reading;
      }
    }
  });
  savedKeys.forEach(function(key) {
    if (groups[key] || readings.some(function(reading) { return sharesCard(key, reading); })) return;
    var ids = list(memory.limits[key].cardIds);
    if (ids.length && ids.every(function(id) { return hidden.indexOf(id) >= 0; })) return;
    groups[key] = {key:key, reading:null, ids:ids};
  });
  Object.keys(groups).forEach(function(source) {
    var group = groups[source], key = group.key, pair = JSON.parse(key);
    var saved = limitState(group.reading, memory.limits[source], now, input.longGap);
    if (!saved) return;
    var ids = group.ids.length ? group.ids : list(memory.limits[source] && memory.limits[source].cardIds);
    if (ids.length && (freshLimit(group.reading) || key !== source)) saved = Object.assign({}, saved, {cardIds:ids});
    if (!group.reading && group.ids.length && Array.isArray(input.cardIds) &&
        !group.ids.some(function(id) { return hidden.indexOf(id) < 0 && input.cardIds.indexOf(id) >= 0; })) {
      var elapsed = watchedElapsed(saved.absent, now, input.watching !== false);
      if (elapsed >= limitDelayMs) return;
      saved = Object.assign({}, saved, {absent:{elapsed:elapsed, checked:now}});
    } else if (saved.absent) {
      saved = Object.assign({}, saved);
      if (Array.isArray(input.cardIds)) delete saved.absent;
      else saved.absent = {elapsed:saved.absent.elapsed, checked:null};
    }
    next.limits[key] = saved;
    if (saved.shown) warnings.push({id:'limit:' + pair[0] + ':' + pair[1] + ':' + Math.round(saved.firstReset / hourMs) * hourMs,
      kind:'limit', subject:saved.subject, since:saved.since, full_at:saved.full, resets_at:saved.reset, percent:saved.percent});
  });

  warnings.sort(function(a, b) {
    return kindOrder[a.kind] - kindOrder[b.kind] || a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return {warnings:warnings.slice(0, 20), memory:next};
}

function freshLimit(limit) {
  return !!limit && limit.fresh !== false && stamp(limit.resets_at, Infinity) && percent(limit.percent);
}

function watchedElapsed(previous, now, continuous) {
  return previous ? previous.elapsed + (continuous && previous.checked !== null ? Math.max(0, now - previous.checked) : 0) : 0;
}

function limitState(limit, saved, now, longGap) {
  if (!freshLimit(limit)) {
    if (!saved || now >= saved.reset) return null;
    if (saved.pending && (longGap || saved.pending.checked !== null)) {
      return Object.assign({}, saved, {pending:{elapsed:longGap ? 0 : saved.pending.elapsed, checked:null}});
    }
    return saved;
  }

  var reset = limit.resets_at;
  if (now >= reset) return null;
  if (saved && reset - saved.reset > earlyMs) saved = null;
  var full = stamp(limit.full_at, reset) ? limit.full_at : null;
  var qualifies = limit.window_hours >= 24 && limit.percent >= 50 &&
    (limit.percent >= 100 || (full !== null && reset - full >= earlyMs));
  var shown = !!(saved && saved.shown);
  if (!shown && !qualifies) return null;
  var pending = null;
  if (qualifies !== shown) {
    var previous = saved && saved.pending;
    var elapsed = watchedElapsed(previous, now, true);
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
  stamp:stamp, hostWatchGapMs:hostWatchGapMs, longWatchGapMs:longWatchGapMs,
  advanceHostWatch:advanceHostWatch, hostLastSeen:hostLastSeen, evaluate:evaluate, line:line
};
