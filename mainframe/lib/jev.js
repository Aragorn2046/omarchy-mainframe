// Validate and aggregate optional Jev snapshots without depending on the shell.
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function own(value, key) { return Object.prototype.hasOwnProperty.call(value, key); }
function keysAre(value, keys) {
  return object(value) && Object.keys(value).length === keys.length && keys.every(function(key) { return own(value, key); });
}
function nonnegative(value) { return typeof value === 'number' && isFinite(value) && value >= 0; }
function integer(value) { return nonnegative(value) && Math.floor(value) === value; }
function optionalNumber(value) { return value === null || nonnegative(value); }
function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  var date = new Date(value + 'T00:00:00Z');
  return isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date.getTime() : null;
}
function validRecord(record) {
  if (!object(record) || record.v !== 1 || typeof record.present !== 'boolean') return false;
  if (!record.present) return keysAre(record, ['v', 'present', 'status']) && record.status === 'absent';
  var fields = ['v','present','status','scanned_at','day_utc','month_utc','complete','monthly_cap_usd',
    'cap_source','month_to_date_usd','today','days','error'];
  if (!keysAre(record, fields) || ['ok','error','unconfigured'].indexOf(record.status) < 0 ||
      !integer(record.scanned_at) || dateValue(record.day_utc) === null ||
      typeof record.month_utc !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(record.month_utc) ||
      typeof record.complete !== 'boolean' || !optionalNumber(record.monthly_cap_usd) ||
      [null,'env','manifest','config','default'].indexOf(record.cap_source) < 0 ||
      !optionalNumber(record.month_to_date_usd) || !(record.error === null || typeof record.error === 'string')) return false;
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
function entriesFor(localName, localJev, hosts, remoteJev) {
  var name = typeof localName === 'string' && localName ? localName : 'this machine';
  var entries = [{name:name, jev:localJev}], remote = object(remoteJev) ? remoteJev : {};
  (Array.isArray(hosts) ? hosts : []).forEach(function(host) {
    if (!object(host)) return;
    var report = own(remote, host.ssh) && object(remote[host.ssh]) ? remote[host.ssh] : null;
    var candidate = {name:typeof host.name === 'string' && host.name ? host.name : 'unknown',
      jev:report && own(report, 'jev') ? report.jev : undefined,
      reported:!!(report && own(report, 'jev'))};
    if (candidate.name.toLowerCase() !== name.toLowerCase()) { entries.push(candidate); return; }
    var current = entries[0], a = validRecord(current.jev), b = validRecord(candidate.jev);
    var aPresent = a && current.jev.present, bPresent = b && candidate.jev.present;
    if ((!a && b) || (!a && !b && current.jev == null && candidate.reported) || (!aPresent && bPresent) ||
        (aPresent && bPresent && candidate.jev.scanned_at > current.jev.scanned_at)) {
      candidate.name = name;
      entries[0] = candidate;
    }
  });
  return entries;
}
function build(entries, now) {
  var clock = now === undefined ? Date.now() : new Date(now).getTime();
  var today = new Date(clock).toISOString().slice(0, 10), month = today.slice(0, 7);
  var start = dateValue(today), days = [];
  for (var i = 6; i >= 0; i--) days.push({date:new Date(start - i * 86400000).toISOString().slice(0, 10), decisions:0});
  var result = {present:false, hosts:[], month_usd:0, cap:null, capState:'unknown', percent:null, level:'',
    today:{decisions:0, provider_calls:0, cached:0, denied:0}, days:days, reporting:0, incomplete:[], setup:[], stale:false, age_s:null};
  var caps = [], moneyTotal = 0, moneyCorrection = 0;
  function mark(list, name) { if (list.indexOf(name) < 0) list.push(name); }
  (Array.isArray(entries) ? entries : []).forEach(function(entry) {
    if (!object(entry)) return;
    var name = typeof entry.name === 'string' && entry.name ? entry.name : 'this machine', record = entry.jev;
    if (!validRecord(record)) {
      var exists = entry.reported === true || (record !== null && record !== undefined);
      result.hosts.push({name:name, state:'missing', month_usd:null, cap:null, today_decisions:null});
      if (exists) mark(result.incomplete, name);
      return;
    }
    if (!record.present) return;
    result.present = true;
    var age = Math.max(0, Math.floor(clock / 1000 - record.scanned_at)), stale = clock - record.scanned_at * 1000 > 900000;
    result.age_s = result.age_s === null ? age : Math.max(result.age_s, age);
    if (stale) result.stale = true;
    var host = {name:name, state:record.status, month_usd:null, cap:record.monthly_cap_usd, today_decisions:null};
    result.hosts.push(host);
    if (record.status === 'unconfigured') { mark(result.setup, name); return; }
    if (record.status === 'error') { mark(result.incomplete, name); return; }
    var sameDay = record.day_utc === today, sameMonth = record.month_utc === month;
    var incomplete = !record.complete || stale || !sameDay || !record.today || !record.days || (sameMonth && record.month_to_date_usd === null);
    host.state = stale ? 'stale' : incomplete ? 'incomplete' : 'ok';
    if (incomplete) mark(result.incomplete, name);
    if (record.monthly_cap_usd !== null) caps.push(record.monthly_cap_usd);
    if (sameMonth && record.month_to_date_usd !== null) {
      host.month_usd = record.month_to_date_usd;
      var value = record.month_to_date_usd - moneyCorrection, next = moneyTotal + value;
      moneyCorrection = (next - moneyTotal) - value; moneyTotal = next;
    }
    if (!sameDay) return;
    if (record.today || record.days) result.reporting++;
    if (record.today) {
      host.today_decisions = record.today.decisions;
      ['decisions','provider_calls','cached','denied'].forEach(function(key) { result.today[key] += record.today[key]; });
    }
    if (record.days) record.days.forEach(function(day, index) { result.days[index].decisions += day.decisions; });
  });
  var scaledMoney = moneyTotal * 1e9;
  result.month_usd = isFinite(scaledMoney) ? Math.round(scaledMoney) / 1e9 : moneyTotal;
  if (caps.length) {
    if (Math.max.apply(null, caps) - Math.min.apply(null, caps) <= 1e-9) { result.cap = caps[0]; result.capState = 'ok'; }
    else result.capState = 'differ';
  }
  if (result.cap !== null && result.cap > 0) {
    result.percent = result.month_usd / result.cap * 100;
    result.level = result.percent >= 95 ? 'Critical' : result.percent >= 80 ? 'Warning' : '';
  }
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
if (typeof module !== 'undefined' && module.exports) module.exports = {validRecord:validRecord, entriesFor:entriesFor, build:build, money:money, units:units};
