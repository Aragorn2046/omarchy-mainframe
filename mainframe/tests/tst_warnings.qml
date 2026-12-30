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

  ColumnLayout {
    id: layout
    width: 360
    spacing: 8
    Rectangle { height: 12; Layout.fillWidth: true }
    Mainframe.WarningStrip {
      id: strip
      Layout.fillWidth: true
      now: test.stamp
      ink: "#eeeeee"; mutedInk: "#888888"; critical: "#ff6666"; cardColor: "#202020"
    }
    Rectangle { id: following; height: 12; Layout.fillWidth: true }
  }

  function warning(subject, index) {
    return {id:"host:" + index, kind:"host", subject:subject, since:stamp}
  }

  function init() {
    layout.width = 360
    strip.warnings = []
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
    mouseClick(button)
    tryCompare(rows, "count", 5)
    compare(button.text, "Show fewer")
    mouseClick(button)
    tryCompare(rows, "count", 4)
  }

  function test_width_data() {
    return [{tag:"360", width:360, showSince:false}, {tag:"412", width:412, showSince:false},
            {tag:"867", width:867, showSince:true}, {tag:"1280", width:1280, showSince:true}]
  }

  function test_width(data) {
    layout.width = data.width
    strip.warnings = [{id:"disk:example", kind:"disk", subject:"Example machine", since:stamp,
      drive:"/data/" + "maps".repeat(10), free:41e9}]
    var row = findChild(strip, "warnings-rows").itemAt(0)
    var text = findChild(row, "warning-action"), since = findChild(row, "warning-since")
    tryCompare(strip, "width", data.width)
    tryCompare(since, "visible", data.showSince)
    verify(text.x + text.width <= row.width)
    verify(text.paintedWidth <= text.width + 1)
    compare(text.lineCount > 1, !data.showSince)
  }

  function test_long_plain_text() {
    var subject = "<b>" + "long".repeat(70) + "</b>"
    strip.warnings = [warning(subject, 0)]
    var row = findChild(strip, "warnings-rows").itemAt(0)
    var name = findChild(row, "warning-subject"), action = findChild(row, "warning-action")
    tryVerify(function() { return name.lineCount > 1 })
    compare(name.text, subject)
    compare(name.textFormat, Text.PlainText)
    verify(!findChild(row, "warning-since").visible)
    verify(name.paintedWidth <= row.width + 1)
    compare(action.y, name.height)
    verify(action.y + action.height <= row.height)
  }
}
