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
  property color accent
  property string driveOpenText: ""
  property int toggleHeight: 0
  property bool expanded: false
  readonly property int shownCount: expanded ? warnings.length : Math.min(4, warnings.length)
  readonly property int inset: 10
  signal opened(var warning)
  onWarningsChanged: if (warnings.length <= 4 && expanded) {
    expanded = false
    scroller.cancelFlick()
    scroller.contentY = 0
  }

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
        TapHandler {
          id: tap
          gesturePolicy: TapHandler.DragThreshold
          property string warningId: ""
          onPressedChanged: if (pressed) {
            var row = rows.childAt(point.position.x, point.position.y)
            warningId = row && row.warning ? row.warning.id : ""
          }
          onTapped: {
            var warning = root.warnings.find(function(item) { return item.id === tap.warningId })
            if (warning) root.opened(warning)
          }
        }
        Repeater {
          objectName: "warnings-rows"
          model: root.shownCount
          delegate: Rectangle {
            id: row
            objectName: "warning-line"
            required property int index
            readonly property var warning: root.warnings[index]
            readonly property var wording: warning ? Warnings.line(warning, root.now) : ({title:"", detail:"", open:""})
            width: rows.width
            height: Math.max(root.toggleHeight, copy.implicitHeight + 10)
            radius: 4
            color: hover.hovered || (tap.pressed && warning && warning.id === tap.warningId) ?
              Qt.rgba(root.ink.r, root.ink.g, root.ink.b, 0.1) : "transparent"
            Accessible.role: Accessible.Button
            Accessible.name: wording.title + ". " + wording.detail
            Accessible.onPressAction: if (warning) root.opened(warning)

            HoverHandler { id: hover; cursorShape: Qt.PointingHandCursor }

            Column {
              id: copy
              anchors.left: parent.left
              anchors.right: action.left
              anchors.leftMargin: 6
              anchors.rightMargin: 8
              anchors.verticalCenter: parent.verticalCenter
              spacing: 2

              Text {
                objectName: "warning-title"
                width: parent.width
                text: row.wording.title
                textFormat: Text.PlainText
                wrapMode: Text.Wrap
                color: root.ink
                font.family: "monospace"
                font.pixelSize: 12
                font.bold: true
                Accessible.ignored: true
              }
              Text {
                objectName: "warning-detail"
                width: parent.width
                text: row.wording.detail
                textFormat: Text.PlainText
                wrapMode: Text.Wrap
                color: root.mutedInk
                font.family: "monospace"
                font.pixelSize: 12
                Accessible.ignored: true
              }
            }
            Text {
              id: action
              objectName: "warning-action"
              anchors.right: parent.right
              anchors.rightMargin: 6
              anchors.verticalCenter: parent.verticalCenter
              text: root.width < 520 ? "›" :
                (row.warning && row.warning.kind === "disk" && root.driveOpenText ? root.driveOpenText : row.wording.open) + " ›"
              textFormat: Text.PlainText
              color: root.accent
              font.family: "monospace"
              font.pixelSize: 12
              Accessible.ignored: true
            }
          }
        }
      }
    }

    PageButton {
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
        scroller.cancelFlick()
        scroller.contentY = 0
      }
    }
  }
}
