// The saved arrangement of a list: {order: [ids], hidden: [ids], expanded: [ids]}.
// An item is an ID or an object with `id`. An item that stands for more reports also has `ids`.
var maxIds = 200, maxIdLength = 128;
function idList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(function(id, index) {
    return typeof id === 'string' && id.length > 0 && id.length <= maxIdLength && !/[\x00-\x1f\x7f]/.test(id) && value.indexOf(id) === index;
  }).slice(0, maxIds);
}
function clean(value) {
  var saved = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {order:idList(saved.order), hidden:idList(saved.hidden), expanded:idList(saved.expanded)};
}
function itemIds(item, idOf) {
  var ids = idOf ? idOf(item) : typeof item === 'string' ? item : item.ids && item.ids.length ? item.ids : item.id;
  return Array.isArray(ids) ? ids : [ids];
}
function apply(items, saved, idOf) {
  var order = clean(saved).order;
  function rank(item) {
    var ranks = itemIds(item, idOf).map(function(id) { return order.indexOf(id); }).filter(function(i) { return i >= 0; });
    return ranks.length ? Math.min.apply(null, ranks) : -1;
  }
  var entries = items.map(function(item, index) { return {item:item, index:index, rank:rank(item)}; });
  var result = entries.filter(function(entry) { return entry.rank >= 0; }).sort(function(a, b) { return a.rank - b.rank || a.index - b.index; });
  if (!result.length) return items.slice();
  // A new item follows its usual predecessor. New items at the start go before their first known successor.
  entries.forEach(function(entry, index) {
    if (entry.rank >= 0) return;
    if (index > 0) result.splice(result.indexOf(entries[index - 1]) + 1, 0, entry);
    else result.splice(result.indexOf(entries.filter(function(other) { return other.rank >= 0; })[0]), 0, entry);
  });
  return result.map(function(entry) { return entry.item; });
}
// An item is hidden only when every report on it is hidden, so a visible report never disappears into a hidden card.
function isHidden(item, saved, idOf) {
  var hidden = clean(saved).hidden, ids = itemIds(item, idOf);
  return ids.every(function(id) { return hidden.indexOf(id) >= 0; });
}
function visible(items, saved, idOf) {
  return apply(items, saved, idOf).filter(function(item) { return !isHidden(item, saved, idOf); });
}
function allIds(items) {
  return idList(items.reduce(function(ids, item) { return ids.concat(itemIds(item)); }, []));
}
// Present items win when the list is full; the last absent IDs go first.
function limit(ids, present) {
  for (var i = ids.length - 1; i >= 0 && ids.length > maxIds; i--) if (present.indexOf(ids[i]) < 0) ids.splice(i, 1);
  return ids.slice(0, maxIds);
}
function find(items, id) {
  for (var i = 0; i < items.length; i++) if (itemIds(items[i]).indexOf(id) >= 0) return i;
  return -1;
}
// Cards with the same ID can't be told apart, so they are one row that moves and hides all of them.
function group(items) {
  var rows = [];
  items.forEach(function(item) {
    var index = find(rows, item.id), row = rows[index];
    if (!row) { rows.push(item); return; }
    var count = (row.count || 1) + 1, first = row.first || row;
    rows[index] = Object.assign({}, first, {ids:idList(itemIds(row).concat(itemIds(item))), first:first, count:count, name:first.name + ' (' + count + ' cards)'});
  });
  return rows;
}
function firstRank(order, item) {
  var ids = itemIds(item);
  return order.findIndex(function(id) { return ids.indexOf(id) >= 0; });
}
function completeOrder(order, shown) {
  order = order.slice();
  shown.forEach(function(item, index) {
    if (firstRank(order, item) >= 0) return;
    var at = index > 0 ? firstRank(order, shown[index - 1]) + 1 : -1;
    if (index > 0) while (itemIds(shown[index - 1]).indexOf(order[at]) >= 0) at++;
    else {
      var next = shown.filter(function(other) { return firstRank(order, other) >= 0; })[0];
      at = next ? firstRank(order, next) : order.length;
    }
    order.splice.apply(order, [at, 0].concat(idList(itemIds(item))));
  });
  return order;
}
function move(saved, items, id, delta) {
  var next = clean(saved), shown = apply(items, next), from = find(shown, id);
  if (from < 0) return next;
  var to = Math.max(0, Math.min(shown.length - 1, from + delta));
  if (to === from) return next;
  var ids = idList(itemIds(shown[from]));
  var order = completeOrder(next.order, shown).filter(function(other) { return ids.indexOf(other) < 0; });
  order.splice.apply(order, [firstRank(order, shown[to]) + (to > from ? 1 : 0), 0].concat(ids));
  next.order = limit(order, allIds(shown));
  return next;
}
function setListed(key, saved, items, id, listed) {
  var next = clean(saved), index = find(items, id);
  if (index < 0) return next;
  var ids = idList(itemIds(items[index]));
  var kept = next[key].filter(function(other) { return ids.indexOf(other) < 0; });
  next[key] = listed ? limit(kept.concat(ids), allIds(items)) : kept;
  return next;
}
function setHidden(saved, items, id, hidden) { return setListed('hidden', saved, items, id, hidden); }
function setExpanded(saved, items, id, expanded) { return setListed('expanded', saved, items, id, expanded); }
// One open report keeps a grouped item open, so the list stays open when the grouping changes.
function isExpanded(item, saved, idOf) {
  var expanded = clean(saved).expanded;
  return itemIds(item, idOf).some(function(id) { return expanded.indexOf(id) >= 0; });
}
function reset(saved) { return {order:[], hidden:[], expanded:clean(saved).expanded}; }
var api = {clean:clean, apply:apply, visible:visible, isHidden:isHidden, group:group, find:find, move:move, setHidden:setHidden, isExpanded:isExpanded, setExpanded:setExpanded, reset:reset};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
