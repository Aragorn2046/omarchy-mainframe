import QtQuick
import QtTest
import ".."
import "../lib/agents.js" as Agents
import "../lib/arrange.js" as Arrange

TestCase {
  id: testCase
  name: "Arrange"
  width: 1280; height: 800; visible: true; when: windowShown
  readonly property var none: ({order:[], hidden:[]})
  property int requested: 0
  property int closed: 0
  Text { id: headingSize; textFormat: Text.PlainText; visible: false; text: 'AGENT USAGE'; font.family: 'monospace'; font.pixelSize: 12 }
  AgentsView {
    id: view
    anchors.fill: parent
    ink: "white"; mutedInk: "gray"; accent: "blue"; warning: "yellow"; critical: "red"; cardColor: "black"; borderColor: "gray"; track: "gray"
    onArrangeRequested: testCase.requested++
  }
  OverviewView {
    id: overview
    anchors.fill: parent; visible: false
    ink: "white"; mutedInk: "gray"; accent: "blue"; secondary: "cyan"; warning: "yellow"; critical: "red"; cardColor: "black"; borderColor: "gray"; track: "gray"
    onArrangeRequested: testCase.requested++
  }
  ArrangePanel {
    id: panel
    anchors.fill: parent; visible: false
    onChanged: function(saved) { arrangement = saved }
    onClose: testCase.closed++
  }
  function init() {
    testCase.width = 1280; requested = 0; closed = 0
    view.arrangement = none
    view.rows = [{name:'Alpha', provider:'claude'}, {name:'Beta', provider:'claude'}, {name:'Gamma', provider:'codex'}, {name:'Delta', provider:'grok'}]
    view.valueData = {totals:{today:12,seven:65,thirty:240}, providers:{claude:{today:12},codex:{}}, hosts:[], unpriced:[], unpricedTokens:{}, partial:false, excluded:0}
    panel.canHide = true; panel.arrangement = none; panel.visible = false
    panel.items = ['a', 'b', 'c', 'd', 'e'].map(function(id) { return {id:id, name:'Card ' + id, subtitle:'Provider'} })
    overview.visible = false; overview.arrangeable = false; view.visible = true
    settle()
  }
  function settle() {
    waitForRendering(view, 200)
    tryVerify(function() { return view.packed.blocks.length === view.sectionData.length + 1 && view.checkLayout() === 0 })
  }
  function geometry() {
    var result = [], sections = findChild(view, 'agents-sections-repeater'), live = findChild(view, 'agents-live-card')
    if (live.visible) result.push(['live', live.x, live.y, live.width, live.height])
    for (var i = 0; i < sections.count; i++) {
      var section = sections.itemAt(i)
      result.push([section.headingItem.text, section.x + section.headingItem.x, section.y + section.headingItem.y])
      for (var j = 0; j < section.cardRepeater.count; j++) {
        var card = section.cardRepeater.itemAt(j)
        result.push([card.modelData.name, section.x + card.x, section.y + card.y, card.width, card.height])
      }
    }
    var value = findChild(view, 'agents-value-card')
    result.push([value.x, value.y, value.width, value.height, view.flick.y, view.flick.contentHeight])
    return JSON.stringify(result)
  }
  function names() { return JSON.parse(geometry()).slice(0, -1).map(function(row) { return row[0] }).join(' ') }
  function test_empty_arrangement_keeps_default_geometry() {
    var base = Agents.sections(Agents.fold(view.rows), [], {})
    compare(JSON.stringify(view.sectionData), JSON.stringify(base))
    compare(names(), 'live Anthropic Alpha Beta OpenAI Gamma xAI Delta')
    verify(!findChild(view, 'agents-hidden-line').visible)
    var before = geometry()
    // The Arrange button does not make the heading row higher.
    compare(view.flick.y, headingSize.implicitHeight + 10)
    var damaged = [null, undefined, 7, 'x', {order:'x', hidden:4}, {order:['account:gone'], hidden:['account:gone']}]
    for (var i = 0; i < damaged.length; i++) {
      view.arrangement = damaged[i]; settle()
      compare(geometry(), before)
    }
    view.arrangement = {order:['account:Delta'], hidden:['live']}; settle()
    verify(geometry() !== before)
    view.arrangement = none; settle()
    compare(geometry(), before)
  }
  function test_saved_order_moves_cards_and_headings() {
    view.arrangement = {order:['account:Delta', 'account:Alpha', 'account:Gamma', 'live', 'account:Beta'], hidden:[]}
    settle()
    var sections = findChild(view, 'agents-sections-repeater'), found = []
    for (var i = 0; i < sections.count; i++) {
      found.push(sections.itemAt(i).headingItem.text)
      for (var j = 0; j < sections.itemAt(i).cardRepeater.count; j++) found.push(sections.itemAt(i).cardRepeater.itemAt(j).modelData.name)
    }
    compare(found.join(' '), 'xAI Delta Anthropic Alpha OpenAI Gamma Anthropic Beta')
    compare(view.liveIndex, 3)
    var widths = [340, 412, 800, 1280, 1800]
    for (i = 0; i < widths.length; i++) { testCase.width = widths[i]; settle() }
    testCase.width = 412; settle()
    var live = findChild(view, 'agents-live-card')
    verify(live.y > sections.itemAt(2).y && live.y < sections.itemAt(3).y)
  }
  function test_hidden_cards_leave_a_line_and_keep_totals() {
    var line = findChild(view, 'agents-hidden-line'), totals = findChild(view, 'agents-value-totals-repeater')
    var total = findChild(totals.itemAt(0), 'agents-value-total').text
    view.arrangement = {order:[], hidden:['account:Alpha']}; settle()
    compare(line.text, '1 card hidden')
    view.arrangement = {order:[], hidden:['account:Alpha', 'live', 'account:away']}; settle()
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
    view.arrangement = Arrange.setHidden(none, view.arrangeItems, 'account:main', true); settle()
    compare(view.arrangement.hidden.join(' '), 'account:main account:quiet')
    compare(names(), 'live xAI Grok busy')
    var card = findChild(view, 'agents-cards-repeater').itemAt(0)
    compare(findChild(card, 'agents-meter-folded').text, 'Weekly: same meter as Grok main (hidden card)')
    view.arrangement = Arrange.move(none, view.arrangeItems, 'account:main', -2); settle()
    compare(view.sectionData[0].cards[0].alsoReportedAs[0].name, 'Grok quiet')
  }
  function test_machines_page_button_is_optional() {
    view.visible = false; overview.visible = true
    var button = findChild(overview, 'overview-arrange')
    verify(!button.visible); compare(overview.flick.y, 0); compare(overview.flick.height, overview.height)
    overview.arrangeable = true
    verify(button.visible); verify(overview.flick.y >= button.height)
    mouseClick(button); compare(requested, 1)
  }

  function openPanel(width) { testCase.width = width; panel.visible = true; waitForRendering(panel, 200) }
  function row(index) { return findChild(panel, 'arrange-rows').itemAt(index) }
  function part(index, name) { return findChild(row(index), 'arrange-' + name) }
  function order() { return panel.rows.map(function(item) { return item.id }).join('') }
  function test_buttons_and_drag_agree_data() { return [{tag:'phone', size:412}, {tag:'desktop', size:1280}] }
  function test_buttons_and_drag_agree(data) {
    openPanel(data.size)
    mouseClick(part(0, 'down')); mouseClick(part(1, 'down'))
    compare(order(), 'bcade')
    var byButtons = JSON.stringify(panel.arrangement)
    mouseClick(findChild(panel, 'arrange-reset'))
    compare(JSON.stringify(panel.arrangement), JSON.stringify(none))
    var handle = part(0, 'handle'), h = panel.rowHeight
    mousePress(handle, 10, 10)
    mouseMove(handle, 10, 10 + h); compare(row(1).y, 0)
    // The handle moves with its row, so each position is relative to the moved handle.
    mouseMove(handle, 10, 10 + h); compare(order(), 'abcde')
    mouseRelease(handle, 10, 10)
    compare(JSON.stringify(panel.arrangement), byButtons)
    compare(findChild(panel, 'arrange-list').contentY, 0)
    mouseClick(findChild(panel, 'arrange-done')); compare(closed, 1)
  }
  function test_touch_drag_does_not_scroll_and_list_still_flicks() {
    var items = []
    for (var i = 0; i < 40; i++) items.push({id:'i' + i, name:'Card ' + i, subtitle:''})
    panel.items = items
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
  function test_hide_checkbox_and_machines() {
    openPanel(412)
    mouseClick(part(1, 'check'))
    compare(panel.arrangement.hidden.join(), 'b'); compare(part(1, 'check').checked, false); compare(order(), 'abcde')
    mouseClick(part(1, 'check'))
    compare(panel.arrangement.hidden.length, 0); compare(part(1, 'check').checked, true)
    panel.arrangement = {order:[], hidden:['b']}; compare(part(1, 'check').checked, false)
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
    panel.items = ['a', 'b', 'c'].map(function(id) { return {id:id, name:name, subtitle:name} })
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
  function test_refresh_during_drag_drops_nothing_by_mistake() {
    openPanel(1280)
    var handle = part(0, 'handle')
    mousePress(handle, 10, 10); mouseMove(handle, 10, 10 + panel.rowHeight)
    panel.items = panel.items.slice(0, 4)
    compare(panel.dragFrom, -1)
    mouseRelease(panel, 10, 10)
    compare(JSON.stringify(panel.arrangement), JSON.stringify(none))
  }
}
