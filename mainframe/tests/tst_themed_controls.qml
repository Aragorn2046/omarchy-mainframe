import QtQuick
import QtTest
import ".." as Mainframe
import "../lib/hosts.js" as Hosts

TestCase {
  id: test
  name: "ThemedControls"
  width: 500; height: 300
  visible: true
  when: windowShown

  Mainframe.ThemedButton { id: button; x: 10; y: 10; text: "Test"; accent: "#ff0000" }
  Mainframe.ThemedTextField { id: field; x: 10; y: 50; width: 160; placeholderText: "Name"; accent: "#ff0000" }
  Mainframe.ThemedComboBox { id: combo; x: 10; y: 90; model: ["one", "two"]; accent: "#ff0000" }
  Mainframe.ThemedCheckBox { id: check; x: 10; y: 130; text: "Show unavailable providers"; accent: "#ff0000" }

  Component {
    id: overlayComponent
    Mainframe.SettingsOverlay {
      width: 720; height: 600
      ink: "#eeeeee"; mutedInk: "#888888"; accent: "#ff0000"
      cardColor: "#202020"; borderColor: "#555555"
      config: ({hosts:{hosts:[{name:"Day", ssh:"day"}]}, accounts:{accounts:[]}, settings:{overviewView:"systems", showUnavailable:false}})
    }
  }

  function test_overlay_loads() {
    var overlay = overlayComponent.createObject(test)
    verify(overlay !== null)
    wait(0)
    overlay.destroy()
  }

  function test_host_name_stays_unchanged_in_settings() {
    var config = {hosts:{hosts:[{name:"Day", ssh:"day"}]}, accounts:{accounts:[]}, settings:{overviewView:"systems", showUnavailable:false}}
    var overlay = overlayComponent.createObject(test, {config:config})
    function findText(item, expected) {
      if (item.text === expected) return item
      var children = item.children || []
      for (var i = 0; i < children.length; i++) {
        var found = findText(children[i], expected)
        if (found) return found
      }
      return null
    }
    wait(30)
    var notice = findText(overlay, "Day  ·  day")
    verify(notice !== null && notice.visible)
    verify(!notice.truncated)
    compare(overlay.config.hosts.hosts[0].name, "Day")
    overlay.destroy()
  }

  function test_settings_save_emits_only_the_changed_key() {
    var overlay = overlayComponent.createObject(test, {
      config: {hosts:{hosts:[]}, accounts:{accounts:[]}, settings:{
        overviewView:"systems", showUnavailable:false, theme:"example",
        style:"cyberpunk", cyber:{hudFrames:false}, futureSetting:42
      }}
    })
    var saved = null
    overlay.save.connect(function(kind, value) { if (kind === "settings") saved = value })
    overlay.saveSetting("overviewView", "agents")
    compare(saved.overviewView, "agents")
    compare(Object.keys(saved).length, 1)
    overlay.destroy()
  }

  function test_host_always_on_switch() {
    var overlay = overlayComponent.createObject(test, {
      config:{hosts:{hosts:[{name:"Acorn", ssh:"acorn", port:2222}, {name:"Birch", ssh:"birch", always_on:true}]},
        accounts:{accounts:[]}, settings:{}}
    })
    var saved = null
    overlay.save.connect(function(kind, value) { if (kind === "hosts") saved = value })
    var acorn = findChild(overlay, "host-always-on-acorn"), birch = findChild(overlay, "host-always-on-birch")
    verify(acorn && birch)
    verify(!acorn.checked)
    verify(birch.checked)
    compare(acorn.text, "Always on")
    compare(acorn.Accessible.description, "Warn when it does not answer")
    mouseClick(acorn)
    compare(saved.hosts[0].always_on, true)
    compare(saved.hosts[0].port, 2222)
    compare(saved.hosts[1].always_on, true)
    verify(!acorn.checked)
    var enabled = saved
    mouseClick(birch)
    compare(saved.hosts[1].always_on, false)
    verify(saved.hosts[0].always_on === undefined)
    verify(birch.checked)
    overlay.config = {hosts:enabled, accounts:{accounts:[]}, settings:{}}
    verify(findChild(overlay, "host-always-on-acorn").checked)
    overlay.destroy()
  }

  function test_cyber_settings_controls() {
    var overlay = overlayComponent.createObject(test, {config:{hosts:{hosts:[]}, accounts:{accounts:[]}, settings:{style:"classic", cyber:{hudFrames:false, future:true}}}})
    var saved = null
    overlay.save.connect(function(kind, value) { if (kind === "settings") saved = value })
    compare(findChild(overlay, "cyber-switch-hudFrames"), null)
    overlay.config = {hosts:{hosts:[]}, accounts:{accounts:[]}, settings:{style:"cyberpunk", cyber:{hudFrames:false, future:true}}}
    var hud = findChild(overlay, "cyber-switch-hudFrames")
    verify(hud !== null && !hud.checked)
    verify(findChild(overlay, "cyber-switch-bootSequence").checked)
    overlay.saveCyber("neonGlow", false)
    compare(saved.cyber.hudFrames, false)
    compare(saved.cyber.neonGlow, false)
    compare(saved.cyber.future, true)
    overlay.config = {hosts:{hosts:[]}, accounts:{accounts:[]}, settings:{style:"classic"}}
    compare(findChild(overlay, "cyber-switch-hudFrames"), null)
    overlay.destroy()
  }

  function test_cyber_delegates_survive_save() {
    var overlay = overlayComponent.createObject(test, {config:{hosts:{hosts:[]}, accounts:{accounts:[]}, settings:{style:"cyberpunk", cyber:{}}}})
    var keys = ["hudFrames", "neonGlow", "gridBackdrop", "displayFont", "segmentedMeters", "dataAnimations", "titleGlitch", "scanlineSweep", "pulsingStatusDots", "bootSequence"]
    var delegates = keys.map(function(key) { return findChild(overlay, "cyber-switch-" + key) })
    overlay.save.connect(function(kind, value) {
      overlay.config = {hosts:{hosts:[]}, accounts:{accounts:[]}, settings:{style:"cyberpunk", cyber:value.cyber}}
    })
    delegates[0].toggle(); delegates[0].clicked()
    compare(delegates[0].checked, false)
    for (var i = 0; i < keys.length; i++) compare(findChild(overlay, "cyber-switch-" + keys[i]), delegates[i])
    overlay.destroy()
  }

  function test_controls() {
    compare(button.height, 30)
    compare(field.height, 30)
    compare(combo.height, 30)
    compare(button.font.pixelSize, 15)
    compare(field.placeholderTextColor, field.mutedInk)
    mouseClick(check)
    verify(check.checked)
    compare(check.indicator.border.color, check.accent)
    mouseClick(combo)
    tryVerify(function() { return combo.popup.visible })
    compare(combo.popup.background.color, combo.cardColor)
    keyClick(Qt.Key_Down)
    keyClick(Qt.Key_Return)
    compare(combo.currentIndex, 1)
  }
}
