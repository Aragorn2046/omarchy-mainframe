import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui as Ui
import "Model.js" as Model

// This file is Panel.qml. An unqualified Panel can resolve to this document
// through the directory import and instantiate itself. Ui.Panel is the shell type.
Ui.Panel {
  id: root
  moduleName: "io.github.aragorn2046.mainframe"
  ipcTarget: "io.github.aragorn2046.mainframe"
  manageIpc: false

  property var anchorItem: null
  property var hostWidget: null
  property bool sticky: false
  property var sampleState: null
  property var discovered: null
  property double discoveredAt: 0
  property var planned: null
  property var view: Model.emptyView()
  property string dfTextCache: ""
  property double dfCachedAt: -1
  property int cpuEpoch: 0
  property int cpuLoadEpoch: -1
  property bool appCheckWanted: false
  property string fullAppState: "unknown"

  readonly property bool cpuLabelShown: !!settings && settings.showCpu === true && !(bar && bar.vertical)
  readonly property color fg: bar ? bar.foreground : Commons.Color.foreground
  readonly property color muted: Qt.darker(fg, 1.45)
  readonly property color track: Qt.rgba(fg.r, fg.g, fg.b, 0.16)
  readonly property string fontFamily: bar ? bar.fontFamily : Style.font.family
  readonly property string cpuText: Model.formatPercent(view ? view.cpuPercent : null)
  readonly property int labelWidth: Style.space(76)
  readonly property int columnGap: Style.space(8)
  readonly property int pairMinWidth: Math.ceil(Math.max(rateMetrics.advanceWidth, rateMetrics.boundingRect.width)) + 2
  readonly property int diskPercentWidth: Math.ceil(Math.max(percentMetrics.advanceWidth, percentMetrics.boundingRect.width)) + 2
  readonly property int cardContentWidth: Math.max(
    Style.space(340),
    labelWidth + columnGap * 3 + pairMinWidth * 2 + diskPercentWidth
  )
  readonly property bool pointerInside: popup.containsMouse
  readonly property bool popupVisible: popup.visible
  readonly property string probePath: localPath("probe.sh")
  readonly property var fullWindowCheck: Model.fullWindowCheck(localPath("../mainframe"),
    Quickshell.env("HOME"), Quickshell.env("XDG_CONFIG_HOME"))
  readonly property var coreLevels: {
    var src = view && view.cores ? view.cores : []
    var out = []
    var i
    for (i = 0; i < src.length; i++) {
      var value = src[i]
      if (value == null || !isFinite(Number(value))) out.push(-1)
      else out.push(Number(value))
    }
    return out
  }
  readonly property int coreGap: coreLevels.length > 32 ? 1 : 2
  readonly property int coreSlot: {
    var n = coreLevels.length
    if (n < 1) return 0
    var inner = column.width - coreGap * Math.max(0, n - 1)
    if (!(inner >= n)) return 1
    return Math.max(1, Math.min(8, Math.floor(inner / n)))
  }

  function localPath(relative) {
    var url = String(Qt.resolvedUrl(relative))
    if (url.indexOf("file://") === 0) return decodeURIComponent(url.slice(7))
    return ""
  }

  function mapRead(files, path) {
    if (!path || !files) return ""
    if (Object.prototype.hasOwnProperty.call(files, path)) return String(files[path])
    return ""
  }

  function btrfsText(files, paths, primaryKey, fallbackKey) {
    if (!paths || !paths.btrfs) return ""
    var primary = mapRead(files, paths.btrfs[primaryKey])
    if (String(primary).replace(/^\s+|\s+$/g, "") !== "") return primary
    return mapRead(files, paths.btrfs[fallbackKey])
  }

  function rememberIdle(path) {
    var found = planned
    if (!found || !found.gpu || !path || found.gpu.idlePath) return
    found.gpu.idlePath = path
    found.gpu.deferIdle = false
  }

  function applyView(next) {
    view = next
    if (!sampleState) return
    sampleState = Model.clonePrev(sampleState, next)
  }

  function viewWithDisk(src, pct) {
    var base = src || Model.emptyView()
    var cores = []
    var existing = base.cores || []
    var i
    for (i = 0; i < existing.length; i++) cores.push(existing[i])
    return {
      cpuPercent: base.cpuPercent,
      cores: cores,
      tempC: base.tempC,
      memUsed: base.memUsed,
      memTotal: base.memTotal,
      memPercent: base.memPercent,
      gpuPercent: base.gpuPercent,
      gpuState: base.gpuState || "pending",
      netRx: base.netRx,
      netTx: base.netTx,
      diskRead: base.diskRead,
      diskWrite: base.diskWrite,
      diskPercent: pct,
      battery: base.battery
    }
  }

  function applySample(dump) {
    try {
      var files = dump.files
      var paths = planned || Model.emptyDiscovery()
      var gpu = paths.gpu
      var gpuRuntime = ""
      var gpuIdle = ""
      var gpuBusy = ""
      var gpuIdlePath = ""
      if (gpu && gpu.kind) {
        gpuRuntime = mapRead(files, Model.runtimePath(gpu.card))
        if (!Model.gpuSkipsResidency(gpuRuntime)) {
          if (gpu.kind === "amdgpu") gpuBusy = mapRead(files, gpu.busyPath)
          else {
            var resolved = Model.resolveGpuIdle(gpu, function(path) { return mapRead(files, path) })
            gpuIdle = resolved.text
            gpuIdlePath = resolved.path
            if (resolved.path) rememberIdle(resolved.path)
          }
        }
      }
      var input = {
        stat: mapRead(files, "/proc/stat"),
        meminfo: mapRead(files, "/proc/meminfo"),
        netdev: mapRead(files, "/proc/net/dev"),
        netHardware: dump.hardware,
        netAt: dump.times["/proc/net/dev"],
        diskstats: mapRead(files, "/proc/diskstats"),
        diskAt: dump.times["/proc/diskstats"],
        diskName: paths.diskName || "",
        tempMilli: paths.tempPath ? mapRead(files, paths.tempPath) : "",
        gpuKind: gpu && gpu.kind ? gpu.kind : "",
        gpuPending: !planned,
        gpuIdle: gpuIdle,
        gpuAt: dump.times[gpuIdlePath],
        gpuBusy: gpuBusy,
        gpuRuntime: gpuRuntime,
        batteryPresent: !!(paths.batteryCapacityPath || paths.batteryStatusPath),
        batteryCapacity: paths.batteryCapacityPath ? mapRead(files, paths.batteryCapacityPath) : "",
        batteryStatus: paths.batteryStatusPath ? mapRead(files, paths.batteryStatusPath) : "",
        diskSize: "",
        btrfsData: "",
        btrfsMeta: "",
        btrfsSystem: "",
        dfText: dfTextCache,
        cpuOnly: false
      }
      if (!dfTextCache && paths.btrfs) {
        input.diskSize = paths.diskSizePath ? mapRead(files, paths.diskSizePath) : ""
        input.btrfsData = btrfsText(files, paths, "dataPath", "dataFallback")
        input.btrfsMeta = btrfsText(files, paths, "metaPath", "metaFallback")
        input.btrfsSystem = btrfsText(files, paths, "systemPath", "systemFallback")
      }
      var result = Model.assemble(input, sampleState, Date.now())
      sampleState = result.prev
      view = result.view
    } catch (e) {
    }
  }

  function startBatch() {
    if (!opened || batchReader.running || !probePath) return
    var plan = Model.samplePlan(discovered, dfTextCache !== "")
    var args = ["bash", probePath, "sample"]
    var i
    if (plan.runtime) args.push("--rt", plan.runtime)
    for (i = 0; i < plan.gated.length; i++) args.push("--gated", plan.gated[i])
    for (i = 0; i < plan.files.length; i++) args.push("--file", plan.files[i])
    planned = discovered
    batchReader.launch(args)
  }

  function finishBatch(text) {
    var dump = Model.parseFileDump(text)
    applySample(dump)
    if (planned !== discovered) Qt.callLater(startBatch)
    else if (Model.pathGone(discovered, dump, Date.now() - discoveredAt)) startDiscovery()
  }

  function startDiscovery() {
    if (probePath) discoveryReader.launch(["bash", probePath, "discover"])
  }

  function finishDiscovery(text) {
    var dump = Model.parseFileDump(text)
    discovered = Model.discoverPaths(function(path) { return mapRead(dump.files, path) }, dump.uuids, dump.root)
    discoveredAt = Date.now()
    startBatch()
  }

  function finishDf(text) {
    var pct = Model.parseDfUsage(text)
    if (pct == null) {
      failDf()
      return
    }
    dfTextCache = text
    dfCachedAt = Date.now()
    applyView(viewWithDisk(view, pct))
  }

  function failDf() {
    if (!dfTextCache) return
    dfTextCache = ""
    dfCachedAt = -1
    applyView(viewWithDisk(view, null))
  }

  function sampleFull() {
    startBatch()
    if (!discovered) startDiscovery()
    if (!Model.dfCacheFresh(dfCachedAt, Date.now())) dfReader.launch(["df", "-B1", "--output=size,used", "/"])
  }

  function takeCpu(text) {
    if (cpuLoadEpoch !== cpuEpoch) return
    cpuLoadEpoch = -1
    cpuStall.stop()
    if (opened || !cpuLabelShown) return
    try {
      var result = Model.assemble({
        stat: text,
        cpuOnly: true
      }, sampleState, Date.now())
      sampleState = result.prev
      view = result.view
    } catch (e) {
    }
  }

  function sampleCpu() {
    if (opened || !cpuLabelShown) return
    if (cpuStall.running) return
    cpuEpoch = cpuEpoch + 1
    cpuLoadEpoch = cpuEpoch
    cpuStall.restart()
    if (cpuFile.path !== "/proc/stat") cpuFile.path = "/proc/stat"
    cpuFile.reload()
  }

  function failCpu() {
    if (cpuLoadEpoch !== cpuEpoch) return
    cpuLoadEpoch = -1
    cpuStall.stop()
  }

  function startAppCheck() {
    fullAppState = "unknown"
    if (appCheckProc.running || !fullWindowCheck.length) return
    appCheckWanted = true
    appCheckProc.command = fullWindowCheck
    appCheckProc.running = true
  }

  onOpenedChanged: {
    if (opened) {
      cpuEpoch = cpuEpoch + 1
      cpuLoadEpoch = -1
      cpuStall.stop()
      if (!cpuLabelShown) sampleState = Model.dropRateBaseline(sampleState)
      startAppCheck()
      return
    }
    discoveryReader.abandon()
    batchReader.abandon()
    dfReader.abandon()
    appCheckWanted = false
    appCheckProc.running = false
    sampleState = Model.dropRateBaseline(sampleState)
    if (sampleState) view = sampleState.view
  }

  Timer {
    id: sampleTimer
    interval: 2000
    repeat: true
    running: root.opened
    triggeredOnStart: true
    onTriggered: root.sampleFull()
  }

  Timer {
    id: cpuTimer
    interval: 5000
    repeat: true
    running: root.cpuLabelShown && !root.opened
    triggeredOnStart: true
    onTriggered: root.sampleCpu()
  }

  Timer {
    id: cpuStall
    interval: 1500
    repeat: false
    onTriggered: {
      root.cpuEpoch = root.cpuEpoch + 1
      root.cpuLoadEpoch = -1
    }
  }

  // Quickshell keeps Process.running true until the process is really gone, so
  // a reader stuck in the kernel also holds back its own successor.
  component Reader: Process {
    id: reader
    property int limit: 1500
    property bool wanted: false
    property string output: ""
    property int failures: 0
    property double retryAt: 0
    signal finished(string text)
    signal failed()

    function launch(args) {
      if (running || Date.now() < retryAt) return
      output = ""
      wanted = true
      command = args
      running = true
      stall.restart()
    }

    function abandon() {
      wanted = false
      output = ""
      stall.stop()
      running = false
    }

    function backOff() {
      failures = failures + 1
      retryAt = Date.now() + Model.backoffMs(failures)
    }

    property Timer stall: Timer {
      interval: reader.limit
      onTriggered: {
        reader.abandon()
        reader.backOff()
        reader.failed()
      }
    }

    stdout: SplitParser {
      onRead: function(line) { if (reader.wanted) reader.output = reader.output + line + "\n" }
    }
    onExited: function(exitCode) {
      if (!wanted) return
      var text = output
      abandon()
      if (exitCode !== 0) {
        backOff()
        failed()
        return
      }
      failures = 0
      finished(text)
    }
  }

  Reader {
    id: discoveryReader
    limit: 5000
    onFinished: function(text) { root.finishDiscovery(text) }
  }

  Reader {
    id: batchReader
    onFinished: function(text) { root.finishBatch(text) }
  }

  Reader {
    id: dfReader
    onFinished: function(text) { root.finishDf(text) }
    onFailed: root.failDf()
  }

  Process {
    id: appCheckProc
    onExited: function(exitCode) {
      if (!root.appCheckWanted) return
      root.appCheckWanted = false
      if (exitCode === 0) root.fullAppState = "installed"
      else if (exitCode === 1) root.fullAppState = "missing"
      else root.fullAppState = "unknown"
    }
  }

  FileView {
    id: cpuFile
    blockLoading: false
    blockAllReads: false
    preload: false
    printErrors: false
    watchChanges: false
    path: ""
    onLoaded: root.takeCpu(text())
    onLoadFailed: root.failCpu()
  }

  TextMetrics {
    id: rateMetrics
    font.family: root.fontFamily
    font.pixelSize: Style.font.body
    text: "Write 1023 MB/s"
  }

  TextMetrics {
    id: percentMetrics
    font.family: root.fontFamily
    font.pixelSize: Style.font.body
    text: "100%"
  }

  component MetricLine: Item {
    id: line
    property string label: ""
    property string value: ""
    width: parent ? parent.width : 0
    implicitHeight: Math.max(labelText.implicitHeight, valueText.implicitHeight)
    height: implicitHeight

    Text {
      id: labelText
      textFormat: Text.PlainText
      text: line.label
      color: root.muted
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      font.bold: true
      width: root.labelWidth
      elide: Text.ElideRight
    }

    Text {
      id: valueText
      textFormat: Text.PlainText
      anchors.left: labelText.right
      anchors.right: parent.right
      anchors.leftMargin: root.columnGap
      text: line.value
      color: root.fg
      font.family: root.fontFamily
      font.pixelSize: Style.font.body
      elide: Text.ElideRight
    }
  }

  component PairLine: Item {
    id: pairLine
    property string label: ""
    property string firstValue: ""
    property string secondValue: ""
    property string extraValue: ""
    readonly property int valueAreaWidth: Math.max(0, width - labelText.width - root.columnGap)
    readonly property int pairAreaWidth: Math.max(0, valueAreaWidth - root.diskPercentWidth - root.columnGap)
    readonly property int colWidth: Math.max(0, Math.floor((pairAreaWidth - root.columnGap) / 2))
    width: parent ? parent.width : 0
    implicitHeight: Math.max(
      labelText.implicitHeight,
      firstText.implicitHeight,
      secondText.implicitHeight,
      extraText.implicitHeight
    )
    height: implicitHeight

    Text {
      id: labelText
      textFormat: Text.PlainText
      text: pairLine.label
      color: root.muted
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      font.bold: true
      width: root.labelWidth
      elide: Text.ElideRight
    }

    Text {
      id: firstText
      textFormat: Text.PlainText
      anchors.left: labelText.right
      anchors.leftMargin: root.columnGap
      width: pairLine.colWidth
      text: pairLine.firstValue
      color: root.fg
      font.family: root.fontFamily
      font.pixelSize: Style.font.body
      elide: Text.ElideRight
    }

    Text {
      id: secondText
      textFormat: Text.PlainText
      anchors.left: firstText.right
      anchors.leftMargin: root.columnGap
      width: pairLine.colWidth
      text: pairLine.secondValue
      color: root.fg
      font.family: root.fontFamily
      font.pixelSize: Style.font.body
      elide: Text.ElideRight
    }

    Text {
      id: extraText
      visible: pairLine.extraValue !== ""
      textFormat: Text.PlainText
      anchors.left: secondText.right
      anchors.leftMargin: root.columnGap
      anchors.right: parent.right
      text: pairLine.extraValue
      color: root.fg
      font.family: root.fontFamily
      font.pixelSize: Style.font.body
      elide: Text.ElideRight
    }
  }

  Ui.PopupCard {
    id: popup
    anchorItem: root.anchorItem
    bar: root.bar
    owner: root.hostWidget || root
    triggerMode: root.sticky ? "click" : "hover"
    open: root.opened
    borderColor: Qt.rgba(root.fg.r, root.fg.g, root.fg.b, 0.45)
    contentWidth: popup.fittedContentWidth(root.cardContentWidth + popup.padding * 2 + Border.left(popup.borderSpec) + Border.right(popup.borderSpec))
    contentHeight: popup.fittedContentHeight(column.implicitHeight)

    Column {
      id: column
      anchors.fill: parent
      spacing: Style.space(8)

      Ui.PanelSectionHeader {
        text: "Mainframe"
        foreground: root.fg
        fontFamily: root.fontFamily
        width: parent.width
      }

      Ui.PanelSeparator {
        foreground: root.fg
      }

      MetricLine {
        label: "CPU"
        value: Model.formatPercent(root.view.cpuPercent) + "   " + Model.formatTemp(root.view.tempC)
      }

      Row {
        id: coreRow
        visible: root.coreLevels.length > 0
        width: parent.width
        height: visible ? Style.space(16) : 0
        spacing: root.coreGap
        clip: true

        Repeater {
          model: root.coreLevels.length
          delegate: Item {
            width: root.coreSlot
            height: coreRow.height

            Rectangle {
              anchors.fill: parent
              radius: 1
              color: root.track
            }

            Rectangle {
              anchors.left: parent.left
              anchors.right: parent.right
              anchors.bottom: parent.bottom
              height: {
                var level = root.coreLevels[index]
                if (level == null || level < 0) return 0
                return parent.height * Math.max(0, Math.min(100, level)) / 100
              }
              color: root.fg
            }
          }
        }
      }

      MetricLine {
        label: "Memory"
        value: Model.formatPair(root.view.memUsed, root.view.memTotal) + "   " + Model.formatPercent(root.view.memPercent)
      }

      MetricLine {
        label: "GPU"
        value: Model.gpuText(root.view.gpuState, root.view.gpuPercent)
      }

      PairLine {
        label: "Network"
        firstValue: "Down " + Model.formatRate(root.view.netRx)
        secondValue: "Up " + Model.formatRate(root.view.netTx)
      }

      PairLine {
        label: "Disk"
        firstValue: "Read " + Model.formatRate(root.view.diskRead)
        secondValue: "Write " + Model.formatRate(root.view.diskWrite)
        extraValue: Model.formatPercent(root.view.diskPercent)
      }

      MetricLine {
        visible: root.view.battery !== null
        label: "Battery"
        value: Model.batteryText(root.view.battery)
      }

      Text {
        visible: root.fullAppState === "missing"
        textFormat: Text.PlainText
        text: "Full window: see README"
        color: root.muted
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
        width: parent.width
        elide: Text.ElideRight
      }
    }
  }
}
