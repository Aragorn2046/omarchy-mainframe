// Validate and aggregate optional Jev snapshots without depending on the shell.
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function own(value, key) { return Object.prototype.hasOwnProperty.call(value, key); }
function keysAre(value, keys) {
  return object(value) && Object.keys(value).length === keys.length && keys.every(function(key) { return own(value, key); });
}
function nonnegative(value) { return typeof value === 'number' && isFinite(value) && value >= 0; }
function integer(value) { return nonnegative(value) && Math.floor(value) === value; }
function optionalNumber(value) { return value === null || nonnegative(value); }
var JEV_ERRORS = ['manifest_invalid','ledger_unsafe','ledger_unreadable','scan_failed','scan_timeout'];
var JEV_INCOMPLETE_REASONS = [null,'unreadable_lines','truncated','group_limit','overflow'];
function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  if (value.slice(0, 4) === '0000') return null;
  var date = new Date(value + 'T00:00:00Z');
  return isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date.getTime() : null;
}
function validRecord(record) {
  if (!object(record) || record.v !== 1 || typeof record.present !== 'boolean') return false;
  if (!record.present) return keysAre(record, ['v', 'present', 'status']) && record.status === 'absent';
  var fields = ['v','present','status','scanned_at','day_utc','month_utc','complete','monthly_cap_usd',
    'cap_source','month_to_date_usd','today','days','error'];
  // Older collectors may omit either optional field.
  if (own(record, 'skipped_lines')) fields.push('skipped_lines');
  if (own(record, 'incomplete_reason')) fields.push('incomplete_reason');
  if (!keysAre(record, fields) ||
      (own(record, 'skipped_lines') && !integer(record.skipped_lines)) ||
      (own(record, 'incomplete_reason') && JEV_INCOMPLETE_REASONS.indexOf(record.incomplete_reason) < 0) ||
      (record.skipped_lines > 0 && record.complete) ||
      ['ok','error','unconfigured'].indexOf(record.status) < 0 ||
      !integer(record.scanned_at) || dateValue(record.day_utc) === null ||
      typeof record.month_utc !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(record.month_utc) ||
      typeof record.complete !== 'boolean' || !optionalNumber(record.monthly_cap_usd) ||
      [null,'env','manifest','config','default'].indexOf(record.cap_source) < 0 ||
      !optionalNumber(record.month_to_date_usd) || !(record.error === null || JEV_ERRORS.indexOf(record.error) >= 0)) return false;
  if (record.today !== null && (!keysAre(record.today, ['decisions','provider_calls','cached','denied','cost_usd']) ||
      !integer(record.today.decisions) || !integer(record.today.provider_calls) || !integer(record.today.cached) ||
      !integer(record.today.denied) || !nonnegative(record.today.cost_usd))) return false;
  if (record.days !== null) {
    if (!Array.isArray(record.days) || record.days.length !== 7) return false;
    var end = dateValue(record.day_utc);
    for (var i = 0; i < 7; i++) {
      var day = record.days[i];
      if (!keysAre(day, ['date','decisions']) || !integer(day.decisions) || dateValue(day.date) !== end - (6 - i) * 86400000) return false;
    }
  }
  return true;
}
function entriesFor(localName, localJev, hosts, remoteJev, options) {
  var name = typeof localName === 'string' && localName ? localName : 'this machine';
  options = object(options) ? options : {};
  var localUnsupported = options.localLive && options.localLive.live && options.localLive.live.supported === false;
  var entries = localUnsupported ? [] : [{name:name, jev:localJev, last:options.localLast, receivedAt:options.localReceivedAt, connected:options.localOnline !== false,
    connectedAt:options.localConnectedAt}],
    remote = object(remoteJev) ? remoteJev : {}, sessions = options.sessions, last = options.last || {};
  (Array.isArray(hosts) ? hosts : []).forEach(function(host) {
    if (!object(host)) return;
    var report = own(remote, host.ssh) && object(remote[host.ssh]) ? remote[host.ssh] : null;
    var session = sessions && sessions[host.ssh];
    var live = options.remoteLive && options.remoteLive[host.ssh];
    if ((host.pending === true && !(session && session.activated)) || host.os === 'windows' ||
        (session && session.agentsSupported === false) || (live && live.live && live.live.supported === false)) return;
    var note = session && session.reachText || '';
    var connected = !sessions || !!(session && !note && (session.phase === 'connected' ||
      (session.phase === 'lingering' && session.samples > 0)));
    var current = report && (!sessions || (session && report.generation === session.generation));
    var previous = own(last, host.ssh) && object(last[host.ssh]) ? last[host.ssh] : null;
    var started = options.remoteConnectedAt && options.remoteConnectedAt[host.ssh];
    var candidate = {name:typeof host.name === 'string' && host.name ? host.name : 'unknown',
      jev:connected && current && own(report, 'jev') ? report.jev : undefined,
      last:note && current && validRecord(report.jev) ? report.jev : previous && own(previous, 'jev') ? previous.jev : undefined, receivedAt:report && report.at,
      connected:connected, note:note, slow:!!(session && session.reach === 'delayed'), connectedAt:started && session && started.generation === session.generation ? started.at : undefined};
    if (candidate.name.toLowerCase() !== name.toLowerCase()) { candidate.alias = host.ssh; entries.push(candidate); return; }
    if (localUnsupported) return;
    var existing = entries[0], a = validRecord(existing.jev), b = validRecord(candidate.jev);
    var aPresent = a && existing.jev.present, bPresent = b && candidate.jev.present;
    if ((!existing.connected && candidate.connected) || (existing.connected === candidate.connected &&
        ((!a && b) || (!a && !b && existing.jev == null && candidate.jev != null) || (!aPresent && bPresent) ||
        (aPresent && bPresent && candidate.jev.scanned_at > existing.jev.scanned_at)))) {
      candidate.name = name;
      entries[0] = candidate;
    }
  });
  return entries;
}
function retireRemote(live, last, ssh, generation) {
  var report = live && live[ssh];
  if (!report || report.generation !== generation) return {live:live, last:last};
  var nextLive = Object.assign({}, live), nextLast = Object.assign({}, last || {});
  nextLast[ssh] = report;
  delete nextLive[ssh];
  return {live:nextLive, last:nextLast};
}
function build(entries, now, everPresent, everAbsent) {
  var clock = now === undefined ? Date.now() : new Date(now).getTime();
  var today = new Date(clock).toISOString().slice(0, 10), month = today.slice(0, 7);
  var start = dateValue(today), days = [];
  for (var i = 6; i >= 0; i--) days.push({date:new Date(start - i * 86400000).toISOString().slice(0, 10), decisions:0});
  var result = {present:everPresent === true, hosts:[], month_usd:null, cap:null, capState:'unknown', percent:null, level:'',
    today:null, days:null, reporting:0, counted:0, scope:'0 OF 0 MACHINES', markers:[], incomplete:[], setup:[], stale:false, age_s:null,
    includesDefaultCaps:false, unverifiedCaps:[], allExplicitlyAbsent:false, clearPresence:false};
  var moneyTotal = 0, moneyCorrection = 0, capTotal = 0, capUnknown = false;
  var worstLevel = '';
  var moneySeen = false, todaySeen = false, daysSeen = false;
  var totals = {decisions:0, provider_calls:0, cached:0, denied:0};
  var overflows = [];
  function overflow(field) { if (overflows.indexOf(field) < 0) overflows.push(field); }
  function addFinite(total, value, field) {
    if (total === null) return null;
    var sum = total + value;
    if (!isFinite(sum)) { overflow(field); return null; }
    return sum;
  }
  function percentage(amount, cap, field) {
    var value = amount / cap * 100;
    if (!isFinite(value)) { overflow(field); return null; }
    return value;
  }
  function rounded(value) { var scaled = value * 1e9; return isFinite(scaled) ? Math.round(scaled) / 1e9 : value; }
  function stateWord(state) { return state === 'old' ? 'earlier day' : state === 'unconfigured' ? 'setup' : state; }
  function worse(a, b) { var order = {'':0, 'Warning':1, 'Critical':2}; return order[a] >= order[b] ? a : b; }
  function verifiedCap(record) { return record.monthly_cap_usd !== null && ['env','config','manifest'].indexOf(record.cap_source) >= 0; }
  (Array.isArray(entries) ? entries : []).forEach(function(entry) {
    if (!object(entry)) return;
    var name = typeof entry.name === 'string' && entry.name ? entry.name : 'this machine';
    var live = entry.jev, last = entry.last, connected = entry.connected !== false;
    if ((validRecord(live) && live.present) || (everPresent !== false && validRecord(last) && last.present)) result.present = true;
    var record = connected ? live : last;
    var valid = validRecord(record), state;
    // A late machine that reported no Jev still has none, so it stays out of the count.
    if (!connected && entry.note && valid && !record.present) state = 'absent';
    else if (!connected) state = entry.slow ? 'slow answer' : 'offline';
    else if (record === null || record === undefined) state = nonnegative(entry.connectedAt) && clock - entry.connectedAt >= 90000 ? 'absent' : 'waiting';
    else if (!valid) state = 'invalid';
    else if (!record.present) state = 'absent';
    else if (record.scanned_at * 1000 > clock + 300000 || record.day_utc > today) state = 'clock ahead';
    else if (record.status === 'error') state = 'error';
    else if (record.status === 'unconfigured') state = 'unconfigured';
    else if (clock - Math.min(record.scanned_at * 1000, nonnegative(entry.receivedAt) ? entry.receivedAt : Infinity) > 900000) state = 'stale';
    else if (record.day_utc !== today || record.month_utc !== month) state = 'old';
    else if (!record.complete) state = 'partial';
    else if (!record.today || !record.days || record.month_to_date_usd === null) state = 'invalid';
    else state = 'ok';
    var host = {name:name, state:state, month_usd:null, cap:null, cap_source:null, day_utc:null, month_utc:null,
      last_date:null, today_decisions:null, percent:null, level:'', error:null, skipped_lines:0, incomplete_reason:null, state_word:stateWord(state)};
    if (valid && record.present) {
      host.month_usd = record.month_to_date_usd;
      host.cap = record.monthly_cap_usd;
      host.cap_source = record.cap_source;
      host.day_utc = record.day_utc; host.month_utc = record.month_utc;
      host.last_date = record.month_utc !== month ? record.month_utc : record.day_utc;
      host.today_decisions = record.today ? record.today.decisions : null;
      host.error = record.error;
      host.skipped_lines = record.skipped_lines || 0;
      host.incomplete_reason = record.incomplete_reason || null;
      if (host.month_usd !== null && host.cap !== null && host.cap > 0) {
        host.percent = percentage(host.month_usd, host.cap, name + ' percentage');
        if (state === 'ok' || state === 'partial') host.level = host.percent === null || host.percent >= 95 ? 'Critical' : host.percent >= 80 ? 'Warning' : '';
      }
      if ((state === 'ok' || state === 'partial') && verifiedCap(record) && host.month_usd !== null && host.cap === 0) host.level = 'Critical';
    }
    result.hosts.push(host);
    if (state === 'absent') return;
    result.counted++;
    if (state !== 'ok') {
      var reasons = {unreadable_lines:host.skipped_lines + ' unreadable lines', truncated:'truncated',
        group_limit:'too many decisions', overflow:'overflow'};
      var word = state === 'partial' ? 'partial' + (reasons[host.incomplete_reason] ? ' (' + reasons[host.incomplete_reason] + ')' : '') : !connected && entry.note ? entry.note : stateWord(state);
      host.state_word = word;
      if (state === 'error' && host.error) word += ' · ' + host.error;
      result.markers.push({name:name, state:state, word:word});
      if (state === 'unconfigured') result.setup.push(name); else result.incomplete.push(name);
      if (state === 'stale') result.stale = true;
    }
    if ((state !== 'ok' && state !== 'partial') ||
        (!record.today && !record.days && record.month_to_date_usd === null)) return;
    result.reporting++;
    var received = nonnegative(entry.receivedAt) ? entry.receivedAt : Infinity;
    var age = Math.max(0, Math.floor((clock - Math.min(record.scanned_at * 1000, received)) / 1000));
    result.age_s = result.age_s === null ? age : Math.min(result.age_s, age);
    if (record.cap_source === 'default') { result.includesDefaultCaps = true; result.unverifiedCaps.push(name); }
    if (record.month_to_date_usd !== null) {
      moneySeen = true;
      if (moneyTotal !== null) {
        var value = record.month_to_date_usd - moneyCorrection, next = moneyTotal + value;
        if (!isFinite(value) || !isFinite(next)) { moneyTotal = null; overflow('month to date'); }
        else { moneyCorrection = (next - moneyTotal) - value; moneyTotal = next; }
      }
    }
    if (!verifiedCap(record)) capUnknown = true;
    else {
      capTotal = addFinite(capTotal, record.monthly_cap_usd, 'fleet cap');
      worstLevel = worse(worstLevel, host.level);
      if (host.month_usd !== null && host.month_usd >= host.cap)
        result.markers.push({name:'', state:'at cap', word:name + ' at cap'});
    }
    if (record.today) {
      todaySeen = true;
      ['decisions','provider_calls','cached','denied'].forEach(function(key) {
        totals[key] = addFinite(totals[key], record.today[key], 'today ' + key.replace('_', ' '));
      });
    }
    if (record.days) {
      daysSeen = true;
      record.days.forEach(function(day, index) {
        days[index].decisions = addFinite(days[index].decisions, day.decisions, 'decisions on ' + day.date);
      });
    }
  });
  if (result.reporting) {
    result.month_usd = moneySeen && moneyTotal !== null ? rounded(moneyTotal) : null;
    // The card cannot render individual unknown counts or bars, so hide the affected group.
    result.today = todaySeen && Object.keys(totals).every(function(key) { return totals[key] !== null; }) ? totals : null;
    days.forEach(function(day) {
      // The card multiplies each count by its 25-pixel chart height before dividing by the peak.
      if (day.decisions !== null && !isFinite(day.decisions * 25)) { day.decisions = null; overflow('decisions on ' + day.date); }
    });
    result.days = daysSeen && days.every(function(day) { return day.decisions !== null; }) ? days : null;
    if (!capUnknown && capTotal !== null) { result.cap = rounded(capTotal); result.capState = 'ok'; }
    if (result.month_usd !== null && result.cap !== null && result.cap > 0) {
      result.percent = percentage(result.month_usd, result.cap, 'fleet percentage');
      result.level = result.percent === null || result.percent >= 95 ? 'Critical' : result.percent >= 80 ? 'Warning' : '';
    }
    result.level = worse(result.level, worstLevel);
  }
  if (overflows.length) result.markers.push({name:'', state:'overflow', word:'overflow: ' + overflows.join(', ')});
  if (result.unverifiedCaps.length) result.markers.push({name:'', state:'cap unverified', word:'cap unverified on ' + result.unverifiedCaps.join(', ')});
  result.allExplicitlyAbsent = Array.isArray(entries) && entries.length > 0 && entries.every(function(entry) {
    return object(entry) && entry.connected !== false && validRecord(entry.jev) && !entry.jev.present;
  });
  var explicitAbsence = everAbsent === true || (Array.isArray(entries) && entries.some(function(entry) {
    return object(entry) && entry.connected !== false && validRecord(entry.jev) && !entry.jev.present;
  }));
  result.clearPresence = explicitAbsence && Array.isArray(entries) && entries.length > 0 &&
    result.hosts.length === entries.length && result.hosts.every(function(host) { return host.state === 'absent'; });
  if (result.clearPresence) result.present = false;
  result.scope = result.counted && result.reporting === result.counted ? 'ALL MACHINES' : result.reporting + ' OF ' + result.counted + ' MACHINES';
  if (result.hosts.some(function(host) { return host.state === 'partial'; })) result.scope += ' · PARTIAL';
  return result;
}
function money(value) {
  if (!nonnegative(value)) return '—';
  if (value > 0 && value < 0.005) return '<$0.01';
  return '$' + value.toFixed(2);
}
function units(value) {
  var number = nonnegative(value) ? value : 0, suffix = ['', 'K', 'M', 'B', 'T'], index = 0;
  while (number >= 1000 && index < suffix.length - 1) { number /= 1000; index++; }
  return (index ? Math.round(number * 10) / 10 : Math.round(number)) + suffix[index];
}
if (typeof module !== 'undefined' && module.exports) module.exports = {validRecord:validRecord, entriesFor:entriesFor, retireRemote:retireRemote, build:build, money:money, units:units};
