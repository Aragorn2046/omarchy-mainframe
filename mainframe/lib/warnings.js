var warningWhen;
if (typeof module !== 'undefined' && module.exports) warningWhen = require('./forecast.js').when;
else { Qt.include('forecast.js'); warningWhen = forecastWhen; }

var hostWatchMs = 15 * 60000;
var hourMs = 3600000;
var byteGB = 1e9;

function limitId(limit) { return 'limit:' + JSON.stringify([limit.account, limit.raw_label, limit.label]); }

function current(input, shown, now) {
  if (!Number.isFinite(now)) return [];
  var shownIds = new Set(shown.map(function(row) { return row.id; }));
  var machines = [], drives = [];

  (input.hosts || []).forEach(function(host) {
    if (Number.isFinite(host.watched_since) && Number.isFinite(host.silent_since) && now - host.watched_since >= hostWatchMs) {
      machines.push({id:'host:' + host.id, kind:'host', subject:host.name, since:host.silent_since});
    }
    (host.drives || []).forEach(function(drive) {
      if (!drive || typeof drive.label !== 'string' || !drive.label) return;
      var id = 'disk:' + host.id + ':' + drive.label;
      if (Number.isFinite(drive.total) && drive.total >= 64 * byteGB &&
          Number.isFinite(drive.free) && drive.free >= 0 && drive.free < (shownIds.has(id) ? 60 : 50) * byteGB) {
        drives.push({id:id, kind:'disk', subject:host.name, drive:drive.label, free:Math.floor(drive.free / byteGB) * byteGB});
      }
    });
  });

  var rows = machines.concat(drives).slice(0, 20);
  var longLimits = (input.limits || []).filter(function(limit) {
    return Number.isFinite(limit.window_hours) && limit.window_hours >= 24;
  });
  var limits = longLimits.filter(function(limit) {
    return limit.fresh === true && Number.isFinite(limit.resets_at) && now < limit.resets_at &&
      Number.isFinite(limit.percent) && limit.percent >= 50 && limit.percent <= 100 &&
      (limit.full_at === null || Number.isFinite(limit.full_at)) &&
      (limit.percent === 100 || (limit.full_at !== null &&
        limit.resets_at - limit.full_at >= (shownIds.has(limitId(limit)) ? 6 : 12) * hourMs));
  }).slice(0, 20 - rows.length);
  return rows.concat(limits.map(function(limit) {
    var shared = longLimits.some(function(other) { return other !== limit && other.account === limit.account; });
    var label = longLimits.some(function(other) { return other !== limit && other.account === limit.account && other.label === limit.label; }) ? limit.raw_label : limit.label;
    return {id:limitId(limit), kind:'limit', subject:limit.name + (shared ? ' · ' + label : ''),
      full_at:limit.full_at, resets_at:limit.resets_at, percent:limit.percent};
  }));
}

function line(warning, now) {
  if (warning.kind === 'host') {
    return {text:'does not answer', since:'since ' + warningWhen(warning.since, now).replace(/^today /, '')};
  }
  if (warning.kind === 'disk') return {text:Math.floor(warning.free / byteGB) + ' GB free on ' + warning.drive, since:''};
  if (warning.percent >= 100) return {text:'is full until ' + warningWhen(warning.resets_at, now), since:''};
  if (warning.full_at === null) return {text:'needs attention', since:''};
  var hours = Math.floor((warning.resets_at - warning.full_at) / hourMs);
  var days = Math.floor(hours / 24);
  var duration = hours >= 48 ? days + ' days' : hours + (hours === 1 ? ' hour' : ' hours');
  return {text:'runs out ' + warningWhen(warning.full_at, now) + ', ' + duration + ' before its reset', since:''};
}

if (typeof module !== 'undefined' && module.exports) module.exports = {current:current, line:line, hostWatchMs:hostWatchMs};
