import QtQuick

// Own file on purpose: a running Quickshell cannot hot-reload a new inline component in a file it already loaded.
ThemedButton {
  // The window uses Space to scroll the page.
  Keys.onShortcutOverride: function(event) { event.accepted = event.key === Qt.Key_Space && event.modifiers === Qt.NoModifier }
  Keys.onReturnPressed: function(event) { if (!event.isAutoRepeat) clicked() }
  Keys.onEnterPressed: function(event) { if (!event.isAutoRepeat) clicked() }
}
