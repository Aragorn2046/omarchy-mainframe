var warningWhen;
if (typeof module !== 'undefined' && module.exports) warningWhen = require('./forecast.js').when;
else { Qt.include('forecast.js'); warningWhen = forecastWhen; }

var hostWatchMs = 15 * 60000;
var hourMs = 3600000;
var byteGB = 1e9;

function limitId(limit) { return 'limit:' + JSON.stringify([limit.account, limit.raw_label, limit.label]); }

function limitText(label) {
  var window = typeof label === 'string' ? label.trim() : '';
  if (!window) return 'limit';
  return /\b(limit|credits|quota|usage)$/i.test(window) ? window : window + ' limit';
}

function windowText(label) {
  var window = typeof label === 'string' ? label.trim().replace(/\s*(?:\([^()]*\)|\[[^\[\]]*\])$/, '').trim() : '';
  if (/^(weekly|daily|monthly)$/i.test(window)) window = window.toLowerCase();
  return limitText(window);
}

function current(input, shown, now) {
  if (!Number.isFinite(now)) return [];
  var shownIds = new Set(shown.map(function(row) { return row.id; }));
  var machines = [], drives = [];

  (input.hosts || []).forEach(function(host) {
    if (Number.isFinite(host.watched_since) && Number.isFinite(host.silent_since) && now - host.watched_since >= hostWatchMs) {
      machines.push({id:'host:' + host.id, kind:'host', host:host.id, subject:host.name, since:host.silent_since});
    }
    (host.drives || []).forEach(function(drive) {
      if (!drive || typeof drive.label !== 'string' || !drive.label) return;
      var id = 'disk:' + host.id + ':' + drive.label;
      if (Number.isFinite(drive.total) && drive.total >= 64 * byteGB &&
          Number.isFinite(drive.free) && drive.free >= 0 && drive.free < (shownIds.has(id) ? 60 : 50) * byteGB) {
        drives.push({id:id, kind:'disk', host:host.id, subject:host.name, drive:drive.label, free:Math.floor(drive.free / byteGB) * byteGB});
      }
    });
  });

  var rows = machines.concat(drives).slice(0, 20);
  var longLimits = (input.limits || []).filter(function(limit) {
    return Number.isFinite(limit.window_hours) && limit.window_hours >= 24;
  });
  var limits = longLimits.filter(function(limit) {
    return limit.fresh === true && Number.isFinite(limit.resets_at) && now < limit.resets_at &&
      Number.isFinite(limit.percent) && limit.percent >= 50 &&
      (limit.full_at === null || Number.isFinite(limit.full_at)) &&
      (limit.percent >= 100 || (limit.full_at !== null &&
        limit.resets_at - limit.full_at >= (shownIds.has(limitId(limit)) ? 6 : 12) * hourMs));
  }).slice(0, 20 - rows.length);
  return rows.concat(limits.map(function(limit) {
    var window = windowText(limit.label);
    var shared = longLimits.filter(function(other) {
      return other !== limit && other.account === limit.account && windowText(other.label) === window;
    });
    if (shared.length) {
      window = limitText(limit.label);
      if (limit.raw_label && shared.some(function(other) { return limitText(other.label) === window; })) {
        window = limitText(limit.raw_label);
      }
    }
    return {id:limitId(limit), kind:'limit', account:limit.card, subject:limit.name, window:window,
      full_at:limit.full_at, resets_at:limit.resets_at, percent:limit.percent};
  }));
}

function line(warning, now) {
  if (warning.kind === 'host') {
    return {title:warning.subject + ' does not answer',
      detail:'No answer since ' + warningWhen(warning.since, now) + '. This machine should always be on.', open:'Open machine'};
  }
  if (warning.kind === 'disk') {
    return {title:warning.subject + ' is low on disk space',
      detail:Math.floor(warning.free / byteGB) + ' GB free on ' + warning.drive + '.', open:'Open machine'};
  }
  var limit = warning.subject + ': ' + warning.window;
  var reset = 'It resets ' + warningWhen(warning.resets_at, now) + '.';
  if (warning.percent >= 100) return {title:limit + ' is used up', detail:reset, open:'Show usage'};

  var detail = Math.floor(warning.percent) + '% used. ';
  if (warning.full_at === null) detail += reset;
  else {
    var hours = Math.floor((warning.resets_at - warning.full_at) / hourMs);
    var days = Math.floor(hours / 24);
    var duration = hours >= 48 ? days + ' days' : hours + (hours === 1 ? ' hour' : ' hours');
    detail += 'At this pace it is full ' + warningWhen(warning.full_at, now) + ', ' + duration + ' before it resets.';
  }
  return {title:limit + ' runs out early', detail:detail, open:'Show usage'};
}

if (typeof module !== 'undefined' && module.exports) module.exports = {current:current, line:line, windowText:windowText, hostWatchMs:hostWatchMs};
