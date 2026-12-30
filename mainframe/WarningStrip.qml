import QtQuick
import QtQuick.Layouts
import "lib/warnings.js" as Warnings

Rectangle {
  id: root
  property var warnings: []
  property double now: 0
  property color ink
  property color mutedInk
  property color cardColor
  property color critical
  property int toggleHeight: 0
  property bool expanded: false
  readonly property int shownCount: expanded ? warnings.length : Math.min(4, warnings.length)
  readonly property int inset: 10
  onWarningsChanged: if (warnings.length <= 4) expanded = false

  visible: warnings.length > 0
  implicitHeight: warnings.length ? body.implicitHeight + 2 * inset : 0
  color: cardColor
  border.color: critical
  radius: 6

  ColumnLayout {
    id: body
    anchors.fill: parent
    anchors.margins: root.inset
    spacing: 5

    Text {
      objectName: "warnings-heading"
      textFormat: Text.PlainText
      text: "Needs attention · " + root.warnings.length
      color: root.critical
      font.family: "monospace"
      font.pixelSize: 13
      font.bold: true
    }

    Flickable {
      id: scroller
      objectName: "warnings-scroll"
      Layout.fillWidth: true
      Layout.fillHeight: true
      Layout.preferredHeight: rows.implicitHeight
      contentWidth: width
      contentHeight: rows.implicitHeight
      clip: true
      interactive: contentHeight > height
      boundsBehavior: Flickable.StopAtBounds

      Column {
        id: rows
        width: scroller.width
        spacing: 4
        Repeater {
          objectName: "warnings-rows"
          model: root.shownCount
          delegate: Item {
            id: row
            objectName: "warning-line"
            required property int index
            readonly property var warning: root.warnings[index]
            readonly property var wording: warning ? Warnings.line(warning, root.now) : ({text:"", since:""})
            readonly property int gap: 8
            readonly property bool showSince: since.text !== "" && subject.implicitWidth + action.implicitWidth + since.implicitWidth + 2 * gap <= width
            readonly property bool stack: subject.implicitWidth + action.implicitWidth + gap > width && subject.implicitWidth > width / 2
            width: rows.width
            height: Math.max(subject.height, action.y + action.height, since.visible ? since.height : 0)
            Accessible.role: Accessible.StaticText
            Accessible.name: subject.text + " " + action.text + (since.text ? ", " + since.text : "")

            Text {
              id: subject
              objectName: "warning-subject"
              width: Math.min(implicitWidth, row.width)
              text: row.warning ? row.warning.subject : ""
              textFormat: Text.PlainText
              wrapMode: Text.Wrap
              color: root.ink
              font.family: "monospace"
              font.pixelSize: 12
              font.bold: true
              Accessible.ignored: true
            }
            Text {
              id: action
              objectName: "warning-action"
              x: row.stack ? 0 : subject.width + row.gap
              y: row.stack ? subject.height : 0
              width: Math.max(0, row.width - x - (row.showSince ? since.width + row.gap : 0))
              text: row.wording.text
              textFormat: Text.PlainText
              wrapMode: Text.Wrap
              color: root.ink
              font.family: "monospace"
              font.pixelSize: 12
              Accessible.ignored: true
            }
            Text {
              id: since
              objectName: "warning-since"
              anchors.right: parent.right
              visible: row.showSince
              text: row.wording.since
              textFormat: Text.PlainText
              color: root.mutedInk
              font.family: "monospace"
              font.pixelSize: 12
              Accessible.ignored: true
            }
          }
        }
      }
    }

    ThemedButton {
      objectName: "warnings-toggle"
      Layout.minimumHeight: root.toggleHeight
      visible: root.warnings.length > 4
      text: root.expanded ? "Show fewer" : "and " + (root.warnings.length - 4) + " more"
      ink: root.ink
      mutedInk: root.mutedInk
      accent: root.critical
      cardColor: root.cardColor
      borderColor: root.critical
      font.pixelSize: 12
      onClicked: {
        root.expanded = !root.expanded
        scroller.contentY = 0
      }
    }
  }
}
