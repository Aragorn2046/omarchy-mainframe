import QtQuick
import QtQuick.Layouts
import "cyber" as Cyber
import "lib/agents.js" as Agents
import "lib/metrics.js" as Metrics
import "lib/fleet_storage.js" as StorageModel

Item {
  id: root
  property var cyberStyle: null
  property alias flick: scrollView
  property var rows: []
  property color ink; property color mutedInk; property color accent; property color secondary
  property color cardColor; property color borderColor; property color track
  property color warning; property color critical
  readonly property bool wide: width >= 820
  readonly property var needs: rows.map(function(row) {
    return StorageModel.cardNeed(row.view && row.view.filesystems ? row.view.filesystems.length : 0, root.wide)
  })
  readonly property var heights: StorageModel.cardHeights(height, needs, 10)
  signal openMachine(int index)
  signal openStorage()
  function checkLayout() {
    var failures = 0
    for (var i = 0; i < repeater.count; i++) {
      var c = repeater.itemAt(i)
      if (c && c.hasOverflow()) failures++
    }
    return failures
  }
  Flickable {
    id: scrollView
    anchors.fill: parent
    contentWidth: width
    contentHeight: Math.max(height, column.implicitHeight)
    clip: true
    ColumnLayout {
      id: column
      width: parent.width
      spacing: 10
      Repeater {
        id: repeater
        objectName: "overview-repeater"
        model: root.rows.length
        delegate: Rectangle {
          id: card
          objectName: "overview-machine-card"
          required property int index
          readonly property var modelData: root.rows[index] || ({})
          readonly property var v: modelData.view || null
          readonly property var cpu: v && v.cpu ? v.cpu : null
          readonly property var cores: (cpu && cpu.cores) || []
          readonly property var mem: v && v.mem ? v.mem : null
          readonly property var disks: v && v.filesystems ? v.filesystems : []
          readonly property real minimumHeight: StorageModel.cardNeed(disks.length, root.wide)
          function hasOverflow() {
            if (width > root.width + 1 || height < minimumHeight - 1 || body.y + body.height > body.parent.height + 1) return true
            if (diskColumn.implicitHeight > diskColumn.height + 1 || diskColumn.x + diskColumn.width > body.width + 1 || diskColumn.y + diskColumn.height > body.height + 1) return true
            if (memoryColumn.implicitHeight > memoryColumn.height + 1 || memoryColumn.x + memoryColumn.width > body.width + 1 || memoryColumn.y + memoryColumn.height > body.height + 1) return true
            for (var i = 0; i < driveRepeater.count; i++) {
              var row = driveRepeater.itemAt(i)
              if (row && row.hasOverflow()) return true
            }
            return false
          }
          Layout.fillWidth: true
          Layout.minimumWidth: 0
          Layout.preferredHeight: root.heights[index] || minimumHeight
          radius: root.cyberStyle && root.cyberStyle.hudFrames ? 0 : 10; color: root.cardColor; border.width: root.cyberStyle && root.cyberStyle.hudFrames ? 0 : 1; border.color: root.borderColor; clip: true
          Loader { objectName: "cyber-hud-loader"; anchors.fill: parent; active: root.cyberStyle && root.cyberStyle.hudFrames; sourceComponent: Cyber.HudFrame { accent: root.accent } }
          ColumnLayout {
            anchors.fill: parent; anchors.margins: 12; spacing: 7
            RowLayout {
              Layout.fillWidth: true
              Rectangle {
                width: 8; height: 8; radius: 4; color: card.modelData.status === 'connected' ? root.accent : root.mutedInk
                opacity: pulse.item ? pulse.item.opacity : 1
                Loader { id: pulse; objectName: "cyber-dot-loader"; active: root.visible && root.cyberStyle && root.cyberStyle.windowActive && root.cyberStyle.pulsingStatusDots; sourceComponent: Cyber.Pulse { sampleTick: root.cyberStyle.sampleTick } }
              }
              Text { objectName: 'overview-title'; text: Agents.safeHelp(card.modelData.name); color: root.ink; textFormat: Text.PlainText; font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 15; font.bold: true; elide: Text.ElideRight; Layout.fillWidth: true }
              Text { objectName: 'overview-badge'; textFormat: Text.PlainText; text: card.modelData.badge || ''; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 12 }
              Text { textFormat: Text.PlainText; text: card.modelData.status || 'idle'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 12 }
              Text {
                id: storageLink
                objectName: "overview-storage-open"
                visible: card.index === 0
                textFormat: Text.PlainText; text: 'Storage ›'; color: root.accent; font.family: 'monospace'; font.pixelSize: 12
                MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: root.openStorage() }
              }
            }
            GridLayout {
              id: body
              Layout.fillWidth: true; Layout.fillHeight: true; Layout.minimumWidth: 0
              columns: root.wide ? 3 : 2; columnSpacing: 20; rowSpacing: 7
              ColumnLayout {
                Layout.fillWidth: true; Layout.fillHeight: true; Layout.minimumWidth: 0
                Layout.preferredWidth: root.wide ? Math.round((root.width - 24 - 40) * 0.29) : 1; spacing: 4
                RowLayout {
                  objectName: "overview-cpu-row"
                  Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 0; clip: true
                  Cyber.DataText { cyberStyle: root.cyberStyle; objectName: "overview-cpu-value"; textFormat: Text.PlainText; sourceText: 'CPU  ' + (card.cpu ? card.cpu.percentText : '—'); color: root.ink; font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 14; Layout.minimumWidth: implicitWidth; Layout.preferredWidth: implicitWidth }
                  Text { objectName: "overview-cpu-temperature"; Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.preferredWidth: 0; elide: Text.ElideRight; textFormat: Text.PlainText; readonly property string temperatureText: card.cpu && typeof card.cpu.tempText === 'string' && card.cpu.tempText !== '—' && card.cpu.tempText !== 'n/a' ? card.cpu.tempText : ''; visible: temperatureText !== ''; text: temperatureText !== '' ? '  ' + temperatureText : ''; color: card.cpu && card.cpu.tempLevel === 'hot' ? root.critical : (card.cpu && card.cpu.tempLevel === 'warm' ? root.warning : root.ink); font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 14 }
                }
                Sparkline { cyberStyle: root.cyberStyle; objectName: "overview-cpu-sparkline"; Layout.fillWidth: true; Layout.fillHeight: true; Layout.minimumHeight: 20; samples: card.cpu ? card.cpu.history : []; strokeColor: root.accent; ink: root.ink; mutedInk: root.mutedInk; tooltipBg: root.cardColor; yMax: 100 }
                Row {
                  Layout.fillWidth: true; spacing: 2; clip: true
                  Repeater {
                    objectName: "overview-cores-repeater"
                    model: card.cores.length
                    delegate: Rectangle {
                      required property int index
                      readonly property var modelData: card.cores[index] || ({percent: 0})
                      width: Math.max(1, Math.min(10, (parent.width - Math.max(0, card.cores.length - 1) * 2) / Math.max(1, card.cores.length)))
                      height: 7; color: root.accent; opacity: Math.max(0.15, Math.min(1, (Number(modelData.percent) || 0) / 100))
                    }
                  }
                }
              }
              ColumnLayout {
                id: memoryColumn
                objectName: "overview-memory"
                Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.alignment: Qt.AlignTop
                Layout.preferredWidth: root.wide ? Math.round((root.width - 24 - 40) * 0.29) : 1; spacing: 6
                Text { textFormat: Text.PlainText; Layout.fillWidth: true; text: 'MEM  ' + (card.mem ? card.mem.usedText : '—'); color: root.ink; font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 14; elide: Text.ElideRight }
                Text { textFormat: Text.PlainText; text: card.mem && card.mem.usedText !== '—' && card.mem.usedText !== 'n/a' ? Math.round(card.mem.fraction * 100) + '%' : '—'; color: root.ink; font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 14 }
                Meter { cyberStyle: root.cyberStyle; Layout.fillWidth: true; implicitHeight: 7; fraction: card.mem ? card.mem.fraction : 0; fill: root.secondary; track: root.track; critical: false }
                Text { textFormat: Text.PlainText; Layout.fillWidth: true; text: 'swap  ' + (card.mem ? card.mem.swapText : '—'); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; elide: Text.ElideRight }
              }
              ColumnLayout {
                id: diskColumn
                objectName: "overview-disks"
                Layout.fillWidth: true; Layout.fillHeight: true; Layout.minimumWidth: 0; Layout.alignment: Qt.AlignTop
                Layout.preferredWidth: Math.round((root.width - 24 - 40) * 0.42)
                Layout.columnSpan: root.wide ? 1 : 2
                spacing: 0
                Column {
                  Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 4
                  Text { objectName: "overview-no-storage"; textFormat: Text.PlainText; visible: card.disks.length === 0; text: 'No storage data'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; height: 16 }
                  Repeater {
                    id: driveRepeater
                    objectName: "overview-drives-repeater"
                    model: card.disks.length
                    delegate: RowLayout {
                      id: driveRow
                      objectName: "overview-drive-row"
                      required property int index
                      readonly property var modelData: card.disks[index] || ({})
                      readonly property var cue: StorageModel.cue(modelData.used, modelData.total)
                      readonly property real fraction: cue.fraction
                      function hasOverflow() {
                        return usage.truncated || usage.paintedWidth > usage.width + 1 || meter.width < 23 || meter.x + meter.width > width + 1 || usage.x + usage.width > width + 1 || bus.x + bus.width > width + 1 || label.x + label.width > width + 1
                      }
                      width: parent.width; height: 16; spacing: 6
                      Text { id: label; objectName: "overview-drive-label"; textFormat: Text.PlainText; Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.preferredWidth: Math.min(160, implicitWidth); Layout.maximumWidth: 160; text: Agents.safeHelp(StorageModel.rowLabel(driveRow.modelData)); color: root.ink; font.family: 'monospace'; font.pixelSize: 12; elide: Text.ElideMiddle }
                      Text { id: bus; objectName: "overview-drive-bus"; textFormat: Text.PlainText; visible: !!driveRow.modelData.bus && driveRow.modelData.bus !== 'Internal'; text: Agents.safeHelp(driveRow.modelData.bus || ''); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10 }
                      Meter { id: meter; objectName: "overview-drive-meter"; cyberStyle: root.cyberStyle; Layout.fillWidth: true; Layout.minimumWidth: 23; Layout.preferredWidth: 48; implicitHeight: 7; fraction: driveRow.fraction; fill: driveRow.fraction >= 0.95 ? root.critical : driveRow.fraction >= 0.85 ? root.warning : root.accent; track: root.track; critical: driveRow.fraction >= 0.95; warningInk: root.ink }
                      Text { id: usage; objectName: "overview-drive-usage"; textFormat: Text.PlainText; horizontalAlignment: Text.AlignRight; text: Metrics.formatUsage(driveRow.modelData.used, driveRow.modelData.total) + '  ' + Math.round(driveRow.fraction * 100) + '%' + (driveRow.cue.symbol ? ' ' + driveRow.cue.symbol : ''); color: root.ink; font.family: 'monospace'; font.pixelSize: 11; Layout.minimumWidth: implicitWidth; Layout.preferredWidth: implicitWidth }
                    }
                  }
                }
                Item { Layout.fillHeight: true; Layout.minimumHeight: 0; Layout.preferredHeight: 0 }
              }
            }
          }
          MouseArea { anchors.fill: parent; z: -1; onClicked: root.openMachine(card.modelData.index) }
          TapHandler {
            onTapped: function(point) {
              var p = card.mapToItem(storageLink, point.position.x, point.position.y)
              if (storageLink.visible && p.x >= 0 && p.y >= 0 && p.x <= storageLink.width && p.y <= storageLink.height) return
              root.openMachine(card.modelData.index)
            }
          }
        }
      }
    }
  }
}
