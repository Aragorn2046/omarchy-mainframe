import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Runs the real QML against stand-ins for the shell, off screen. The stand-in
// Process keeps `running` true while a stuck reader lives, as Quickshell does.
const runner = ["/usr/lib/qt6/bin/qmltestrunner", "/usr/bin/qmltestrunner6"].find((file) => fs.existsSync(file));
const widgetDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const stubs = {
  "Quickshell/qmldir": "module Quickshell\nsingleton Quickshell 1.0 Quickshell.qml\n",
  "Quickshell/Quickshell.qml": `pragma Singleton
import QtQuick
QtObject {
  property var processes: []
  property var starts: []
  property int cpuReads: 0
  function env(name) { return name === "HOME" ? "/home/someone" : "" }
}`,
  "Quickshell/Io/qmldir": "module Quickshell.Io\nProcess 1.0 Process.qml\nSplitParser 1.0 SplitParser.qml\nIpcHandler 1.0 IpcHandler.qml\nFileView 1.0 FileView.qml\n",
  "Quickshell/Io/Process.qml": `import QtQuick
import Quickshell
QtObject {
  id: p
  property var command: []
  property bool running: false
  property bool stuck: false
  property var stdout: null
  signal exited(int exitCode)
  onRunningChanged: {
    if (running) { if (!stuck) Quickshell.starts.push(p); stuck = true }
    else if (stuck) running = true
  }
  function finish(code, text) {
    stuck = false
    running = false
    if (stdout) String(text || "").split("\\n").forEach(function(line) { stdout.read(line) })
    exited(code)
  }
}`,
  "Quickshell/Io/SplitParser.qml": "import QtQuick\nQtObject { signal read(string line) }",
  "Quickshell/Io/IpcHandler.qml": "import QtQuick\nQtObject { property string target }",
  "Quickshell/Io/FileView.qml": `import QtQuick
import Quickshell
QtObject {
  property bool blockLoading; property bool blockAllReads; property bool preload
  property bool printErrors; property bool watchChanges; property string path
  signal loaded(); signal loadFailed()
  function text() { return "" }
  function reload() { Quickshell.cpuReads++ }
}`,
  "qs/Commons/qmldir": "module qs.Commons\nsingleton Style 1.0 Style.qml\nsingleton Color 1.0 Color.qml\nsingleton Border 1.0 Border.qml\n",
  "qs/Commons/Style.qml": 'pragma Singleton\nimport QtQuick\nQtObject {\n  property var font: ({ family: "monospace", body: 12, caption: 10 })\n  function space(n) { return n }\n}',
  "qs/Commons/Color.qml": 'pragma Singleton\nimport QtQuick\nQtObject { property color foreground: "white" }',
  "qs/Commons/Border.qml": "pragma Singleton\nimport QtQuick\nQtObject { function left(b) { return 0 } function right(b) { return 0 } }",
  "qs/Ui/qmldir": ["BarWidget", "Panel", "PopupCard", "PanelSectionHeader", "PanelSeparator", "BarIconButton"].map((name) => `${name} 1.0 ${name}.qml\n`).join(""),
  "qs/Ui/BarWidget.qml": `import QtQuick
Item {
  property var bar: null
  property string moduleName
  property var settings: ({})
  readonly property bool vertical: bar ? bar.vertical : false
  function setting(name, fallback) { return settings[name] === undefined ? fallback : settings[name] }
}`,
  "qs/Ui/Panel.qml": `import QtQuick
Item {
  property var bar: null
  property string moduleName
  property string ipcTarget
  property bool manageIpc
  property var settings: ({})
  property bool opened: false
  property bool popoutSwitchClosing: false
  function open() { opened = true }
  function close() { opened = false }
  function closeForPopoutSwitch() { opened = false }
}`,
  "qs/Ui/PopupCard.qml": `import QtQuick
Item {
  property var anchorItem; property var bar; property var owner; property string triggerMode
  property bool open; property color borderColor; property real contentWidth; property real contentHeight
  property real padding; property var borderSpec; property bool containsMouse
  visible: open
  function fittedContentWidth(w) { return w }
  function fittedContentHeight(h) { return h }
}`,
  "qs/Ui/PanelSectionHeader.qml": "import QtQuick\nItem { property string text; property color foreground; property string fontFamily }",
  "qs/Ui/PanelSeparator.qml": "import QtQuick\nItem { property color foreground }",
  "qs/Ui/BarIconButton.qml": `import QtQuick
Item {
  objectName: "button"
  property var bar; property string text; property string labelText; property string tooltipText; property bool tooltipHovered
  signal pressed(int button)
}`
};

const cases = `import QtQuick
import QtTest
import Quickshell
import "WIDGET"
Item {
  width: 200; height: 200
  Component { id: factory; BarWidget { width: 20; height: 20 } }
  Item { id: elsewhere }
  TestCase {
    name: "widget"
    when: windowShown
    property var widget
    property var button
    property var ran
    function init() {
      ran = []
      Quickshell.starts = []
      Quickshell.cpuReads = 0
      make({}, false)
    }
    function make(settings, vertical) {
      widget = createTemporaryObject(factory, parent, {
        settings: settings,
        bar: { vertical: vertical, foreground: "white", fontFamily: "monospace", run: function(c) { ran.push(c) } }
      })
      button = findChild(widget, "button")
      wait(1)
    }
    function kind(p) { return p.command[0] === "bash" ? p.command[2] : p.command[0].split("/").pop() }
    function starts() { return Quickshell.starts.map(kind).sort().join(" ") }
    function process(name) { return Quickshell.starts.filter(function(p) { return kind(p) === name }).pop() }
    function click() { button.pressed(Qt.LeftButton); return process("test") }

    function test_click_starts_only_the_verified_window() {
      var check = click()
      compare(check.command[1], "/home/someone/.config/quickshell/mainframe")
      compare(check.command[3], "MAINFRAME")
      check.finish(0)
      compare(ran.length, 1)
      compare(widget.opened, false)
      click().finish(1)
      compare(ran.length, 1)
      compare(widget.opened, true)
    }
    function test_pending_click_loses_against_a_close() {
      var check = click()
      widget.close()
      check.finish(1)
      compare(widget.opened, false)
      check = click()
      widget.closeForPopoutSwitch()
      check.finish(0)
      compare(ran.length, 0)
    }
    function panelOf() { return widget.resources.concat(widget.children).filter(function(c) { return c.item })[0].item }
    function popupOf() { return panelOf().children.filter(function(c) { return "triggerMode" in c })[0] }
    function test_pending_click_loses_against_the_panel_closing_itself() {
      widget.open()
      var check = click()
      panelOf().close()
      check.finish(0)
      compare(ran.length, 0)
      compare(widget.opened, false)

      var popup = popupOf()
      popup.parent = elsewhere
      widget.open()
      compare(widget.popupVisible, true)
      check = click()
      popup.visible = false
      check.finish(0)
      compare(ran.length, 0)
      compare(widget.stickyOpen, false)
    }
    function test_full_window_closes_the_panel() {
      button.tooltipHovered = true
      widget.open()
      compare(button.focus, true)
      click().finish(0)
      compare(ran.length, 1)
      compare(widget.opened, false)
      compare(widget.stickyOpen, false)
      compare(button.focus, false)
      compare(widget.suppressHover, true)
      button.tooltipHovered = false
      compare(widget.suppressHover, false)
      button.tooltipHovered = true
      compare(widget.opened, true)
    }
    function test_hover_works_after_a_click_whose_pointer_left_data() { return [{ tag: "window", code: 0 }, { tag: "toggle", code: 1 }] }
    function test_hover_works_after_a_click_whose_pointer_left(data) {
      widget.open()
      click().finish(data.code)
      compare(widget.opened, false)
      compare(widget.suppressHover, false)
      button.tooltipHovered = true
      compare(widget.opened, true)
    }
    function test_other_mouse_buttons_do_not_pin_data() { return [{ tag: "right", b: Qt.RightButton }, { tag: "middle", b: Qt.MiddleButton }] }
    function test_other_mouse_buttons_do_not_pin(data) {
      button.pressed(data.b)
      button.forceActiveFocus()
      compare(widget.opened, false)
      compare(widget.stickyOpen, false)
      compare(starts(), "")
    }
    function test_last_df_figure_stays_until_a_new_one() {
      var fs = "/sys/fs/btrfs/12345678-1234-1234-1234-123456789abc/"
      var dump = "MARK 1\\nF 1 /sys/class/block/sda1/size 1000\\nF 1 " + fs + "allocation/data/disk_used 256000\\nF 1 "
        + fs + "allocation/metadata/disk_used 0\\nF 1 " + fs + "allocation/system/disk_used 0"
      var panel = panelOf()
      widget.open()
      wait(20)
      process("sample").finish(0, "MARK 1")
      process("discover").finish(0, "MARK 1\\nROOT /dev/sda1\\nDIR " + fs.split("/")[4] + "\\nF 1 " + fs + "devices/sda1/size 1000")
      process("sample").finish(0, dump)
      compare(panel.view.diskPercent, 50)
      process("df").finish(0, "1B-blocks Used\\n1000 250")
      compare(panel.view.diskPercent, 25)
      panel.dfCachedAt = 1
      panel.sampleFull()
      compare(process("df").running, true)
      verify(process("sample").command.join(" ").indexOf("btrfs") < 0)
      process("sample").finish(0, dump)
      compare(panel.view.diskPercent, 25)
      process("df").finish(0, "1B-blocks Used\\n1000 300")
      compare(panel.view.diskPercent, 30)
    }
    function test_failed_df_gives_way_to_btrfs_data() {
      return [{ tag: "exit code", code: 1, text: "" }, { tag: "unreadable", code: 0, text: "nonsense" }, { tag: "timeout", code: 143, text: "", late: true }]
    }
    function test_failed_df_gives_way_to_btrfs(data) {
      var fs = "/sys/fs/btrfs/12345678-1234-1234-1234-123456789abc/"
      var dump = "MARK 1\\nF 1 /sys/class/block/sda1/size 1000\\nF 1 " + fs + "allocation/data/disk_used 256000\\nF 1 "
        + fs + "allocation/metadata/disk_used 0\\nF 1 " + fs + "allocation/system/disk_used 0"
      var panel = panelOf()
      widget.open()
      wait(20)
      process("sample").finish(0, "MARK 1")
      process("discover").finish(0, "MARK 1\\nROOT /dev/sda1\\nDIR " + fs.split("/")[4] + "\\nF 1 " + fs + "devices/sda1/size 1000")
      process("df").finish(0, "1B-blocks Used\\n1000 250")
      process("sample").finish(0, dump)
      compare(panel.view.diskPercent, 25)
      panel.dfCachedAt = 1
      panel.sampleFull()
      process("sample").finish(0, dump)
      compare(panel.view.diskPercent, 25)
      if (!data.late) process("df").finish(data.code, data.text)
      tryVerify(function() { return panel.view.diskPercent === null }, data.late ? 3000 : 0)
      compare(panel.dfCachedAt, -1)
      if (process("sample").running) process("sample").finish(0, dump)
      panel.sampleFull()
      verify(process("sample").command.join(" ").indexOf("btrfs") > 0)
      process("sample").finish(0, dump)
      compare(panel.view.diskPercent, 50)
      process("df").finish(data.code, data.text)
      compare(panel.view.diskPercent, 50)
    }
    function test_core_bars_are_kept_between_samples() {
      function find(item) {
        if ("itemAt" in item) return item
        for (var i = 0; i < item.children.length; i++) {
          var hit = find(item.children[i])
          if (hit) return hit
        }
        return null
      }
      var bars = find(popupOf())
      panelOf().view = { cores: [10, 20], battery: null }
      var first = bars.itemAt(0)
      verify(first)
      compare(first.children[1].height, first.height * 0.1)
      panelOf().view = { cores: [50, 20], battery: null }
      verify(bars.itemAt(0) === first)
      compare(first.children[1].height, first.height * 0.5)
    }
    function test_open_is_cheap_and_discovery_is_kept() {
      widget.open()
      wait(20)
      compare(starts(), "df discover sample test")
      verify(process("sample").command.indexOf("/proc/stat") > 0)
      var sample = process("sample")
      sample.finish(0, "MARK 1\\nF 1 /proc/meminfo MemTotal: 100 kB\\\\nMemAvailable: 25 kB\\\\n")
      var panel = widget.resources.concat(widget.children).filter(function(c) { return c.item })[0].item
      compare(panel.view.memPercent, 75)
      compare(panel.view.gpuState, "pending")
      process("df").finish(0, "1B-blocks Used\\n1000 250")
      process("test").finish(1)
      process("discover").finish(0, "MARK 1\\nROOT /dev/sda1")
      compare(starts(), "df discover sample sample test")
      process("sample").finish(0, "MARK 1")
      compare(panel.view.gpuState, "na")
      widget.close()
      Quickshell.starts = []
      widget.open()
      wait(20)
      compare(starts(), "sample test")
    }
    function test_abandoned_readers_never_pile_up() {
      widget.open()
      wait(20)
      widget.close()
      widget.open()
      wait(20)
      compare(starts(), "df discover sample test")
      wait(4200)
      compare(starts(), "df discover sample test")
      process("sample").finish(143, "")
      wait(2100)
      compare(starts(), "df discover sample sample test")
    }
    function test_vertical_bar_does_not_poll() {
      make({ showCpu: true }, true)
      wait(20)
      compare(Quickshell.cpuReads, 0)
      make({ showCpu: true }, false)
      wait(20)
      compare(Quickshell.cpuReads, 1)
    }
    function test_focus_does_not_reopen() {
      button.forceActiveFocus()
      compare(widget.opened, true)
      widget.close()
      compare(button.focus, false)
      compare(widget.opened, false)
    }
  }
}
`;

test("widget behaviour in QML", { skip: runner ? false : "needs qmltestrunner (Qt 6)" }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mf-qml-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(stubs)) {
    const file = path.join(tmp, "imports", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const input = path.join(tmp, "tst_widget.qml");
  fs.writeFileSync(input, cases.replace("WIDGET", pathToFileURL(widgetDir).href).replace("MAINFRAME", path.resolve(widgetDir, "../mainframe")));
  const run = spawnSync(runner, ["-platform", "offscreen", "-import", path.join(tmp, "imports"), "-input", input], {
    encoding: "utf8", timeout: 60000, env: { ...process.env, QT_QPA_PLATFORM: "offscreen", QT_QUICK_BACKEND: "software", QT_FORCE_STDERR_LOGGING: "1" }
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /, 0 failed, 0 skipped/);
  assert.doesNotMatch(run.stdout + run.stderr, /TypeError|ReferenceError|is not a type/);
});
