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
      ink: "#eeeeee"; mutedInk: "#888888"; critical: "#ff6666"; cardColor: "#202020"
    }
    Rectangle { id: following; implicitHeight: 12; Layout.fillWidth: true; Layout.fillHeight: test.capHeight }
  }

  function warning(subject, index) {
    return {id:"host:" + index, kind:"host", subject:subject, since:stamp}
  }

  function init() {
    layout.width = 360
    strip.warnings = []
    strip.toggleHeight = 0
    capHeight = false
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
    verify(following.y > 20)
    compare(findChild(strip, "warnings-heading").text, "Needs attention · 1")
    var line = findChild(strip, "warnings-rows").itemAt(0)
    compare(line.Accessible.name, "Acorn does not answer, since 14:20")
    verify(findChild(line, "warning-subject").font.bold)
    verify(findChild(line, "warning-since").visible)
    verify(!findChild(strip, "warnings-toggle").visible)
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

  function test_non_machine_lines_have_no_since() {
    strip.warnings = [
      {kind:"disk", subject:"Acorn", since:stamp, drive:"/", free:41e9},
      {kind:"limit", subject:"Example", since:stamp, percent:75, full_at:null}
    ]
    var rows = findChild(strip, "warnings-rows")
    compare(rows.itemAt(0).Accessible.name, "Acorn 41 GB free on /")
    compare(rows.itemAt(1).Accessible.name, "Example needs attention")
    for (var i = 0; i < rows.count; i++) {
      var since = findChild(rows.itemAt(i), "warning-since")
      compare(since.text, "")
      verify(!since.visible)
    }
  }

  function test_width_data() {
    return [{tag:"360", width:360, wrap:true}, {tag:"412", width:412, wrap:true},
            {tag:"867", width:867, wrap:false}, {tag:"1280", width:1280, wrap:false}]
  }

  function verifyLineLayout(row) {
    var subject = findChild(row, "warning-subject")
    var action = findChild(row, "warning-action")
    var since = findChild(row, "warning-since")
    for (var item of [subject, action, since]) {
      compare(item.truncated, false, item.objectName)
      if (!item.visible) continue
      verify(item.paintedWidth <= item.width + 1, item.objectName + " exceeds its width")
      verify(item.paintedHeight <= item.height + 1, item.objectName + " exceeds its height")
      verify(item.x + item.width <= row.width, item.objectName + " exceeds line width")
      verify(item.y + item.height <= row.height, item.objectName + " exceeds line height")
    }
    verify(subject.x + subject.width <= action.x || subject.y + subject.height <= action.y,
      "subject overlaps action")
    if (since.visible) {
      verify(subject.x + subject.width <= since.x, "subject overlaps since")
      verify(action.x + action.width <= since.x, "action overlaps since")
    }
  }

  function test_width(data) {
    layout.width = data.width
    strip.warnings = [{id:"disk:example", kind:"disk", subject:"Example machine", since:stamp,
      drive:"/data/" + "maps".repeat(10), free:41e9}]
    var row = findChild(strip, "warnings-rows").itemAt(0)
    var text = findChild(row, "warning-action"), since = findChild(row, "warning-since")
    tryCompare(strip, "width", data.width)
    tryCompare(since, "visible", false)
    verifyLineLayout(row)
    compare(text.lineCount > 1, data.wrap)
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
    var name = findChild(row, "warning-subject"), action = findChild(row, "warning-action")
    tryCompare(row, "width", data.width - 2 * strip.inset)
    verify(name.lineCount > 1)
    compare(name.text, subject)
    compare(name.textFormat, Text.PlainText)
    verify(!findChild(row, "warning-since").visible)
    compare(action.y, name.height)
    compare(findChild(second, "warning-since").visible, !data.wrap)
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
    scroller.flick(0, -1200)
    tryVerify(function() { return scroller.contentY > 0 })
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
}
