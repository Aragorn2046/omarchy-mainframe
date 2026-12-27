import QtQuick
import QtQuick.Layouts
import "lib/arrange.js" as Arrange

FocusScope {
  id: root
  property string title: 'ARRANGE'
  property var items: []
  property var arrangement: ({order:[], hidden:[]})
  property bool canHide: true
  property bool compact: width < 600
  property color ink: "#cacccc"; property color mutedInk: "#707880"; property color accent: "#7aa2f7"
  property color cardColor: "#171b22"; property color borderColor: "#14cacccc"
  // The host sets the new `arrangement` before this signal returns, also for `saveArrangement` in AgentsView.
  signal changed(var saved)
  signal close()
  // The list stays as it was when the panel opened, so new data never moves a row under the pointer.
  property var entries: []
  onItemsChanged: if (!entries.length) entries = Arrange.group(items)
  readonly property var rows: Arrange.apply(entries, arrangement)
  readonly property int rowHeight: compact ? 56 : 44
  readonly property int controlSize: compact ? 44 : 30
  property string dragId: ''
  readonly property int dragFrom: Arrange.find(rows, dragId)
  property real dragGrab: 0
  property real dragPointer: 0
  property real dragStart: 0
  property bool dragMoved: false
  readonly property real dragY: !dragMoved ? dragFrom * rowHeight : Math.max(0, Math.min((rows.length - 1) * rowHeight, list.contentY + dragPointer - dragGrab))
  readonly property var dragTargets: Arrange.moveTargets(rows, arrangement, dragFrom)
  readonly property int dragTo: {
    var closest = dragFrom, wanted = Math.round(dragY / rowHeight)
    dragTargets.forEach(function(index) {
      if (Math.abs(index - wanted) < Math.abs(closest - wanted)) closest = index
    })
    return closest
  }
  function shiftedIndex(index) {
    if (dragFrom < 0 || index === dragFrom) return index
    if (index > dragFrom && index <= dragTo) return index - 1
    if (index < dragFrom && index >= dragTo) return index + 1
    return index
  }
  function move(id, delta) { changed(Arrange.move(arrangement, entries, id, delta)) }
  function moveFrom(index, delta, control) {
    var id = rows[index].id, targets = Arrange.moveTargets(rows, arrangement, index)
    if (targets[targets.indexOf(index) + delta] === undefined) return
    move(id, delta)
    var row = repeater.itemAt(Arrange.find(rows, id))
    if (row) row.focusControl(control)
  }
  function drop() {
    if (dragFrom < 0) return
    var id = dragId, delta = dragTargets.indexOf(dragTo) - dragTargets.indexOf(dragFrom)
    dragId = ''
    if (delta !== 0) move(id, delta)
  }
  function showRow(index) {
    var top = index * rowHeight
    if (top < list.contentY) list.contentY = top
    else if (top + rowHeight > list.contentY + list.height) list.contentY = top + rowHeight - list.height
  }
  function focusFirst() { var row = repeater.itemAt(0); (row ? row.handleItem : resetButton).forceActiveFocus(Qt.TabFocusReason) }
  function takeFocus() { heading.focus = true; forceActiveFocus() }
  onVisibleChanged: if (visible) takeFocus(); else dragId = ''
  Component.onCompleted: if (visible) takeFocus()
  Keys.onEscapePressed: root.close()
  Accessible.role: Accessible.Dialog
  Accessible.name: title
  Rectangle { anchors.fill: parent; color: '#b0000000' }
  MouseArea { anchors.fill: parent; hoverEnabled: true; onWheel: function(wheel) { wheel.accepted = true } onClicked: root.close() }
  Timer {
    interval: 16; repeat: true; running: root.dragFrom >= 0 && root.dragMoved
    onTriggered: {
      var step = root.dragPointer < root.rowHeight / 2 ? -6 : root.dragPointer > list.height - root.rowHeight / 2 ? 6 : 0
      list.contentY = Math.max(0, Math.min(Math.max(0, list.contentHeight - list.height), list.contentY + step))
    }
  }
  Rectangle {
    id: panel; objectName: 'arrange-card'
    readonly property int inset: root.compact ? 12 : 20
    anchors.centerIn: parent
    width: Math.max(0, Math.min(parent.width - (root.compact ? 16 : 32), 560))
    height: Math.max(0, Math.min(parent.height - 32, heading.implicitHeight + list.contentHeight + footer.implicitHeight + 24 + 2 * inset))
    color: root.cardColor; border.color: root.borderColor; radius: 10
    MouseArea { anchors.fill: parent }
    ColumnLayout {
      anchors.fill: parent; anchors.margins: panel.inset; spacing: 12
      Text { id: heading; objectName: 'arrange-title'; Keys.onTabPressed: root.focusFirst(); Keys.onBacktabPressed: doneButton.forceActiveFocus(Qt.BacktabFocusReason); textFormat: Text.PlainText; text: root.title; color: root.ink; font.family: 'monospace'; font.pixelSize: 16; font.bold: true; Layout.fillWidth: true; elide: Text.ElideRight }
      Flickable {
        id: list; objectName: 'arrange-list'
        Layout.fillWidth: true; Layout.fillHeight: true; clip: true
        contentWidth: width; contentHeight: root.rows.length * root.rowHeight; boundsBehavior: Flickable.StopAtBounds
        Repeater {
          id: repeater; objectName: 'arrange-rows'; model: root.rows.length
          delegate: Rectangle {
            id: row; objectName: 'arrange-row'
            required property int index
            readonly property var item: root.rows[index]
            readonly property bool dragging: root.dragFrom === index
            readonly property bool shown: !root.canHide || !Arrange.isHidden(item, root.arrangement)
            readonly property var targets: Arrange.moveTargets(root.rows, root.arrangement, index)
            property alias handleItem: handle
            function focusControl(name) {
              var control = name === 'handle' || (!up.enabled && !down.enabled) ? handle : name === 'up' && up.enabled || !down.enabled ? up : down
              control.forceActiveFocus(Qt.TabFocusReason)
            }
            width: list.width; height: root.rowHeight; z: dragging ? 1 : 0
            y: dragging ? root.dragY : root.shiftedIndex(index) * root.rowHeight
            color: dragging ? Qt.lighter(root.cardColor, 1.3) : 'transparent'; radius: 4
            RowLayout {
              anchors.fill: parent; spacing: root.compact ? 4 : 8
              Rectangle {
                id: handle; objectName: 'arrange-handle'
                implicitWidth: root.compact ? 44 : 30; implicitHeight: root.controlSize; color: 'transparent'; radius: 4
                border.width: activeFocus ? 1 : 0; border.color: root.accent
                activeFocusOnTab: true
                Accessible.role: Accessible.Button; Accessible.focusable: true
                Accessible.name: 'Drag ' + row.item.name + ', or press Up or Down to move it'
                onActiveFocusChanged: if (activeFocus) root.showRow(row.index)
                Keys.onUpPressed: root.moveFrom(row.index, -1, 'handle')
                Keys.onDownPressed: root.moveFrom(row.index, 1, 'handle')
                Keys.onBacktabPressed: function(event) { if (row.index === 0) doneButton.forceActiveFocus(Qt.BacktabFocusReason); else event.accepted = false }
                Text { textFormat: Text.PlainText; anchors.centerIn: parent; text: '≡'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 18; Accessible.ignored: true }
              }
              ThemedCheckBox {
                id: check; objectName: 'arrange-check'
                visible: root.canHide; ink: root.ink; mutedInk: root.mutedInk; accent: root.accent; cardColor: root.cardColor; borderColor: root.borderColor
                Layout.preferredWidth: root.controlSize; Layout.preferredHeight: root.controlSize; leftPadding: (width - 18) / 2
                focusPolicy: Qt.StrongFocus
                Accessible.name: 'Show ' + row.item.name
                checked: row.shown
                onActiveFocusChanged: if (activeFocus) root.showRow(row.index)
                onClicked: {
                  root.changed(Arrange.setHidden(root.arrangement, root.entries, row.item.id, !checked))
                  checked = Qt.binding(function() { return row.shown })
                }
              }
              ColumnLayout {
                Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 1
                Text { objectName: 'arrange-name'; textFormat: Text.PlainText; Layout.fillWidth: true; Layout.minimumWidth: 0; text: row.item.name || ''; color: row.shown ? root.ink : root.mutedInk; font.family: 'monospace'; font.pixelSize: 14; elide: Text.ElideRight }
                Text { textFormat: Text.PlainText; Layout.fillWidth: true; Layout.minimumWidth: 0; visible: text !== ''; text: row.item.subtitle || ''; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; elide: Text.ElideRight }
              }
              ThemedButton {
                id: up; objectName: 'arrange-up'
                ink: root.ink; mutedInk: root.mutedInk; accent: root.accent; cardColor: root.cardColor; borderColor: root.borderColor
                Layout.preferredWidth: root.controlSize; Layout.preferredHeight: root.controlSize
                focusPolicy: Qt.StrongFocus
                text: '↑'; enabled: row.index > row.targets[0]; Accessible.name: 'Move ' + row.item.name + ' up'
                onActiveFocusChanged: if (activeFocus) root.showRow(row.index)
                onClicked: root.moveFrom(row.index, -1, 'up')
              }
              ThemedButton {
                id: down; objectName: 'arrange-down'
                ink: root.ink; mutedInk: root.mutedInk; accent: root.accent; cardColor: root.cardColor; borderColor: root.borderColor
                Layout.preferredWidth: root.controlSize; Layout.preferredHeight: root.controlSize
                focusPolicy: Qt.StrongFocus
                text: '↓'; enabled: row.index < row.targets[row.targets.length - 1]; Accessible.name: 'Move ' + row.item.name + ' down'
                onActiveFocusChanged: if (activeFocus) root.showRow(row.index)
                onClicked: root.moveFrom(row.index, 1, 'down')
              }
            }
            MouseArea {
              width: handle.width; height: parent.height; preventStealing: true; cursorShape: pressed ? Qt.ClosedHandCursor : Qt.OpenHandCursor
              onPressed: function(mouse) {
                root.dragStart = root.dragPointer = mapToItem(list, 0, mouse.y).y
                root.dragGrab = mouse.y
                root.dragMoved = false; root.dragId = row.item.id
              }
              onPositionChanged: function(mouse) {
                root.dragPointer = mapToItem(list, 0, mouse.y).y
                if (Math.abs(root.dragPointer - root.dragStart) > Application.styleHints.startDragDistance) root.dragMoved = true
              }
              onReleased: root.drop()
              onCanceled: root.dragId = ''
            }
          }
        }
      }
      RowLayout {
        id: footer; Layout.fillWidth: true; spacing: 8
        ThemedButton {
          id: resetButton; objectName: 'arrange-reset'
          ink: root.ink; mutedInk: root.mutedInk; accent: root.accent; cardColor: root.cardColor; borderColor: root.borderColor
          Layout.preferredHeight: root.controlSize; focusPolicy: Qt.StrongFocus
          text: 'Reset to default'; Accessible.name: text
          onClicked: root.changed(Arrange.reset(root.arrangement))
        }
        Item { Layout.fillWidth: true }
        ThemedButton {
          id: doneButton; objectName: 'arrange-done'
          ink: root.ink; mutedInk: root.mutedInk; accent: root.accent; cardColor: root.cardColor; borderColor: root.borderColor
          Layout.preferredHeight: root.controlSize; Layout.minimumWidth: root.compact ? 72 : 0; focusPolicy: Qt.StrongFocus
          text: 'Done'; Accessible.name: text
          Keys.onTabPressed: root.focusFirst()
          onClicked: root.close()
        }
      }
    }
  }
}
