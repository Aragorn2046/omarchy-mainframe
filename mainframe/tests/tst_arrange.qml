import QtQuick
import QtTest
import ".."
import "../lib/agents.js" as Agents
import "../lib/arrange.js" as Arrange

TestCase {
  id: testCase
  name: "Arrange"
  width: 1280; height: 800; visible: true; when: windowShown
  readonly property var none: ({order:[], hidden:[], expanded:[]})
  property int requested: 0
  property int closed: 0
  property string stored: ''
  Text { id: headingSize; textFormat: Text.PlainText; visible: false; text: 'AGENT USAGE'; font.family: 'monospace'; font.pixelSize: 12 }
  AgentsView {
    id: view
    anchors.fill: parent
    ink: "white"; mutedInk: "gray"; accent: "blue"; warning: "yellow"; critical: "red"; cardColor: "black"; borderColor: "gray"; track: "gray"
    onArrangeRequested: testCase.requested++
    onSaveArrangement: function(saved) { testCase.stored = JSON.stringify(saved); arrangement = JSON.parse(testCase.stored) }
  }
  property var pageItems: []
  property var panelArrangement: none
  readonly property var panel: loader.item
  Loader {
    id: loader
    anchors.fill: parent; active: false
    sourceComponent: ArrangePanel {
      items: testCase.pageItems; arrangement: testCase.panelArrangement
      onChanged: function(saved) { testCase.panelArrangement = saved }
      onClose: testCase.closed++
    }
  }
  function init() {
    testCase.width = 1280; requested = 0; closed = 0; stored = ''
    view.fleetLiveAgents = {total:0, reporting:0, hostsTotal:0, hosts:[], accounts:[]}
    view.flick.contentY = 0
    view.arrangement = none
    view.rows = [{name:'Alpha', provider:'claude'}, {name:'Beta', provider:'claude'}, {name:'Gamma', provider:'codex'}, {name:'Delta', provider:'grok'}]
    view.valueData = {totals:{today:12,seven:65,thirty:240}, providers:{claude:{today:12},codex:{}}, hosts:[], unpriced:[], unpricedTokens:{}, partial:false, excluded:0}
    loader.active = false; panelArrangement = none
    pageItems = ['a', 'b', 'c', 'd', 'e'].map(function(id) { return {id:id, name:'Card ' + id, subtitle:'Provider'} })
    settle()
  }
  function cardId(name) { return view.arrangeItems.filter(function(item) { return item.name === name })[0].id }
  function settle() {
    waitForRendering(view, 200)
    tryVerify(function() { return findChild(view, 'agents-cards-repeater').count === view.arranged.cards.length && view.checkLayout() === 0 })
  }
  function geometry() {
    var result = [], cards = findChild(view, 'agents-cards-repeater'), live = findChild(view, 'agents-live-card')
    if (live.visible) result.push(['live', live.x, live.y, live.width, live.height])
    for (var i = 0; i < cards.count; i++) {
      var card = cards.itemAt(i)
      if (card.showHeading) result.push([card.headingItem.text, card.x, card.y + card.headingItem.y])
      result.push([card.modelData.name, card.x, card.y, card.width, card.height])
    }
    var value = findChild(view, 'agents-value-card')
    result.push([value.x, value.y, value.width, value.height, view.flick.y, view.flick.contentHeight])
    return JSON.stringify(result)
  }
  function names() { return JSON.parse(geometry()).slice(0, -1).map(function(row) { return row[0] }).join(' ') }
  function test_empty_arrangement_keeps_default_geometry() {
    compare(view.arranged.cards.map(function(item) { return item.name }), ['Alpha', 'Beta', 'Gamma', 'Delta'])
    compare(view.arranged.upperCount, 3)
    compare(names(), 'live Anthropic Alpha Beta OpenAI Gamma xAI Delta')
    verify(!findChild(view, 'agents-hidden-line').visible)
    var before = geometry()
    compare(view.flick.y, headingSize.implicitHeight + 10)
    var damaged = [null, undefined, 7, 'x', {order:'x', hidden:4}, {order:['account:gone'], hidden:['account:gone']}]
    for (var i = 0; i < damaged.length; i++) {
      view.arrangement = damaged[i]; settle()
      compare(geometry(), before)
    }
    view.arrangement = {order:[cardId('Delta')], hidden:['live']}; settle()
    verify(geometry() !== before)
    view.arrangement = none; settle()
    compare(geometry(), before)
  }
  function test_saved_order_moves_cards_and_headings() {
    view.arrangement = {order:[cardId('Delta'), cardId('Alpha'), cardId('Gamma'), 'live', cardId('Beta')], hidden:[]}
    settle()
    compare(names(), 'live Anthropic Alpha OpenAI Gamma Anthropic Beta xAI Delta')
    compare(view.arranged.upperCount, 3)
    var live = findChild(view, 'agents-live-card')
    var widths = [340, 412, 800, 1280, 1800]
    for (var i = 0; i < widths.length; i++) {
      testCase.width = widths[i]; settle()
      verify(live.y > card('Beta').y + card('Beta').height)
      verify(live.y + live.height < card('Delta').y)
    }
    view.arrangement = Arrange.move(view.arrangement, view.arrangeItems, 'live', 1); settle()
    verify(live.y > card('Delta').y + card('Delta').height)
    compare(findChild(view, 'agents-value-card').y, live.y + live.height + 10)
  }
  function test_hidden_cards_leave_a_line_and_keep_totals() {
    var line = findChild(view, 'agents-hidden-line'), totals = findChild(view, 'agents-value-totals-repeater')
    var total = findChild(totals.itemAt(0), 'agents-value-total').text
    view.arrangement = {order:[], hidden:[cardId('Alpha')]}; settle()
    compare(line.text, '1 card hidden')
    view.arrangement = {order:[], hidden:[cardId('Alpha'), 'live', 'account:away']}; settle()
    compare(names(), 'Anthropic Beta OpenAI Gamma xAI Delta')
    compare(line.text, '2 cards hidden')
    verify(line.visible)
    compare(findChild(totals.itemAt(0), 'agents-value-total').text, total)
    verify(view.flick.contentHeight >= line.mapToItem(view.flick.contentItem, 0, line.height).y)
    line.clicked(); compare(requested, 1)
    mouseClick(findChild(view, 'agents-arrange')); compare(requested, 2)
    view.arrangement = {order:[], hidden:view.arrangeItems.map(function(item) { return item.id })}; settle()
    verify(!findChild(view, 'agents-empty').visible)
    compare(line.text, '5 cards hidden')
  }
  function test_folded_note_survives_a_hidden_card() {
    var now = Date.now(), reset = new Date(now + 86400000).toISOString()
    function record(id, extra) {
      return Agents.parse(JSON.stringify(Object.assign({id:id, name:'Grok ' + id, provider:'grok', updatedAt:new Date(now).toISOString(), limitsFetchedAt:now - 1000,
        limits:[{label:'Weekly', percent:30, resetsAt:reset}]}, extra)), id, now)
    }
    view.rows = [record('main', {limits:[{label:'Weekly', percent:30, resetsAt:reset}, {label:'Other', percent:30, resetsAt:reset}]}), record('quiet', {}), record('busy', {todayPrompts:3})]
    settle()
    compare(names(), 'live xAI Grok busy Grok main')
    view.arrangement = Arrange.setHidden(none, view.arrangeItems, cardId('Grok main'), true); settle()
    compare(view.arrangement.hidden.length, 2)
    compare(names(), 'live xAI Grok busy')
    var card = findChild(view, 'agents-cards-repeater').itemAt(0)
    compare(findChild(card, 'agents-meter-folded').text, 'Weekly: same meter as Grok main (hidden card)')
    view.arrangement = Arrange.move(none, view.arrangeItems, cardId('Grok main'), -2); settle()
    compare(view.arranged.cards[0].card.alsoReportedAs[0].name, 'Grok quiet')
  }
  function test_folded_note_uses_the_card_not_its_name() {
    view.rows = [{id:'one', name:'Same', provider:'claude'}, {id:'two', name:'Folded', provider:'claude', meterFoldedInto:'Same', meterFoldedIntoId:'', meterFoldedLabels:['Weekly']},
                 {id:'three', name:'Same', provider:'codex'}]
    settle()
    var sames = view.arrangeItems.filter(function(item) { return /^Same/.test(item.name) })
    compare(sames.length, 2)
    var folded = JSON.parse(JSON.stringify(view.rows)); folded[1].meterFoldedIntoId = sames[0].id; view.rows = folded; settle()
    function note() { return findChild(card('Folded'), 'agents-meter-folded').text.split('(')[1] }
    view.arrangement = Arrange.setHidden(none, view.arrangeItems, sames[1].id, true); settle()
    compare(note(), 'shown there)')
    view.arrangement = Arrange.setHidden(none, view.arrangeItems, sames[0].id, true); settle()
    compare(note(), 'hidden card)')
  }

  function modelRows(count, value) {
    return ['Alpha', 'Beta', 'Gamma'].map(function(name) {
      var models = []
      for (var i = 0; i < count; i++) models.push({name:'model-' + i, input:value, output:1, cache:2})
      return {name:name, provider:name === 'Gamma' ? 'codex' : 'claude', models:models}
    })
  }
  function card(name) {
    var cards = findChild(view, 'agents-cards-repeater')
    for (var i = 0; i < cards.count; i++)
      if (cards.itemAt(i).modelData.name === name) return cards.itemAt(i)
    return null
  }
  function header(name) { return findChild(card(name), 'agents-models-header') }
  function modelCount(name) { return findChild(card(name), 'agents-models-repeater').count }
  function rowsFit() {
    settle()
    var cards = ['Alpha', 'Beta', 'Gamma'].map(card)
    cards.forEach(function(item) {
      var row = cards.filter(function(other) { return item.y === other.y })
      compare(item.height, Math.max.apply(null, row.map(function(other) { return other.contentHeight })))
    })
    compare(findChild(view, 'agents-value-card').y, cards[2].y + cards[2].height + 10)
  }
  function test_model_lists_fold_data() { return [{tag:'phone', size:412}, {tag:'desktop', size:1280}] }
  function test_model_lists_fold(data) {
    testCase.width = data.size
    view.rows = modelRows(6, 10); rowsFit()
    compare(view.compact, data.size === 412)
    var line = header('Alpha'), first = geometry(), closedHeight = card('Alpha').height
    verify(line.visible)
    compare(modelCount('Alpha'), 0)
    compare(findChild(line, 'agents-models-title').text, '▸ Models · 6')
    compare(findChild(line, 'agents-models-total').text, '78 tokens')
    compare(line.Accessible.name, 'Models, 6, collapsed')
    compare(findChild(line, 'agents-models-title').mapToItem(line, 0, 0).x, 0)
    verify(view.compact ? line.height >= 44 : line.height <= 24)
    mouseClick(line, line.width - 3, line.height / 2); rowsFit()
    compare(modelCount('Alpha'), 6); compare(modelCount('Beta'), 0); compare(modelCount('Gamma'), 0)
    compare(findChild(line, 'agents-models-title').text, '▾ Models · 6')
    compare(line.Accessible.name, 'Models, 6, expanded')
    verify(card('Alpha').height > closedHeight + 60)
    compare(stored, JSON.stringify({order:[], hidden:[], expanded:[cardId('Alpha')]}))
    mouseClick(line, 3, line.height / 2); rowsFit()
    compare(modelCount('Alpha'), 0)
    compare(geometry(), first)
    compare(JSON.parse(stored).expanded.length, 0)
  }
  function test_model_list_keyboard() {
    view.rows = modelRows(3, 10); rowsFit()
    pageDown.count = 0
    var line = header('Beta')
    verify(line.activeFocusOnTab || line.focusPolicy & Qt.TabFocus)
    line.forceActiveFocus(Qt.TabFocusReason)
    var keys = [Qt.Key_Space, Qt.Key_Return, Qt.Key_Enter]
    for (var i = 0; i < keys.length; i++) {
      keyClick(keys[i]); compare(modelCount('Beta'), i % 2 ? 0 : 3)
      verify(line.activeFocus)
    }
    compare(pageDown.count, 0)
    line.focus = false; keyClick(Qt.Key_Space)
    compare(pageDown.count, 1); compare(modelCount('Beta'), 3)
  }
  function test_model_list_state_survives_a_refresh() {
    view.rows = modelRows(3, 10); rowsFit()
    mouseClick(header('Beta')); rowsFit()
    var before = geometry(), line = header('Beta'), repeater = findChild(card('Beta'), 'agents-models-repeater'), row = repeater.itemAt(0)
    heights.target = card('Beta'); heights.clear(); removed.target = repeater; removed.clear()
    view.rows = modelRows(3, 20); wait(50)
    compare(geometry(), before)
    compare(heights.count, 0); compare(removed.count, 0)
    compare(repeater.itemAt(0), row); compare(header('Beta'), line)
    verify(row.text.indexOf('in 20') > 0)
    view.rows = modelRows(4, 20); rowsFit()
    compare(modelCount('Beta'), 4); compare(modelCount('Alpha'), 0)
    compare(findChild(line, 'agents-models-title').text, '▾ Models · 4')
    view.rows = [{name:'Aaa', provider:'claude', models:modelRows(4, 1)[0].models}].concat(modelRows(4, 20)); rowsFit()
    compare(modelCount('Beta'), 4); compare(modelCount('Aaa'), 0); compare(modelCount('Alpha'), 0)
  }
  function test_model_list_is_restored() {
    view.rows = modelRows(3, 10)
    view.arrangement = {order:[cardId('Beta'), cardId('Alpha')], hidden:[cardId('Gamma')]}; settle()
    compare(modelCount('Alpha'), 0); compare(modelCount('Beta'), 0)
    mouseClick(header('Alpha')); settle()
    compare(JSON.parse(stored), {order:[cardId('Beta'), cardId('Alpha')], hidden:[cardId('Gamma')], expanded:[cardId('Alpha')]})
    view.arrangement = none; settle(); compare(modelCount('Alpha'), 0)
    view.arrangement = JSON.parse(stored); settle(); compare(modelCount('Alpha'), 3)
    panelArrangement = JSON.parse(stored); openPanel(1280)
    mouseClick(findChild(panel, 'arrange-reset'))
    compare(panelArrangement, {order:[], hidden:[], expanded:[cardId('Alpha')]})
  }
  function test_toggle_all_model_lists() {
    var rows = modelRows(3, 10)
    rows.push({name:'Single', provider:'grok', models:[{name:'one', input:1, output:1, cache:1}]},
      {name:'Shared', provider:'grok', models:rows[0].models, sharedStatsWith:'Alpha'})
    view.rows = rows
    var alpha = cardId('Alpha'), beta = cardId('Beta'), gamma = cardId('Gamma')
    saves.clear()
    view.arrangement = {order:[beta, alpha], hidden:[gamma], expanded:['away', alpha]}; settle()
    view.toggleModelLists(); settle()
    compare(saves.count, 1)
    compare(modelCount('Alpha'), 3); compare(modelCount('Beta'), 3)
    compare(view.arrangement.order, [beta, alpha]); compare(view.arrangement.hidden, [gamma])
    compare(view.arrangement.expanded.slice().sort(), ['away', alpha, beta].sort())
    view.arrangement = Arrange.setExpanded(view.arrangement, view.arrangeItems, gamma, true)
    view.toggleModelLists(); settle()
    compare(saves.count, 2)
    compare(modelCount('Alpha'), 0); compare(modelCount('Beta'), 0)
    compare(view.arrangement.expanded, ['away', gamma])
    view.toggleModelLists(); settle()
    compare(modelCount('Alpha'), 3); compare(modelCount('Beta'), 3)
    view.rows = rows.slice(3); settle(); saves.clear()
    view.toggleModelLists(); compare(saves.count, 0)
  }
  function test_model_header_needs_two_own_models() {
    var rows = modelRows(1, 10)
    rows[1].models = []
    rows[2].models = modelRows(3, 10)[0].models; rows[2].sharedStatsWith = 'Alpha'
    view.rows = rows; rowsFit()
    var counts = {Alpha:1, Beta:0, Gamma:0}
    for (var name in counts) { verify(!header(name).visible); compare(modelCount(name), counts[name]) }
    rows = modelRows(2, 10)
    rows[0].models = [{name:'a', total:5}, {name:'b', input:1, output:1, cache:1}]
    view.rows = rows; rowsFit()
    verify(header('Alpha').visible)
    verify(!findChild(header('Alpha'), 'agents-models-total').visible)
  }
  function test_compact_touch_areas() {
    view.rows = modelRows(6, 10)
    view.fleetLiveAgents = {total:1, reporting:1, hostsTotal:1, accounts:[], hosts:[{host:'one', status:'reporting', count:1, providers:[], sessions:[]}]}
    view.arrangement = {order:[], hidden:[cardId('Gamma')]}; settle()
    var button = findChild(view, 'agents-arrange'), top = view.flick.y
    compare(button.height, 22)
    function look() { return [button.mapToItem(view, 0, 0).y + button.topInset, button.height - button.topInset - button.bottomInset] }
    var desktop = look()
    testCase.width = 412; settle()
    compare(view.flick.y, top); compare(look(), desktop)
    verify(button.height >= 44 && button.width >= 44)
    // The space above stays inside the 8 px margin of the page.
    verify(button.mapToItem(view, 0, 0).y >= -8)
    var low = button.height - 2, count = 0
    mouseClick(button, button.width / 2, low); compare(requested, ++count)
    mouseClick(button, button.width / 2, button.topInset + 11); compare(requested, ++count)
    var targets = [[header('Alpha'), function() { return modelCount('Alpha') === 6 }],
                   [findChild(view, 'agents-live-host-row'), function() { return view.expandedHosts.one === true }]]
    for (var i = 0; i < targets.length; i++) {
      var target = targets[i][0]
      view.flick.contentY = target.mapToItem(view.flick.contentItem, 0, 0).y
      mouseClick(button, button.width / 2, low)
      compare(requested, count); verify(targets[i][1]())
      settle()
    }
    var line = findChild(view, 'agents-hidden-line')
    verify(line.height >= 44 && line.width >= 44)
  }

  QtObject { id: shell; property bool appExiting: false }
  function cleanupTestCase() { shell.appExiting = true }
  Shortcut { id: pageDown; sequences: shell.appExiting ? [] : ['Space']; property int count: 0; enabled: view.visible && !loader.active; onActivated: count++ }
  SignalSpy { id: heights; signalName: 'heightChanged' }
  SignalSpy { id: removed; signalName: 'itemRemoved' }
  SignalSpy { id: saves; target: view; signalName: 'saveArrangement' }
  function openPanel(width) { testCase.width = width; loader.active = true; waitForRendering(panel, 200) }
  function row(index) { return findChild(panel, 'arrange-rows').itemAt(index) }
  function part(index, name) { return findChild(row(index), 'arrange-' + name) }
  function order() { return panel.rows.map(function(item) { return item.id }).join('') }
  function checkVisiblePageOrder(expected) {
    view.arrangement = panelArrangement
    settle()
    compare(panel.rows.filter(function(item) { return !Arrange.isHidden(item, panelArrangement) })
      .map(function(item) { return item.id }), expected)
    var live = findChild(view, 'agents-live-card'), cards = findChild(view, 'agents-cards-repeater')
    var drawn = live.visible ? [{id:'live', x:live.x, y:live.y}] : []
    for (var i = 0; i < cards.count; i++) {
      var item = cards.itemAt(i)
      drawn.push({id:item.entry.id, x:item.x, y:item.y})
    }
    compare(drawn.sort(function(a, b) { return a.y - b.y || a.x - b.x }).map(function(item) { return item.id }), expected)
  }
  function test_page_and_panel_agree_with_a_hidden_layer_data() {
    return [
      {tag:'above, upper hidden', liveAt:0, hiddenLayer:0},
      {tag:'between, upper hidden', liveAt:1, hiddenLayer:0},
      {tag:'below, upper hidden', liveAt:2, hiddenLayer:0},
      {tag:'above, lower hidden', liveAt:0, hiddenLayer:1},
      {tag:'between, lower hidden', liveAt:1, hiddenLayer:1},
      {tag:'below, lower hidden', liveAt:2, hiddenLayer:1}
    ]
  }
  function test_page_and_panel_agree_with_a_hidden_layer(data) {
    pageItems = view.arrangeItems
    var layers = [[cardId('Alpha'), cardId('Beta'), cardId('Gamma')], [cardId('Delta')]]
    var hidden = layers[data.hiddenLayer]
    layers.splice(data.liveAt, 0, ['live'])
    var savedOrder = [].concat.apply([], layers)
    panelArrangement = {order:savedOrder, hidden:hidden}
    openPanel(1280)
    compare(panel.rows.map(function(item) { return item.id }), savedOrder)
    var expected = savedOrder.filter(function(id) { return hidden.indexOf(id) < 0 })
    checkVisiblePageOrder(expected)
    var bar = savedOrder.indexOf('live'), visibleBar = expected.indexOf('live')
    compare(part(bar, 'up').enabled, visibleBar > 0)
    compare(part(bar, 'down').enabled, visibleBar < expected.length - 1)
  }
  function test_grouped_panel_arrows_and_drag() {
    pageItems = view.arrangeItems
    panelArrangement = {order:[cardId('Alpha'), cardId('Delta'), 'live', cardId('Beta'), cardId('Gamma')],
      hidden:[cardId('Beta')]}
    openPanel(1280)
    var alpha = cardId('Alpha'), gamma = cardId('Gamma'), delta = cardId('Delta')
    checkVisiblePageOrder([alpha, gamma, 'live', delta])
    verify(!part(0, 'up').enabled && part(0, 'down').enabled)
    verify(!part(1, 'up').enabled && !part(1, 'down').enabled)
    verify(!part(2, 'down').enabled && !part(4, 'up').enabled)
    mouseClick(part(0, 'down'))
    checkVisiblePageOrder([gamma, alpha, 'live', delta])
    mouseClick(part(3, 'up'))
    checkVisiblePageOrder(['live', gamma, alpha, delta])
    verify(!part(0, 'up').enabled)
    mouseClick(part(0, 'down'))
    checkVisiblePageOrder([gamma, alpha, 'live', delta])
    var handle = part(3, 'handle').mapToItem(panel, 10, 10)
    mousePress(panel, handle.x, handle.y)
    mouseMove(panel, handle.x, handle.y + panel.rowHeight)
    mouseRelease(panel, handle.x, handle.y + panel.rowHeight)
    checkVisiblePageOrder([gamma, alpha, delta, 'live'])
    verify(!part(4, 'down').enabled)
  }
  function test_buttons_and_drag_agree_data() { return [{tag:'phone', size:412}, {tag:'desktop', size:1280}] }
  function test_buttons_and_drag_agree(data) {
    openPanel(data.size)
    mouseClick(part(0, 'down')); mouseClick(part(1, 'down'))
    compare(order(), 'bcade')
    var byButtons = JSON.stringify(panelArrangement)
    mouseClick(findChild(panel, 'arrange-reset'))
    compare(JSON.stringify(panelArrangement), JSON.stringify(none))
    var handle = part(0, 'handle'), h = panel.rowHeight
    mousePress(handle, 10, 10)
    mouseMove(handle, 10, 10 + h); compare(row(1).y, 0)
    // The handle moves with its row, so each position is relative to the moved handle.
    mouseMove(handle, 10, 10 + h); compare(order(), 'abcde')
    mouseRelease(handle, 10, 10)
    compare(JSON.stringify(panelArrangement), byButtons)
    compare(findChild(panel, 'arrange-list').contentY, 0)
    mouseClick(findChild(panel, 'arrange-done')); compare(closed, 1)
  }
  function test_touch_drag_does_not_scroll_and_list_still_flicks() {
    var items = []
    for (var i = 0; i < 40; i++) items.push({id:'i' + i, name:'Card ' + i, subtitle:''})
    pageItems = items
    openPanel(412)
    var list = findChild(panel, 'arrange-list'), handle = part(0, 'handle'), touch = touchEvent(panel)
    var x = handle.mapToItem(panel, 20, 0).x, y = handle.mapToItem(panel, 0, 20).y
    touch.press(0, panel, x, y).commit()
    for (i = 1; i <= 8; i++) touch.move(0, panel, x, y + i * panel.rowHeight / 4).commit()
    compare(list.contentY, 0)
    touch.release(0, panel, x, y + 2 * panel.rowHeight).commit()
    compare(panel.rows.slice(0, 3).map(function(item) { return item.id }).join(' '), 'i1 i2 i0')
    var middle = panel.width / 2
    touch.press(0, panel, middle, 600).commit()
    for (i = 1; i <= 8; i++) { touch.move(0, panel, middle, 600 - i * 30).commit(); wait(10) }
    touch.release(0, panel, middle, 360).commit()
    verify(list.contentY > 0)
    compare(panel.rows[2].id, 'i0')
    list.cancelFlick(); list.contentY = 0
    handle = part(0, 'handle')
    var bottom = list.mapToItem(panel, 0, list.height - 5).y
    mousePress(handle, 20, 20); mouseMove(panel, x, bottom)
    tryVerify(function() { return list.contentY > 300 })
    mouseRelease(panel, x, bottom)
    verify(panel.rows.findIndex(function(item) { return item.id === 'i1' }) > 10)
  }
  function test_hold_without_moving_data() { return [{tag:'top', bottom:false}, {tag:'bottom', bottom:true}] }
  function test_hold_without_moving(data) {
    var items = []
    for (var i = 0; i < 40; i++) items.push({id:'i' + i, name:'Card ' + i, subtitle:''})
    pageItems = items
    openPanel(1280)
    var list = findChild(panel, 'arrange-list'), step = data.bottom ? 1 : -1, before = order()
    list.contentY = 300
    var x = part(0, 'handle').mapToItem(panel, 10, 0).x, y = list.mapToItem(panel, 0, data.bottom ? list.height - 5 : 5).y
    mousePress(panel, x, y); wait(100)
    compare(list.contentY, 300)
    mouseMove(panel, x, y + step * Application.styleHints.startDragDistance); wait(100)
    compare(list.contentY, 300)
    mouseRelease(panel, x, y); compare(order(), before)
    mousePress(panel, x, y); mouseMove(panel, x, y + step * (Application.styleHints.startDragDistance + 1))
    tryVerify(function() { return (list.contentY - 300) * step > 60 })
    mouseMove(panel, x, y); mouseRelease(panel, x, y)
    verify(order() !== before)
  }
  function test_hide_checkbox_and_machines() {
    openPanel(412)
    mouseClick(part(1, 'check'))
    compare(panelArrangement.hidden.join(), 'b'); compare(part(1, 'check').checked, false); compare(order(), 'abcde')
    mouseClick(part(1, 'check'))
    compare(panelArrangement.hidden.length, 0); compare(part(1, 'check').checked, true)
    panelArrangement = {order:[], hidden:['b']}; compare(part(1, 'check').checked, false)
    panel.canHide = false
    verify(!part(1, 'check').visible)
  }
  function test_keyboard() {
    openPanel(1280)
    var seen = []
    for (var i = 0; i < 21; i++) {
      keyClick(Qt.Key_Tab)
      var item = panel.Window.window ? panel.Window.window.activeFocusItem : null
      verify(item && item.Accessible.name !== '')
      seen.push(item.objectName.replace('arrange-', ''))
    }
    compare(seen.slice(0, 7).join(' '), 'handle check down handle check up down')
    compare(seen.slice(17).join(' '), 'up reset done handle')
    keyClick(Qt.Key_Backtab); verify(findChild(panel, 'arrange-done').activeFocus)
    keyClick(Qt.Key_Tab)
    keyClick(Qt.Key_Down); keyClick(Qt.Key_Down)
    compare(order(), 'bcade'); verify(part(2, 'handle').activeFocus)
    keyClick(Qt.Key_Up); compare(order(), 'bacde')
    part(1, 'up').forceActiveFocus(); keyClick(Qt.Key_Space)
    compare(order(), 'abcde'); verify(part(0, 'down').activeFocus)
    keyClick(Qt.Key_Escape); compare(closed, 1)
  }
  function test_long_names_fit_data() { return [{tag:'phone', size:412}, {tag:'desktop', size:1280}] }
  function test_long_names_fit(data) {
    var name = 'A very long account name that never ends '.repeat(5)
    pageItems = ['a', 'b', 'c'].map(function(id) { return {id:id, name:name, subtitle:name} })
    openPanel(data.size)
    compare(panel.compact, data.size === 412)
    var card = findChild(panel, 'arrange-card')
    verify(card.x >= 0 && card.x + card.width <= data.size && card.y >= 0 && card.y + card.height <= panel.height)
    var title = part(1, 'name')
    verify(title.truncated); verify(title.width > 80)
    var left = title.mapToItem(row(1), 0, 0).x
    verify(part(1, 'check').mapToItem(row(1), part(1, 'check').width, 0).x <= left)
    verify(left + title.width <= part(1, 'up').x)
    verify(part(1, 'down').x + part(1, 'down').width <= row(1).width)
    if (panel.compact) {
      var controls = ['handle', 'check', 'up', 'down'].map(function(kind) { return part(1, kind) })
        .concat([findChild(panel, 'arrange-reset'), findChild(panel, 'arrange-done')])
      controls.forEach(function(control) { verify(control.height >= 44); verify(control.width >= 44) })
    }
  }
  function item(id) { return {id:id, name:'Card ' + id, subtitle:''} }
  function pageOrder() { return Arrange.apply(pageItems, panelArrangement).map(function(item) { return item.id }).join('') }
  function test_checkbox_held_during_a_refresh() {
    openPanel(1280)
    var check = part(1, 'check')
    mousePress(check)
    pageItems = ['a', 'c', 'd', 'e', 'f'].map(item)
    mouseRelease(check)
    compare(panelArrangement.hidden, ['b'])
    compare(check.checked, false)
  }
  function test_drag_held_during_a_refresh() {
    pageItems = [item('a'), item('b'), item('c'), item('d')]
    openPanel(1280)
    var start = part(1, 'handle').mapToItem(panel, 10, 10), y = start.y + panel.rowHeight
    mousePress(panel, start.x, start.y); mouseMove(panel, start.x, y)
    pageItems = [item('n')].concat(pageItems)
    mouseRelease(panel, start.x, y)
    compare(order(), 'acbd'); compare(pageOrder(), 'nacbd')
    loader.active = false; openPanel(1280)
    compare(order(), 'nacbd')
  }
  function test_item_that_left_the_page_still_moves() {
    openPanel(1280)
    pageItems = pageItems.filter(function(item) { return item.id !== 'b' })
    mouseClick(part(1, 'down')); compare(order(), 'acbde')
    var start = part(2, 'handle').mapToItem(panel, 10, 10), y = start.y + panel.rowHeight
    mousePress(panel, start.x, start.y); mouseMove(panel, start.x, y); mouseRelease(panel, start.x, y)
    compare(order(), 'acdbe'); compare(pageOrder(), 'acde')
  }
  function test_drag_keeps_its_card_when_the_arrangement_changes() {
    openPanel(1280)
    var start = part(1, 'handle').mapToItem(panel, 10, 10), y = start.y + panel.rowHeight
    mousePress(panel, start.x, start.y); mouseMove(panel, start.x, y)
    panelArrangement = {order:['b', 'a', 'c', 'd', 'e'], hidden:[]}
    mouseRelease(panel, start.x, y)
    compare(order(), 'acbde')
  }
  function test_two_changes_in_a_row_both_count() {
    view.rows = modelRows(3, 10); rowsFit()
    var alpha = header('Alpha'), beta = header('Beta')
    alpha.clicked(); beta.clicked()
    compare(view.arrangement.expanded, [cardId('Alpha'), cardId('Beta')])
    openPanel(1280)
    var first = part(0, 'down'), second = part(1, 'down')
    first.clicked(); second.clicked()
    compare(order(), 'bcade')
    compare(panel.rows, Arrange.apply(pageItems, panelArrangement))
  }
  function test_arrange_controls_keyboard_data() { return [{tag:'button', name:'agents-arrange'}, {tag:'hidden line', name:'agents-hidden-line'}] }
  function test_arrange_controls_keyboard(data) {
    view.arrangement = {order:[], hidden:[cardId('Alpha'), cardId('Beta')]}; settle()
    pageDown.count = 0
    var control = findChild(view, data.name), keys = [Qt.Key_Space, Qt.Key_Return, Qt.Key_Enter]
    control.forceActiveFocus(Qt.TabFocusReason)
    for (var i = 0; i < keys.length; i++) { keyClick(keys[i]); compare(requested, i + 1) }
    compare(pageDown.count, 0)
    control.focus = false; keyClick(Qt.Key_Space)
    compare(pageDown.count, 1); compare(requested, keys.length)
  }
}
