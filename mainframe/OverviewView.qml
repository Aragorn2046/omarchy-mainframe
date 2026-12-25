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
  readonly property real driveUsageWidth: Math.ceil(usageMetrics.width) + 3
  readonly property real driveMinimumLabelWidth: Math.ceil(labelMetrics.width)
  readonly property real wideDiskWidth: Math.round(Math.max(0, width - 24 - 40) * 0.42)
  readonly property real wideDriveLabelWidth: Math.max(160, Math.min(200, wideDiskWidth * 0.30))
  readonly property bool wide: wideDiskWidth - wideDriveLabelWidth - 12 - driveUsageWidth >= 120
  readonly property real diskWidth: wide ? wideDiskWidth : Math.max(0, width - 24)
  readonly property real driveLabelWidth: wide ? wideDriveLabelWidth : Math.max(96, Math.min(200, diskWidth * 0.30))
  TextMetrics { id: usageMetrics; font.family: 'monospace'; font.pixelSize: 11; text: '9.99 TB / 9.99 TB  100% !!' }
  TextMetrics { id: labelMetrics; font.family: 'monospace'; font.pixelSize: 12; text: 'MMMMMMMM' }
  readonly property var needs: rows.map(function(row) {
    return StorageModel.cardNeed(row.view && row.view.filesystems ? row.view.filesystems.length : 0, root.wide)
  })
  readonly property var heights: StorageModel.cardHeights(scrollView.height, needs, 10)
  signal openMachine(int index)
  signal openStorage()
  property bool arrangeable: false
  signal arrangeRequested()
  function layoutFailures() {
    var failures = []
    for (var i = 0; i < repeater.count; i++) {
      var c = repeater.itemAt(i)
      if (c) {
        var reasons = c.layoutFailures()
        for (var j = 0; j < reasons.length; j++) failures.push("card " + i + ": " + reasons[j])
      }
    }
    return failures
  }
  function checkLayout() {
    var failures = 0
    for (var i = 0; i < repeater.count; i++) {
      var c = repeater.itemAt(i)
      if (c && c.hasOverflow()) failures++
    }
    return failures
  }
  ThemedButton {
    id: arrangeButton; objectName: 'overview-arrange'
    visible: root.arrangeable; anchors.right: parent.right; height: 22; padding: 2; leftPadding: 8; rightPadding: 8; font.pixelSize: 11
    ink: root.mutedInk; mutedInk: root.mutedInk; accent: root.accent; cardColor: root.cardColor; borderColor: root.borderColor
    focusPolicy: Qt.TabFocus; text: 'Arrange'; Accessible.name: 'Arrange machines'
    onClicked: root.arrangeRequested()
  }
  Flickable {
    id: scrollView
    anchors.fill: parent; anchors.topMargin: root.arrangeable ? arrangeButton.height + 8 : 0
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
          function layoutFailures() {
            var failures = []
            if (header.x + header.width > header.parent.width + 1 || uptime.truncated || uptime.paintedWidth > uptime.width + 1 ||
                uptime.x + uptime.width > header.width + 1 || header.childrenRect.x + header.childrenRect.width > header.width + 1) failures.push("header bounds")
            if (modelData.pending) return failures
            if (width > root.width + 1 || height < minimumHeight - 1 || body.y + body.height > body.parent.height + 1) failures.push("card bounds")
            if (cpuColumn.x + cpuColumn.width > body.width + 1 || cpuColumn.y + cpuColumn.height > body.height + 1) failures.push("cpu column bounds")
            if (cpuRow.x + cpuRow.width > cpuColumn.width + 1 || cpuRow.y + cpuRow.height > cpuColumn.height + 1) failures.push("cpu row bounds")
            if (cpuValue.truncated || cpuValue.paintedWidth > cpuValue.width + 1 || cpuValue.width < cpuValue.implicitWidth - 1 || cpuValue.x + cpuValue.width > cpuRow.width + 1) failures.push("cpu value clipped")
            if (cpuTemperature.visible && cpuTemperature.x + cpuTemperature.width > cpuRow.width + 1) failures.push("cpu temperature bounds")
            if (cpuSparkline.width <= 0 || cpuSparkline.height <= 0 || cpuSparkline.x + cpuSparkline.width > cpuColumn.width + 1 || cpuSparkline.y + cpuSparkline.height > cpuColumn.height + 1) failures.push("cpu sparkline bounds")
            if (coreStrip.x + coreStrip.width > cpuColumn.width + 1 || coreStrip.y + coreStrip.height > cpuColumn.height + 1 || coreStrip.childrenRect.x + coreStrip.childrenRect.width > coreStrip.width + 1) failures.push("cpu cores bounds")
            if (diskColumn.implicitHeight > diskColumn.height + 1 || diskColumn.x + diskColumn.width > body.width + 1 || diskColumn.y + diskColumn.height > body.height + 1) failures.push("disk column bounds")
            if (memoryColumn.implicitHeight > memoryColumn.height + 1 || memoryColumn.x + memoryColumn.width > body.width + 1 || memoryColumn.y + memoryColumn.height > body.height + 1) failures.push("memory column bounds")
            for (var i = 0; i < driveRepeater.count; i++) {
              var row = driveRepeater.itemAt(i)
              if (row) {
                var rowFailures = row.layoutFailures()
                for (var j = 0; j < rowFailures.length; j++) failures.push("drive " + i + ": " + rowFailures[j])
              }
            }
            return failures
          }
          function hasOverflow() { return layoutFailures().length > 0 }
          Layout.fillWidth: true
          Layout.minimumWidth: 0
          Layout.preferredHeight: root.heights[index] || minimumHeight
          radius: root.cyberStyle && root.cyberStyle.hudFrames ? 0 : 10; color: root.cardColor; border.width: root.cyberStyle && root.cyberStyle.hudFrames ? 0 : 1; border.color: root.borderColor; clip: true
          Loader { objectName: "cyber-hud-loader"; anchors.fill: parent; active: root.cyberStyle && root.cyberStyle.hudFrames; sourceComponent: Cyber.HudFrame { accent: root.accent } }
          ColumnLayout {
            anchors.fill: parent; anchors.margins: 12; spacing: 7
            RowLayout {
              id: header
              objectName: "overview-header"
              Layout.fillWidth: true
              Rectangle {
                width: 8; height: 8; radius: 4; color: card.modelData.status === 'connected' ? root.accent : root.mutedInk
                opacity: pulse.item ? pulse.item.opacity : 1
                Loader { id: pulse; objectName: "cyber-dot-loader"; active: root.visible && root.cyberStyle && root.cyberStyle.windowActive && root.cyberStyle.pulsingStatusDots; sourceComponent: Cyber.Pulse { sampleTick: root.cyberStyle.sampleTick } }
              }
              Text { objectName: 'overview-title'; text: Agents.safeHelp(card.modelData.name); color: root.ink; textFormat: Text.PlainText; font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 15; font.bold: true; elide: Text.ElideRight; Layout.fillWidth: true; Layout.minimumWidth: 0 }
              Text { objectName: 'overview-badge'; textFormat: Text.PlainText; text: card.modelData.badge || ''; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 12 }
              Text { id: uptime; objectName: 'overview-uptime'; textFormat: Text.PlainText; text: card.v && card.v.uptimeText ? card.v.uptimeText : ''; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 12 }
              Text { objectName: 'overview-status'; textFormat: Text.PlainText; text: Agents.safeHelp(card.modelData.statusText || (card.modelData.pending ? '' : (card.modelData.status || 'idle'))); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 12; elide: Text.ElideRight; Layout.maximumWidth: card.modelData.reachText ? implicitWidth : Math.max(100, header.width * 0.3) }
              Text {
                id: storageLink
                objectName: "overview-storage-open"
                visible: card.modelData.index === 0
                textFormat: Text.PlainText; text: 'Storage ›'; color: root.accent; font.family: 'monospace'; font.pixelSize: 12
                MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: root.openStorage() }
              }
            }
            GridLayout {
              id: body
              visible: !card.modelData.pending
              Layout.fillWidth: true; Layout.fillHeight: true; Layout.minimumWidth: 0
              columns: root.wide ? 3 : 2; columnSpacing: 20; rowSpacing: 7
              ColumnLayout {
                id: cpuColumn
                objectName: "overview-cpu"
                Layout.fillWidth: true; Layout.fillHeight: true; Layout.minimumWidth: 0
                Layout.preferredWidth: root.wide ? Math.round((root.width - 24 - 40) * 0.29) : 1; spacing: 4
                RowLayout {
                  id: cpuRow
                  objectName: "overview-cpu-row"
                  Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 0; clip: true
                  Cyber.DataText { id: cpuValue; cyberStyle: root.cyberStyle; objectName: "overview-cpu-value"; textFormat: Text.PlainText; sourceText: 'CPU  ' + (card.cpu ? card.cpu.percentText : '—'); color: root.ink; font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 14; Layout.minimumWidth: implicitWidth; Layout.preferredWidth: implicitWidth }
                  Text { id: cpuTemperature; objectName: "overview-cpu-temperature"; Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.preferredWidth: 0; elide: Text.ElideRight; textFormat: Text.PlainText; readonly property string temperatureText: card.cpu && typeof card.cpu.tempText === 'string' && card.cpu.tempText !== '—' && card.cpu.tempText !== 'n/a' ? card.cpu.tempText : ''; visible: temperatureText !== ''; text: temperatureText !== '' ? '  ' + temperatureText : ''; color: card.cpu && card.cpu.tempLevel === 'hot' ? root.critical : (card.cpu && card.cpu.tempLevel === 'warm' ? root.warning : root.ink); font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 14 }
                }
                Sparkline { id: cpuSparkline; cyberStyle: root.cyberStyle; objectName: "overview-cpu-sparkline"; Layout.fillWidth: true; Layout.fillHeight: true; Layout.minimumWidth: 0; Layout.minimumHeight: 20; samples: card.cpu ? card.cpu.history : []; strokeColor: root.accent; ink: root.ink; mutedInk: root.mutedInk; tooltipBg: root.cardColor; yMax: 100 }
                Row {
                  id: coreStrip
                  objectName: "overview-core-strip"
                  Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: Math.min(2, Math.max(0, (width - card.cores.length) / Math.max(1, card.cores.length - 1))); clip: true
                  Repeater {
                    objectName: "overview-cores-repeater"
                    model: card.cores.length
                    delegate: Rectangle {
                      required property int index
                      readonly property var modelData: card.cores[index] || ({percent: 0})
                      width: Math.max(0, Math.min(10, (coreStrip.width - Math.max(0, card.cores.length - 1) * coreStrip.spacing) / Math.max(1, card.cores.length)))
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
                Layout.fillWidth: true; Layout.fillHeight: true; Layout.minimumWidth: root.diskWidth; Layout.alignment: Qt.AlignTop
                Layout.preferredWidth: root.diskWidth
                Layout.maximumWidth: root.diskWidth
                Layout.columnSpan: root.wide ? 1 : 2
                spacing: 0
                Column {
                  Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 4
                  Text { objectName: "overview-no-storage"; textFormat: Text.PlainText; visible: card.disks.length === 0; text: 'No storage data'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; height: 16 }
                  Repeater {
                    id: driveRepeater
                    objectName: "overview-drives-repeater"
                    model: card.disks.length
                    delegate: Item {
                      id: driveRow
                      objectName: "overview-drive-row"
                      required property int index
                      readonly property var modelData: card.disks[index] || ({})
                      readonly property var cue: StorageModel.cue(modelData.used, modelData.total)
                      readonly property real fraction: cue.fraction
                      function layoutFailures() {
                        var failures = []
                        if (labelGroup.width < root.driveMinimumLabelWidth || label.width < root.driveMinimumLabelWidth - 1) failures.push("label too narrow")
                        if (root.wide && labelGroup.width < 160) failures.push("wide label group too narrow")
                        if (meter.width < (root.wide ? 120 : 40)) failures.push("meter too narrow")
                        if (usage.truncated || usage.paintedWidth > usage.width + 1) failures.push("usage truncated (" + Math.round(usage.paintedWidth) + "/" + Math.round(usage.width) + ", truncated=" + usage.truncated + ")")
                        if (labelGroup.x + labelGroup.width > width + 1 || bus.x + bus.width > labelGroup.width + 1 || label.x + label.width > labelGroup.width + 1 || meter.x + meter.width > width + 1 || usage.x + usage.width > width + 1) failures.push("row bounds")
                        return failures
                      }
                      width: parent.width; height: 16
                      Item {
                        id: labelGroup
                        objectName: "overview-drive-label-group"
                        width: root.driveLabelWidth; height: parent.height
                        Text { id: label; objectName: "overview-drive-label"; anchors.left: parent.left; anchors.right: bus.left; anchors.rightMargin: bus.visible && bus.width > 0 ? 4 : 0; anchors.verticalCenter: parent.verticalCenter; textFormat: Text.PlainText; text: Agents.safeHelp(StorageModel.rowLabel(driveRow.modelData)); color: root.ink; font.family: 'monospace'; font.pixelSize: 12; elide: Text.ElideMiddle }
                        Text { id: bus; objectName: "overview-drive-bus"; anchors.right: parent.right; anchors.verticalCenter: parent.verticalCenter; width: visible ? Math.min(implicitWidth, Math.max(0, parent.width - root.driveMinimumLabelWidth - 4)) : 0; horizontalAlignment: Text.AlignRight; elide: Text.ElideRight; textFormat: Text.PlainText; visible: !!driveRow.modelData.bus && driveRow.modelData.bus !== 'Internal'; text: Agents.safeHelp(driveRow.modelData.bus || ''); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10 }
                      }
                      Meter { id: meter; objectName: "overview-drive-meter"; anchors.left: labelGroup.right; anchors.leftMargin: 6; anchors.right: usage.left; anchors.rightMargin: 6; anchors.verticalCenter: parent.verticalCenter; height: 7; cyberStyle: root.cyberStyle; fraction: driveRow.fraction; fill: driveRow.fraction >= 0.95 ? root.critical : driveRow.fraction >= 0.85 ? root.warning : root.accent; track: root.track; critical: driveRow.fraction >= 0.95; warningInk: root.ink }
                      Text { id: usage; objectName: "overview-drive-usage"; anchors.right: parent.right; anchors.verticalCenter: parent.verticalCenter; width: root.driveUsageWidth; textFormat: Text.PlainText; horizontalAlignment: Text.AlignRight; text: Metrics.formatUsage(driveRow.modelData.used, driveRow.modelData.total) + '  ' + Math.round(driveRow.fraction * 100) + '%' + (driveRow.cue.symbol ? ' ' + driveRow.cue.symbol : ''); color: root.ink; font.family: 'monospace'; font.pixelSize: 11 }
                    }
                  }
                }
                Item { Layout.fillHeight: true; Layout.minimumHeight: 0; Layout.preferredHeight: 0 }
              }
            }
            ColumnLayout {
              objectName: "overview-pending"
              visible: card.modelData.pending === true
              Layout.fillWidth: true; Layout.fillHeight: true; spacing: 5
              Item { Layout.fillHeight: true }
              Text { Layout.fillWidth: true; horizontalAlignment: Text.AlignHCenter; textFormat: Text.PlainText; text: Agents.safeHelp(card.modelData.name) + ' is not set up yet'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 14; wrapMode: Text.WordWrap }
              Text { objectName: 'overview-pending-detail'; Layout.fillWidth: true; horizontalAlignment: Text.AlignHCenter; textFormat: Text.PlainText; text: Agents.safeHelp(card.modelData.detail || 'Mainframe will show it as soon as it answers over SSH.'); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.WordWrap; maximumLineCount: 2; elide: Text.ElideRight }
              Item { Layout.fillHeight: true }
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
