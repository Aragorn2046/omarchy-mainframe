import QtQuick
import QtQuick.Layouts
import QtTest
import ".." as Mainframe

TestCase {
  id: test
  name: "WarningStrip"
  width: 1300; height: 600
  visible: true
  when: windowShown
  readonly property double stamp: new Date(2026, 0, 9, 14, 20).getTime()
  property bool capHeight: false
  property bool parentDragEnabled: false
  property int parentDrags: 0

  ColumnLayout {
    id: layout
    width: 360
    height: test.capHeight ? test.height : implicitHeight
    spacing: 8
    Rectangle { height: 12; Layout.fillWidth: true }
    Mainframe.WarningStrip {
      id: strip
      Layout.fillWidth: true
      Layout.maximumHeight: test.capHeight ? Math.floor(layout.height * 0.6) : Infinity
      now: test.stamp
      ink: "#eeeeee"; mutedInk: "#888888"; critical: "#ff6666"; accent: "#7799ff"; cardColor: "#202020"
    }
    Rectangle { id: following; implicitHeight: 12; Layout.fillWidth: true; Layout.fillHeight: test.capHeight }
    DragHandler {
      enabled: test.parentDragEnabled
      target: null
      onActiveChanged: if (active) test.parentDrags++
    }
  }

  SignalSpy { id: opened; target: strip; signalName: "opened" }

  function warning(subject, index) {
    return {id:"host:" + index, kind:"host", subject:subject, since:stamp}
  }

  function init() {
    layout.width = 360
    strip.warnings = []
    strip.toggleHeight = 0
    strip.driveOpenText = ""
    capHeight = false
    parentDragEnabled = false
    parentDrags = 0
    tryCompare(following, "y", 20)
    opened.clear()
  }

  function test_empty_has_no_space() {
    tryCompare(following, "y", 20)
    verify(!strip.visible)
    compare(strip.implicitHeight, 0)
    compare(findChild(strip, "warnings-rows").count, 0)
  }

  function test_one_line_and_accessible_name() {
    strip.warnings = [warning("Acorn", 1)]
    tryCompare(strip, "visible", true)
    tryVerify(function() { return following.y > 20 })
    compare(findChild(strip, "warnings-heading").text, "Needs attention · 1")
    var line = findChild(strip, "warnings-rows").itemAt(0)
    compare(line.Accessible.role, Accessible.Button)
    compare(line.Accessible.name, "Acorn does not answer. No answer since today 14:20. This machine should always be on.")
    verify(findChild(line, "warning-title").font.bold)
    compare(findChild(line, "warning-title").color, strip.ink)
    compare(findChild(line, "warning-detail").color, strip.mutedInk)
    compare(findChild(line, "warning-action").color, strip.accent)
    verify(!findChild(strip, "warnings-toggle").visible)
    line.Accessible.pressAction()
    compare(opened.count, 1)
    compare(opened.signalArguments[0][0], strip.warnings[0])
  }

  function test_expand_and_collapse() {
    strip.warnings = ["Acorn", "Birch", "Cedar", "Dune", "Elm"].map(warning)
    var rows = findChild(strip, "warnings-rows"), button = findChild(strip, "warnings-toggle")
    tryCompare(rows, "count", 4)
    compare(button.text, "and 1 more")
    tryCompare(button, "height", 30)
    strip.toggleHeight = 20
    tryCompare(button, "height", 30)
    strip.toggleHeight = 44
    tryCompare(button, "height", 44)
    mouseClick(button)
    tryCompare(rows, "count", 5)
    compare(button.text, "Show fewer")
    compare(button.height, 44)
    strip.toggleHeight = 0
    tryCompare(button, "height", 30)
    mouseClick(button)
    tryCompare(rows, "count", 4)
  }

  function test_warning_list_changes_during_click_data() {
    return [
      {tag:"reordered", pressed:0, updated:[warning("Birch", 2), warning("Acorn updated", 1)], opens:1, target:1},
      {tag:"replaced", pressed:0, updated:[warning("Cedar", 3), warning("Birch", 2)], opens:0},
      {tag:"shrank", pressed:1, updated:[warning("Birch", 2)], opens:1, target:0}
    ]
  }

  function test_warning_list_changes_during_click(data) {
    strip.warnings = [warning("Acorn", 1), warning("Birch", 2)]
    var rows = findChild(strip, "warnings-rows")
    tryCompare(rows, "count", 2)
    tryVerify(function() { return following.y > 20 })
    verify(waitForPolish(layout))
    var at = rows.itemAt(data.pressed).mapToItem(strip, 8, 8)
    mousePress(strip, at.x, at.y)
    strip.warnings = data.updated
    tryCompare(rows, "count", data.updated.length)
    verify(waitForPolish(layout))
    mouseRelease(strip, at.x, at.y)
    compare(opened.count, data.opens)
    if (data.opens) compare(opened.signalArguments[0][0], data.updated[data.target])
  }

  function test_action_labels() {
    layout.width = 520
    strip.warnings = [
      {kind:"disk", subject:"Acorn", since:stamp, drive:"/", free:41e9},
      {kind:"limit", subject:"Example", window:"weekly limit", percent:75, full_at:null, resets_at:stamp},
      warning("Acorn", 1)
    ]
    var rows = findChild(strip, "warnings-rows")
    tryCompare(strip, "width", 520)
    var driveAction = findChild(rows.itemAt(0), "warning-action")
    compare(driveAction.text, "Open machine ›")
    strip.driveOpenText = "Open storage"
    compare(driveAction.text, "Open storage ›")
    compare(findChild(rows.itemAt(1), "warning-action").text, "Show usage ›")
    compare(findChild(rows.itemAt(2), "warning-action").text, "Open machine ›")
  }

  function test_width_data() {
    return [{tag:"360", width:360, wrap:true}, {tag:"412", width:412, wrap:true},
            {tag:"867", width:867, wrap:false}, {tag:"1280", width:1280, wrap:false}]
  }

  function verifyLineLayout(row) {
    var title = findChild(row, "warning-title")
    var detail = findChild(row, "warning-detail")
    var action = findChild(row, "warning-action")
    for (var item of [title, detail, action]) {
      var origin = item.mapToItem(row, 0, 0)
      compare(item.truncated, false, item.objectName)
      verify(item.paintedWidth <= item.width + 1, item.objectName + " exceeds its width")
      verify(item.paintedHeight <= item.height + 1, item.objectName + " exceeds its height")
      verify(origin.x >= 0 && origin.x + item.width <= row.width, item.objectName + " exceeds line width")
      verify(origin.y >= 0 && origin.y + item.height <= row.height, item.objectName + " exceeds line height")
    }
    verify(title.y + title.height <= detail.y, "title overlaps detail")
    verify(title.mapToItem(row, title.width, 0).x < action.x, "title overlaps action")
    verify(detail.mapToItem(row, detail.width, 0).x < action.x, "detail overlaps action")
    fuzzyCompare(action.y + action.height / 2, row.height / 2, 1)
  }

  function test_width(data) {
    layout.width = data.width
    strip.toggleHeight = data.width < 600 ? 44 : 0
    strip.driveOpenText = "Open storage"
    strip.warnings = [{id:"disk:example", kind:"disk", subject:"Example machine", since:stamp,
      drive:"/data/" + "maps".repeat(10), free:41e9}, warning("Acorn", 2)]
    var row = findChild(strip, "warnings-rows").itemAt(0)
    var detail = findChild(row, "warning-detail")
    tryCompare(strip, "width", data.width)
    compare(findChild(row, "warning-action").text, data.width < 520 ? "›" : "Open storage ›")
    verify(row.height >= strip.toggleHeight)
    verifyLineLayout(row)
    compare(detail.lineCount > 1, data.wrap)

    tryCompare(findChild(strip, "warnings-scroll"), "contentY", 0)
    verify(waitForPolish(layout))
    compare(opened.count, 0)
    mouseClick(row, 8, 8)
    compare(opened.count, 1, JSON.stringify(opened.signalArguments))
    compare(opened.signalArguments[0][0], strip.warnings[0])
  }

  function test_long_plain_text_data() {
    return test_width_data()
  }

  function test_long_plain_text(data) {
    layout.width = data.width
    var subject = "<b>" + "long".repeat(70) + "</b>"
    strip.warnings = [warning(subject, 0), warning("Example machine " + "name".repeat(12), 1)]
    var rows = findChild(strip, "warnings-rows")
    var row = rows.itemAt(0), second = rows.itemAt(1)
    var title = findChild(row, "warning-title")
    tryCompare(row, "width", data.width - 2 * strip.inset)
    verify(title.lineCount > 1)
    compare(title.text, subject + " does not answer")
    compare(title.textFormat, Text.PlainText)
    verifyLineLayout(row)
    verifyLineLayout(second)
  }

  function test_twenty_long_warnings_scroll_inside_the_strip() {
    capHeight = true
    strip.warnings = Array.from({length:20}, function(_, index) {
      return warning("Example " + index + " " + "long ".repeat(55), index)
    })
    tryCompare(strip, "height", Math.floor(layout.height * 0.6))
    mouseClick(findChild(strip, "warnings-toggle"))
    var scroller = findChild(strip, "warnings-scroll")
    var rows = findChild(strip, "warnings-rows")
    tryCompare(rows, "count", 20)
    tryCompare(strip, "height", Math.floor(layout.height * 0.6))
    verify(scroller.contentHeight > scroller.height)
    var pageY = following.y, pageHeight = following.height
    verify(pageHeight > 0)
    mouseDrag(rows.itemAt(0), 30, 70, 0, -65)
    tryVerify(function() { return scroller.contentY > 0 })
    compare(opened.count, 0)
    scroller.cancelFlick()
    for (var i = 0; i < rows.count; i++) {
      var row = rows.itemAt(i)
      scroller.contentY = Math.min(row.y, scroller.contentHeight - scroller.height)
      verify(row.y >= scroller.contentY)
      verify(row.y + row.height <= scroller.contentY + scroller.height)
      compare(following.y, pageY)
      compare(following.height, pageHeight)
    }
    verify(scroller.atYEnd)
  }

  function test_parent_can_take_a_drag_from_a_warning() {
    strip.warnings = [warning("Acorn", 1)]
    parentDragEnabled = true
    var row = findChild(strip, "warnings-rows").itemAt(0)
    tryVerify(function() { return following.y > 20 })
    mouseDrag(row, 30, 10, 100, 0)
    compare(parentDrags, 1)
    compare(opened.count, 0)
  }
}
