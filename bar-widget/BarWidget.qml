import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Ui as Ui

Ui.BarWidget {
  id: root
  moduleName: "io.github.aragorn2046.mainframe"

  property bool stickyOpen: false
  property bool suppressHover: false
  // Mouse clicks can move active focus onto the button after the click handler.
  // Ignore those so a click that closed the popup, or launched Mainframe, does
  // not immediately open it again. Tab focus has no recent pointer press.
  property double pointerDownAt: -1
  // forceActiveFocus re-emits activeFocusChanged before it returns. Set for
  // that call, and for a focus gain that is itself opening the popup, so the
  // handler cannot re-enter openSticky or take focus again.
  property bool focusOpenGuard: false
  property bool clickPending: false
  property bool mainframeClickWasOpen: false

  readonly property bool showCpu: setting("showCpu", false) === true
  readonly property string cpuText: panelLoader.item ? panelLoader.item.cpuText : "\u2014"
  readonly property bool overButton: button.tooltipHovered
  readonly property bool overPopup: panelLoader.item ? panelLoader.item.pointerInside === true : false
  readonly property bool opened: panelLoader.item ? panelLoader.item.opened === true : false
  readonly property bool popupVisible: panelLoader.item ? panelLoader.item.popupVisible === true : false
  // The bar's popout identity is this slot item, not the nested panel.
  readonly property bool popoutSwitchClosing: panelLoader.item ? panelLoader.item.popoutSwitchClosing === true : false

  function injectPanel() {
    var target = panelLoader.item
    if (!target) return
    if ("bar" in target) target.bar = root.bar
    if ("settings" in target) target.settings = root.settings
    if ("anchorItem" in target) target.anchorItem = button
    if ("hostWidget" in target) target.hostWidget = root
  }

  function openFromHover() {
    if (stickyOpen || suppressHover) return
    var panel = panelLoader.item
    if (!panel) return
    leaveTimer.stop()
    panel.sticky = false
    panel.open()
  }

  function openSticky() {
    var panel = panelLoader.item
    if (!panel) return
    suppressHover = false
    stickyOpen = true
    leaveTimer.stop()
    panel.sticky = true
    panel.open()
    // The focus handler sets the guard before calling in. The button already
    // holds the gain; forceActiveFocus from here would re-enter the handler.
    if (focusOpenGuard) return
    focusOpenGuard = true
    button.forceActiveFocus()
    focusOpenGuard = false
  }

  function probeMainframeClick() {
    var panel = panelLoader.item
    if (!panel || mainframeProbe.running) return
    mainframeClickWasOpen = opened
    if (!panel.fullWindowCheck.length) {
      finishMainframeClick(false)
      return
    }
    clickPending = true
    mainframeProbe.command = panel.fullWindowCheck
    mainframeProbe.running = true
  }

  // A click that is still being checked must not undo a later close. The focus
  // goes too: the button would get it back with the window and open the popup.
  function dismiss() {
    clickPending = false
    mainframeProbe.running = false
    stickyOpen = false
    leaveTimer.stop()
    button.focus = false
  }

  function finishMainframeClick(present) {
    if (present) {
      suppressHover = overButton || overPopup
      close()
      if (bar) bar.run("omarchy-launch-or-focus mainframe 'uwsm-app -- env -u QT_QPA_PLATFORMTHEME qs -c mainframe'")
      return
    }
    if (mainframeClickWasOpen) {
      suppressHover = overButton || overPopup
      close()
    } else {
      openSticky()
    }
  }

  function open() {
    openSticky()
  }

  function close() {
    dismiss()
    var panel = panelLoader.item
    if (!panel) return
    panel.sticky = false
    panel.close()
  }

  function toggle() {
    if (opened) close()
    else openSticky()
  }

  function closeForPopoutSwitch() {
    var panel = panelLoader.item
    dismiss()
    if (panel && panel.closeForPopoutSwitch) panel.closeForPopoutSwitch()
  }

  function syncPointer() {
    if (suppressHover) {
      if (!overButton && !overPopup) suppressHover = false
      return
    }
    if (stickyOpen) return
    if (overButton || overPopup) {
      leaveTimer.stop()
      // Only the button opens a closed popup. The fading card can still
      // contain the pointer after a close, and that must not reopen it.
      if (!opened && overButton) openFromHover()
      return
    }
    if (opened) leaveTimer.restart()
  }

  onBarChanged: injectPanel()
  onSettingsChanged: injectPanel()
  onOverButtonChanged: syncPointer()
  onOverPopupChanged: syncPointer()
  // The popup can close without BarWidget.close() (outside click, another
  // popout, the card hiding itself). stickyOpen must drop on every close or
  // the next hover is ignored.
  onOpenedChanged: {
    if (!opened) dismiss()
  }
  onPopupVisibleChanged: {
    if (!popupVisible && opened) dismiss()
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  Timer {
    id: leaveTimer
    interval: 200
    repeat: false
    onTriggered: {
      if (!root.stickyOpen && !root.overButton && !root.overPopup) root.close()
    }
  }

  Process {
    id: mainframeProbe
    onExited: function(exitCode) {
      if (!root.clickPending) return
      root.clickPending = false
      root.finishMainframeClick(exitCode === 0)
    }
  }

  IpcHandler {
    target: "io.github.aragorn2046.mainframe"

    function open(): void { root.open() }
    function close(): void { root.close() }
    function show(): void { root.open() }
    function hide(): void { root.close() }
    function toggle(): void { root.toggle() }
  }

  Loader {
    id: panelLoader
    active: true
    source: Qt.resolvedUrl("Panel.qml")
    visible: false
    onLoaded: {
      root.injectPanel()
      Qt.callLater(root.injectPanel)
    }
  }

  Ui.BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    activeFocusOnTab: true
    text: "\uf4bc"
    labelText: root.showCpu && !root.vertical ? root.cpuText : ""
    tooltipText: ""

    onPressed: function(b) {
      root.pointerDownAt = Date.now()
      if (b !== Qt.LeftButton) return
      root.probeMainframeClick()
    }

    onActiveFocusChanged: {
      if (root.focusOpenGuard) return
      if (!activeFocus) return
      if (root.pointerDownAt >= 0 && Date.now() - root.pointerDownAt < 400) return
      root.focusOpenGuard = true
      root.openSticky()
      root.focusOpenGuard = false
    }

    Keys.onEscapePressed: function(event) {
      root.close()
      event.accepted = true
    }
  }
}
