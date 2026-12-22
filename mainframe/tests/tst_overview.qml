import QtQuick
import QtTest
import ".."
import "../cyber" as Cyber
import "../lib/metrics.js" as Metrics

TestCase {
  id: test
  name: "Overview"
  width: 900; height: 700; visible: true; when: windowShown
  property int selected: -1
  property int storageOpened: 0
  Cyber.CyberStyle { id: style; settings: ({}) }
  Cyber.CyberStyle { id: cyberAppearance; settings: ({}) }
  QtObject {
    id: shell
    property var cpuView: ({percentText:"100%", tempText:"95°C", tempPeakText:"peak 100°C", tempLevel:"hot", freqText:"3.20 GHz"})
    property color themeFg: "white"
    property color themeLabel: "gray"
    property color sensorColor: "red"
    property var themeColors: ({yellow:"#ffff00"})
    property int pxHero: 24
    property int pxValue: 14
    property int pxLabel: 12
  }
  OverviewView {
    id: overview
    anchors.fill: parent
    cyberStyle: style; warning: "#123456"; critical: "#654321"
    ink: "white"; mutedInk: "gray"; accent: "blue"; secondary: "cyan"; cardColor: "black"; borderColor: "gray"; track: "gray"
    rows: [{name:"Machine", status:"connected", badge:"WSL", index:3, view:null}]
    onOpenMachine: function(index) { test.selected = index }
    onOpenStorage: test.storageOpened++
  }
  Component {
    id: cpuHeaderComponent
    CpuHeader {
      cpuView: shell.cpuView; cyberStyle: cyberAppearance
      foreground: shell.themeFg; labelColor: shell.themeLabel
      hotColor: shell.sensorColor; warmColor: shell.themeColors.yellow
      heroSize: shell.pxHero; valueSize: shell.pxValue; labelSize: shell.pxLabel
    }
  }
  function init() {
    test.width = 900; test.height = 700; selected = -1; storageOpened = 0
    style.settings = ({})
    shell.cpuView = {percentText:"100%", tempText:"95°C", tempPeakText:"peak 100°C", tempLevel:"hot", freqText:"3.20 GHz"}
    overview.rows = [{name:"Machine", status:"connected", badge:"WSL", index:3, view:null}]
  }
  function cleanup() { test.width = 900 }
  function test_pending_host_has_neutral_message() {
    overview.rows = [{name:"Future", status:"pending", pending:true, badge:"Windows", index:1, view:null, detail:"last try: host key verification failed"}]
    var repeater = findChild(overview, "overview-repeater")
    tryCompare(repeater, "count", 1)
    var card = repeater.itemAt(0)
    var pending = findChild(card, "overview-pending")
    verify(pending.visible)
    var detail = findChild(card, "overview-pending-detail")
    compare(detail.text, "last try: host key verification failed")
    compare(detail.color, overview.mutedInk)
    compare(findChild(card, "overview-badge").text, "Windows")
    compare(overview.checkLayout(), 0)
  }
  function test_activation_failure_in_status() {
    overview.rows = [{name:"Future", status:"connected", statusText:"could not save activation", index:1, view:null}]
    var card = findChild(overview, "overview-repeater").itemAt(0)
    compare(findChild(card, "overview-title").text, "Future")
    compare(findChild(card, "overview-status").text, "could not save activation")
  }
  function test_slow_answer_age_is_not_cut_at_minimum_window_width() {
    test.width = 700; test.height = 560
    var text = "Slow answer · last seen 12 min ago"
    overview.rows = [{name:"Machine", status:"delayed", reachText:text, statusText:text, badge:"Windows", index:1, view:{uptimeText:"up 13d 4h"}}]
    var card = findChild(overview, "overview-repeater").itemAt(0)
    var status = findChild(card, "overview-status")
    compare(status.text, text)
    tryVerify(function() { return status.width > 0 && !status.truncated })
    compare(overview.checkLayout(), 0)
  }
  function test_uptime_on_cards_at_minimum_window_width() {
    test.width = 700; test.height = 560
    var platforms = [{os:"linux", badge:"Linux"}, {os:"darwin", badge:"macOS"}, {os:"windows", badge:"Windows"}]
    var ticks = {user:1, system:2, idle:100}
    for (var i = 0; i < platforms.length; i++) {
      var sample = {os:platforms[i].os, uptime_s:273600, cpu:{total:ticks, cores:[]},
                    mem:{total:8192, used:4096, available:4096}, filesystems:[]}
      var view = Metrics.step(Metrics.emptyState(), sample, 1000).view
      compare(view.uptimeText, "up 3d 4h")
      for (var local = 0; local < 2; local++) {
        overview.rows = [{name:"A long machine name here", status:"connected", badge:platforms[i].badge,
                          index:local ? 0 : 1, view:view}]
        wait(30)
        var card = findChild(overview, "overview-repeater").itemAt(0)
        var uptime = findChild(card, "overview-uptime"), header = findChild(card, "overview-header")
        compare(uptime.text, "up 3d 4h")
        verify(!uptime.truncated && uptime.paintedWidth <= uptime.width + 1, platforms[i].os + " uptime clipped")
        verify(header.childrenRect.x + header.childrenRect.width <= header.width + 1, platforms[i].os + " header clipped")
        compare(overview.checkLayout(), 0, platforms[i].os + " layout")
      }
    }
  }
  function test_refresh_preserves_cards() {
    var repeater = findChild(overview, "overview-repeater")
    compare(repeater.count, 1)
    var card = repeater.itemAt(0)
    var title = findChild(card, 'overview-title')
    var badge = findChild(card, 'overview-badge')
    overview.rows = [{name:"Updated", status:"connected", badge:"Linux", index:4, view:null}]
    compare(repeater.itemAt(0), card)
    compare(title.text, "Updated")
    compare(badge.text, "Linux")
    overview.rows = [overview.rows[0], {name:"Second", badge:"", status:"idle", index:5, view:null}]
    compare(repeater.count, 2)
    var first = repeater.itemAt(0)
    compare(findChild(first, 'overview-title').text, "Updated")
    compare(findChild(first, 'overview-badge').text, "Linux")
    verify(repeater.itemAt(1) !== null)
    overview.rows = [overview.rows[0]]
    compare(repeater.count, 1)
    verify(repeater.itemAt(0) !== null)
  }
  function test_refresh_preserves_core_bars() {
    function row(value) {
      return {name:"Machine", status:"connected", badge:"WSL", index:3,
              view:{cpu:{percentText:value + "%", history:[10, value], cores:[{percent:value}]}}}
    }
    overview.rows = [row(25)]
    var cards = findChild(overview, "overview-repeater")
    var card = cards.itemAt(0)
    var cores = findChild(card, "overview-cores-repeater")
    var value = findChild(card, "overview-cpu-value")
    var bar = cores.itemAt(0)
    compare(value.text, "CPU  25%")
    compare(bar.opacity, 0.25)
    overview.rows = [row(75)]
    compare(cards.itemAt(0), card)
    compare(cores.itemAt(0), bar)
    compare(value.text, "CPU  75%")
    compare(bar.opacity, 0.75)
  }
  function test_missing_cores() {
    overview.rows = [{name:'Machine', badge:'', view:{cpu:{percentText:'—', history:[]}}}]
    var card = findChild(overview, 'overview-repeater').itemAt(0)
    compare(findChild(card, 'overview-cores-repeater').count, 0)
  }
  function test_cpu_header_from_shell_at_narrow_width() {
    var header = createTemporaryObject(cpuHeaderComponent, test)
    verify(header !== null)
    header.width = 600
    wait(20)
    var peak = findChild(header, "cpu-temperature-peak")
    var percent = findChild(header, "cpu-percent")
    var temp = findChild(header, "cpu-temperature")
    var freq = findChild(header, "cpu-frequency")
    verify(peak && percent && temp && freq)
    compare(peak.visible, true)
    compare(peak.text, "peak 100°C")
    verify(peak.width >= peak.implicitWidth)
    verify(!peak.truncated)
    var minWidth = percent.implicitWidth + temp.implicitWidth + freq.implicitWidth + header.spacing * 3
    header.width = minWidth + 4
    wait(20)
    verify(!peak.visible)
    verify(percent.width >= percent.implicitWidth)
    verify(temp.width >= temp.implicitWidth)
    verify(freq.width >= freq.implicitWidth)
    verify(!percent.truncated && !temp.truncated && !freq.truncated)
    shell.cpuView = {percentText:"100%", tempText:"95°C", tempPeakText:"", tempLevel:"hot", freqText:"3.20 GHz"}
    compare(peak.visible, false)
  }

  function test_narrow_cpu_row() {
    test.width = 250
    function row(temp) { return {name:"M", status:"connected", view:{cpu:{percentText:"100%", tempText:temp, tempLevel:"normal", history:[1,2], cores:[]}}} }
    overview.rows = [row("—")]
    wait(50)
    var card = findChild(overview, "overview-machine-card")
    var before = card.width
    var rowItem = findChild(card, "overview-cpu-row")
    var value = findChild(card, "overview-cpu-value")
    var temp = findChild(card, "overview-cpu-temperature")
    overview.rows = [row("120°C")]
    wait(50)
    compare(card.width, before)
    verify(rowItem.clip)
    verify(value.width >= value.implicitWidth)
    verify(temp.width < temp.implicitWidth)
    verify(value.x + value.width <= rowItem.width + 1)
    test.width = 900
  }

  function test_card_opens_machine() {
    var card = findChild(overview, "overview-machine-card")
    verify(card !== null)
    mouseClick(card, 100, 40)
    compare(selected, 3)
    selected = -1
    var chart = findChild(overview, "overview-cpu-sparkline")
    verify(chart !== null)
    mouseClick(chart, chart.width / 2, chart.height / 2)
    compare(selected, 3)
  }
  function test_cpu_temperature_colours_and_height() {
    function row(temp, level) {
      return {name:"Machine", status:"connected", view:{cpu:{percentText:"23%", tempText:temp, tempLevel:level, history:[10, 23], cores:[]}}}
    }
    overview.rows = [row("—", "normal")]
    var card = findChild(overview, "overview-machine-card")
    var value = findChild(card, "overview-cpu-value")
    var temp = findChild(card, "overview-cpu-temperature")
    wait(0)
    var cardHeight = card.height
    verify(!temp.visible)
    overview.rows = [row("47°C", "normal")]
    compare(value.text + temp.text, "CPU  23%  47°C")
    compare(temp.color, overview.ink)
    wait(0)
    compare(card.height, cardHeight)
    for (var i = 0; i < 2; i++) {
      style.settings = i ? {style:"cyberpunk", cyber:{dataAnimations:false}} : {style:"classic"}
      overview.rows = [row("85°C", "warm")]
      compare(temp.color, overview.warning)
      overview.rows = [row("95°C", "hot")]
      compare(temp.color, overview.critical)
      wait(0)
      compare(card.height, cardHeight)
    }
    overview.rows = [row("n/a", "normal")]
    verify(!temp.visible)
    overview.rows = [{name:"Machine", status:"connected", view:{cpu:{percentText:"23%", history:[10,23], cores:[]}}}]
    compare(temp.text, "")
    verify(!temp.visible)
    overview.rows = [row(42, "hot")]
    compare(temp.text, "")
    verify(!temp.visible)
    overview.rows = [row("47°C", "unexpected")]
    compare(temp.text, "  47°C")
    compare(temp.color, overview.ink)
  }
  function driveRow(used, label, bus) {
    return {label:label || "Main disk", bus:bus || "Internal", used:used, total:1000}
  }
  function machine(drives, i, status, coreCount) {
    var cores = []
    for (var c = 0; c < (coreCount || 0); c++) cores.push({percent:(c * 7) % 101})
    return {name:"Machine " + i, status:status || "connected", badge:"Linux", index:i,
            view:{cpu:{percentText:"100%", tempText:"95°C", tempLevel:"hot", history:[10,23,100], cores:cores},
                  mem:{usedText:"2 GB", fraction:0.5, swapText:"0"}, filesystems:drives}}
  }
  function test_drive_rows_cues_and_refresh() {
    overview.rows = [machine([driveRow(840, "<main>", "Internal"), driveRow(850, "USB drive", "USB"), driveRow(950, "Backup", "Thunderbolt")], 0)]
    wait(20)
    var rep = findChild(overview, "overview-drives-repeater")
    compare(rep.count, 3)
    var first = rep.itemAt(0), warning = rep.itemAt(1), critical = rep.itemAt(2)
    compare(findChild(first, "overview-drive-label").text, "<main>")
    compare(findChild(first, "overview-drive-label").textFormat, Text.PlainText)
    compare(findChild(first, "overview-drive-label").elide, Text.ElideMiddle)
    verify(!findChild(first, "overview-drive-bus").visible)
    compare(findChild(warning, "overview-drive-bus").text, "USB")
    verify(findChild(warning, "overview-drive-bus").visible)
    compare(findChild(first, "overview-drive-meter").fill, overview.accent)
    compare(findChild(warning, "overview-drive-meter").fill, overview.warning)
    compare(findChild(critical, "overview-drive-meter").fill, overview.critical)
    verify(!findChild(warning, "overview-drive-meter").critical)
    verify(findChild(critical, "overview-drive-meter").critical)
    verify(findChild(warning, "overview-drive-usage").text.endsWith("85% !"))
    verify(findChild(critical, "overview-drive-usage").text.endsWith("95% !!"))
    verify(!findChild(critical, "overview-drive-usage").truncated)
    overview.rows = [machine([driveRow(500, "Updated"), driveRow(850, "USB drive", "USB"), driveRow(950, "Backup", "Thunderbolt")], 0)]
    compare(rep.itemAt(0), first)
    compare(findChild(first, "overview-drive-label").text, "Updated")
    overview.rows = [machine([], 0)]
    wait(20)
    compare(rep.count, 0)
    verify(findChild(overview, "overview-no-storage").visible)
  }
  function test_layout_budgets_and_scrolling() {
    var sizes = [{w:1520,h:887,wide:true}, {w:1720,h:1012,wide:true},
                 {w:872,h:513,wide:false}, {w:700,h:513,wide:false}]
    for (var styleIndex = 0; styleIndex < 2; styleIndex++) {
      style.settings = {style:styleIndex ? "cyberpunk" : "classic", cyber:{}}
      for (var s = 0; s < sizes.length; s++) {
        test.width = sizes[s].w; test.height = sizes[s].h
        for (var n = 0; n < 3; n++) {
          var count = [1,4,5][n], rows = []
          for (var i = 0; i < count; i++) {
            var disks = []
            for (var d = 0; d < (i === 0 ? 12 : 3); d++) disks.push(driveRow(850, "Drive " + d, d % 2 ? "USB" : "Internal"))
            rows.push(machine(i === count - 1 && count > 1 ? [] : disks, i, i === count - 1 && count > 1 ? "unreachable" : "connected"))
          }
          overview.rows = rows
          wait(30)
          compare(overview.wide, sizes[s].wide)
          compare(overview.checkLayout(), 0, "style=" + styleIndex + " size=" + sizes[s].w + " machines=" + count)
          var card = findChild(overview, "overview-repeater").itemAt(0)
          var cpu = findChild(card, "overview-cpu-row"), disk = findChild(card, "overview-disks")
          verify(disk !== null && cpu !== null)
          verify(disk.parent.y + disk.parent.height <= disk.parent.parent.height + 1, "body clipped " + disk.parent.y + "+" + disk.parent.height + ">" + disk.parent.parent.height)
          verify(disk.y + disk.height <= disk.parent.height + 1, "disk clipped " + disk.y + "+" + disk.height + ">" + disk.parent.height)
          if (overview.wide) compare(disk.y, cpu.parent.y)
          else verify(disk.y > cpu.parent.y)
          if (overview.needs.reduce(function(sum, need) { return sum + need }, 0) + (count - 1) * 10 > overview.height) verify(overview.flick.contentHeight > overview.height)
        }
      }
    }
  }
  function test_wide_threshold_uses_disk_row_budget() {
    overview.rows = [machine([driveRow(500, "Local"), driveRow(950, "Backup", "USB")], 0)]
    test.height = 700
    var threshold = 900
    while (threshold <= 1520) {
      test.width = threshold
      if (overview.wide) break
      threshold++
    }
    verify(threshold > 1100 && threshold <= 1520)
    test.width = threshold - 1
    wait(30)
    verify(!overview.wide)
    compare(overview.needs[0], 177)
    compare(overview.checkLayout(), 0)
    test.width = threshold
    wait(30)
    verify(overview.wide)
    compare(overview.needs[0], 134)
    compare(overview.checkLayout(), 0)
    var row = findChild(overview, "overview-drive-row")
    var group = findChild(row, "overview-drive-label-group")
    var meter = findChild(row, "overview-drive-meter")
    var usage = findChild(row, "overview-drive-usage")
    verify(group.width >= 160)
    verify(meter.width >= 120)
    compare(usage.width, overview.driveUsageWidth)
    verify(!usage.truncated)
    group.width = 159
    verify(row.layoutFailures().indexOf("wide label group too narrow") >= 0)
  }
  function test_drive_names_and_bus_fit_at_real_sizes() {
    var sizes = [{w:872,h:513,wide:false}, {w:1520,h:887,wide:true}, {w:1720,h:1012,wide:true}]
    for (var s = 0; s < sizes.length; s++) {
      test.width = sizes[s].w; test.height = sizes[s].h
      var machines = []
      for (var i = 0; i < 4; i++)
        machines.push(machine([driveRow(500, "Samsung SSD 980 PRO 2TB"), driveRow(850, "Backup", "Thunderbolt")], i))
      overview.rows = machines
      wait(30)
      compare(overview.wide, sizes[s].wide)
      compare(overview.checkLayout(), 0, "size=" + sizes[s].w)
      if (!overview.wide) verify(overview.flick.contentHeight > overview.height)
      var cards = findChild(overview, "overview-repeater")
      compare(cards.count, 4)
      for (var c = 0; c < cards.count; c++) {
        var drives = findChild(cards.itemAt(c), "overview-drives-repeater")
        var label = findChild(drives.itemAt(0), "overview-drive-label")
        var bus = findChild(drives.itemAt(1), "overview-drive-bus")
        compare(label.text, "Samsung SSD 980 PRO 2TB")
        compare(bus.text, "Thunderbolt")
        verify(!label.truncated && label.implicitWidth <= label.width + 0.01, "drive label truncated at " + sizes[s].w)
        verify(bus.visible && !bus.truncated && bus.implicitWidth <= bus.width + 0.01, "bus tag truncated at " + sizes[s].w)
      }
    }
  }
  function test_drive_columns_align_across_cards() {
    var sizes = [{w:1520,h:887}, {w:872,h:513}]
    for (var styleIndex = 0; styleIndex < 2; styleIndex++) {
      style.settings = {style:styleIndex ? "cyberpunk" : "classic", cyber:{}}
      for (var s = 0; s < sizes.length; s++) {
        test.width = sizes[s].w; test.height = sizes[s].h
        var large = {label:"An exceptionally long disk name to elide in the middle", bus:"Thunderbolt USB docking station", used:999 * 1024 * 1024 * 1024, total:1024 * 1024 * 1024 * 1024}
        var first = machine([driveRow(100, "X"), large], 0)
        var second = machine([driveRow(950, "Backup", "USB")], 1)
        second.view.cpu.percentText = "9%"
        overview.rows = [first, second]
        wait(30)
        compare(overview.checkLayout(), 0)
        var cards = findChild(overview, "overview-repeater"), baseline = null
        for (var i = 0; i < cards.count; i++) {
          var drives = findChild(cards.itemAt(i), "overview-drives-repeater")
          for (var d = 0; d < drives.count; d++) {
            var row = drives.itemAt(d)
            var label = findChild(row, "overview-drive-label")
            var group = findChild(row, "overview-drive-label-group")
            var meter = findChild(row, "overview-drive-meter")
            var usage = findChild(row, "overview-drive-usage")
            var start = meter.mapToItem(overview, 0, 0).x
            var end = meter.mapToItem(overview, meter.width, 0).x
            verify(label.width >= overview.driveMinimumLabelWidth - 1)
            verify(group.width >= overview.driveMinimumLabelWidth)
            verify(meter.width >= 40)
            verify(!usage.truncated && usage.paintedWidth <= usage.width + 1)
            if (baseline === null) baseline = {start:start, end:end, usage:usage.width}
            else {
              verify(Math.abs(start - baseline.start) < 1)
              verify(Math.abs(end - baseline.end) < 1)
              compare(usage.width, baseline.usage)
            }
          }
        }
      }
    }
  }
  function test_cpu_layout_budgets() {
    var sizes = [{w:1520,h:887}, {w:872,h:513}]
    for (var styleIndex = 0; styleIndex < 2; styleIndex++) {
      style.settings = {style:styleIndex ? "cyberpunk" : "classic", cyber:{}}
      for (var s = 0; s < sizes.length; s++) {
        test.width = sizes[s].w; test.height = sizes[s].h
        overview.rows = [machine([driveRow(950, "Local", "USB")], 0, "connected", 16),
                         machine([driveRow(850, "Remote", "USB")], 1, "connected", 64)]
        wait(30)
        compare(overview.checkLayout(), 0, "style=" + styleIndex + " size=" + sizes[s].w)
        var cards = findChild(overview, "overview-repeater")
        for (var i = 0; i < cards.count; i++) {
          var card = cards.itemAt(i), cpu = findChild(card, "overview-cpu")
          var row = findChild(card, "overview-cpu-row"), value = findChild(card, "overview-cpu-value")
          var temp = findChild(card, "overview-cpu-temperature"), spark = findChild(card, "overview-cpu-sparkline")
          var strip = findChild(card, "overview-core-strip"), cores = findChild(card, "overview-cores-repeater")
          compare(cores.count, i ? 64 : 16)
          verify(temp.visible && temp.text.indexOf("95°C") >= 0)
          verify(!value.truncated && value.width >= value.implicitWidth - 1)
          verify(value.x + value.width <= row.width + 1)
          verify(spark.width > 0 && spark.height > 0)
          verify(strip.x + strip.width <= cpu.width + 1)
          verify(strip.childrenRect.x + strip.childrenRect.width <= strip.width + 1)
        }
      }
    }
  }
  function test_cpu_overflow_detector() {
    overview.rows = [machine([driveRow(500)], 0, "connected", 16)]
    wait(30)
    var card = findChild(overview, "overview-machine-card")
    var row = findChild(card, "overview-cpu-row"), spark = findChild(card, "overview-cpu-sparkline")
    var strip = findChild(card, "overview-core-strip"), cores = findChild(card, "overview-cores-repeater")
    compare(overview.checkLayout(), 0)
    var old = row.width
    row.width = 5
    verify(overview.checkLayout() > 0)
    row.width = old
    old = spark.height
    spark.height = 0
    verify(overview.checkLayout() > 0)
    spark.height = old
    var bar = cores.itemAt(cores.count - 1)
    old = bar.width
    bar.width = strip.width + 5
    verify(overview.checkLayout() > 0)
    bar.width = old
  }
  function test_overflow_detector_rejects_bad_card_and_row() {
    overview.rows = [machine([driveRow(950, "Drive", "USB")], 0)]
    wait(30)
    var card = findChild(overview, "overview-machine-card")
    var row = findChild(card, "overview-drive-row")
    compare(overview.checkLayout(), 0)
    var old = row.width
    row.width = 4
    verify(overview.checkLayout() > 0)
    row.width = old
    card.height = 10
    verify(overview.checkLayout() > 0)
  }
  function test_drive_overflow_reasons() {
    overview.rows = [machine([driveRow(950, "Drive", "USB")], 0)]
    wait(30)
    var row = findChild(overview, "overview-drive-row")
    var group = findChild(row, "overview-drive-label-group")
    var meter = findChild(row, "overview-drive-meter")
    var usage = findChild(row, "overview-drive-usage")
    var old = group.width
    group.width = 20
    verify(row.layoutFailures().indexOf("label too narrow") >= 0)
    group.width = old
    old = row.width
    row.width = group.width + usage.width + 12 + 20
    verify(row.layoutFailures().indexOf("meter too narrow") >= 0)
    row.width = old
    old = usage.width
    usage.width = 5
    verify(row.layoutFailures().some(function(reason) { return reason.indexOf("usage truncated") === 0 }))
    usage.width = old
    old = group.x
    group.x = row.width
    verify(row.layoutFailures().indexOf("row bounds") >= 0)
    group.x = old
  }
  function test_storage_link_only_opens_storage() {
    overview.rows = [machine([], 1), machine([], 0)]
    wait(30)
    var rep = findChild(overview, "overview-repeater")
    var link = findChild(rep.itemAt(1), "overview-storage-open")
    verify(link.visible)
    mouseClick(link, link.width / 2, link.height / 2)
    compare(storageOpened, 1)
    compare(selected, -1)
    verify(!findChild(rep.itemAt(0), "overview-storage-open").visible)
    mouseClick(rep.itemAt(1), 30, 20)
    compare(selected, 0)
  }

}
