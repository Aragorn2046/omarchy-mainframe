function cue(used, total) {
  var fraction = Number(total) > 0 ? Math.max(0, Math.min(1, Number(used) / Number(total))) : 0;
  return {fraction:fraction, label:fraction >= 0.95 ? 'Critical' : fraction >= 0.85 ? 'Warning' : '', symbol:fraction >= 0.95 ? '!!' : fraction >= 0.85 ? '!' : ''};
}
function rowLabel(row) { return String(row.label || row.mount || row.device || ''); }
function cardNeed(drives, wide) {
  return Math.max(134, 51 + (wide ? 0 : 90) + 20 * Math.max(1, drives) - 4);
}
function cardHeights(available, needs, spacing) {
  var remaining = Math.max(0, available - Math.max(0, needs.length - 1) * spacing);
  var result = needs.slice(), pending = needs.map(function(_, i) { return i; });
  while (pending.length) {
    var share = remaining / pending.length;
    var fixed = pending.filter(function(i) { return needs[i] > share; });
    if (!fixed.length) {
      pending.forEach(function(i) { result[i] = share; });
      break;
    }
    fixed.forEach(function(i) { remaining -= needs[i]; });
    pending = pending.filter(function(i) { return fixed.indexOf(i) < 0; });
  }
  return result;
}
var api = {cue:cue, rowLabel:rowLabel, cardNeed:cardNeed, cardHeights:cardHeights};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
