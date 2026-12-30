import QtQuick
import QtQuick.Layouts
import "cyber" as Cyber
import "lib/agents.js" as Agents
import "lib/usage_value.js" as UsageValue
import "lib/jev.js" as Jev
import "lib/arrange.js" as Arrange

Item {
  id: root
  property var cyberStyle: null
  property alias flick: scrollView
  property var rows: []
  property var jevData: null
  property var apiCredits: []
  property var apiCreditAccounts: ({})
  property var fleetLiveAgents: ({total:0, reporting:0, hostsTotal:0, hosts:[], accounts:[]})
  function liveAge(seconds) { if (seconds == null) return '—'; var m = Math.floor(seconds / 60), h = Math.floor(m / 60); return h ? h + 'h ' + (m % 60) + 'm' : m ? m + 'm' : Math.floor(seconds) + 's' }
  function liveMemory(bytes) { return bytes == null ? '—' : (bytes / 1048576).toFixed(0) + ' MB' }
  property var accountActivity: ({dates:[], providerDates:{}, cards:{}, aliases:{}, peak:{claude:0,codex:0}, scope:{short:'',reported:[],missing:[],partial:false,partialHosts:[]}})
  readonly property var jevRow: {
    if (!jevData || !jevData.present) return null
    var minutes = jevData.age_s == null ? null : Math.floor(jevData.age_s / 60)
    var age = minutes === null ? 'Updated —' : minutes < 1 ? 'Updated just now' : 'Updated ' + minutes + ' min ago'
    var cost = Jev.money(jevData.month_usd)
    var reset = jevData.capState === 'ok' ? cost + ' of ' + Jev.money(jevData.cap) + ' cap' : cost + ' · cap unknown'
    return {kind:'jev', category:'llm', provider:'jev', name:'Jev', tier:'decisions', age:age,
      limits:[{label:'Month to date · ' + (jevData.scope || '0 OF 0 MACHINES'), percent:jevData.percent, level:jevData.level, reset:reset}], activity:[], models:[]}
  }
  readonly property var displayRows: Agents.fold(rows)
  readonly property var creditRows: Agents.normalizeApiCredits(apiCredits, Date.now())
  property var arrangement: ({order:[], hidden:[], expanded:[]})
  property bool compact: width < 600
  signal arrangeRequested()
  signal saveArrangement(var saved)
  function cardModels(card) { return card.sharedStatsWith ? [] : card.models || [] }
  function toggleModelLists() {
    var lists = arranged.cards.filter(function(item) { return root.cardModels(item.card).length > 1 })
                             .map(function(item) { return item.ids })
    if (!lists.length) return
    var open = !lists.every(function(ids) { return Arrange.isExpanded({ids:ids}, root.arrangement) })
    saveArrangement(lists.reduce(function(saved, ids) { return Arrange.setExpanded(saved, root.arrangeItems, ids[0], open) }, arrangement))
  }
  readonly property var arrangeItems: Agents.arrangeItems(Agents.sections(displayRows.concat(jevRow ? [jevRow] : []), creditRows, apiCreditAccounts))
  readonly property var hiddenItems: arrangeItems.filter(function(item) { return Arrange.isHidden(item, root.arrangement) })
  readonly property var arranged: Agents.layers(Arrange.visible(arrangeItems, arrangement))
  readonly property int minimumCardWidth: 270
  readonly property var cardRows: [Agents.evenRows(arranged.upperCount, scrollView.width, minimumCardWidth),
    Agents.evenRows(arranged.cards.length - arranged.upperCount, scrollView.width, minimumCardWidth)]
  readonly property var hostRows: Agents.evenRows(reportingHosts.length, machineGrid.width, 160)
  readonly property string displayFamily: cyberStyle && cyberStyle.displayFont ? cyberStyle.fontFamily : 'monospace'
  property double geminiClock: Date.now()
  onVisibleChanged: if (visible) {
    geminiClock = Date.now()
    if (revealedId) scheduleLayout()
  }
  onApiCreditsChanged: geminiClock = Date.now()
  Timer {
    interval: 60000 - root.geminiClock % 60000; repeat: true
    running: root.visible && (root.creditRows.some(function(row) { return !!row.reading }) ||
      root.displayRows.some(function(row) { return !!row.geminiPlan }))
    onRunningChanged: if (running) root.geminiClock = Date.now()
    onTriggered: root.geminiClock = Date.now()
  }
  readonly property var reportingHosts: (fleetLiveAgents.hosts || []).filter(function(host) { return host.status === 'reporting' })
  readonly property var missingHosts: (fleetLiveAgents.hosts || []).filter(function(host) { return host.status !== 'reporting' })
  function unbreakable(text) { return String(text).replace(/ /g, '\u00a0') }
  function providerText(providers) { return (providers || []).map(function(p) { return root.unbreakable((p.label || p.provider) + ' ' + p.count) }).join(' · ') }
  function reportText(reports) {
    return (reports || []).map(function(report) {
      return report.name + (typeof report.percent === 'number' && isFinite(report.percent) ? ' (' + Agents.reportPercent(report.percent) + ')' : '') + (report.stale ? (report.age === 'age unknown' ? ' (last reading age unknown)' : ' (last reading ' + report.age + ' ago)') : '')
    }).join(' · ')
  }
  function accountText(accounts) {
    accounts = accounts || []
    return accounts.map(function(a) {
      var duplicate = accounts.some(function(b) { return b !== a && b.label === a.label })
      return root.unbreakable(a.label + (duplicate ? ' (' + (a.providerLabel || a.provider) + ')' : '') + ' ' + a.count)
    }).join(' · ')
  }
  property var expandedHosts: Object.create(null)
  function toggleHost(host) {
    var next = Object.assign(Object.create(null), expandedHosts)
    next[host] = !next[host]
    expandedHosts = next
  }
  readonly property var valueTotals: [{label:'TODAY', key:'today'}, {label:'LAST 7 DAYS', key:'seven'}, {label:'LAST 30 DAYS', key:'thirty'}].map(function(row) {
    return {label:row.label, value:valueData.totals[row.key], atLeast:!!(valueData.atLeast && valueData.atLeast[row.key]), missing:UsageValue.missingText(valueData.missing && valueData.missing[row.key])}
  })
  readonly property var valueRows: [{name:'Claude', totals:valueData.providers.claude}, {name:'Codex', totals:valueData.providers.codex}].concat(valueData.hosts)
  readonly property var realSpend: UsageValue.realSpend(creditRows, jevData, geminiClock)
  property var valueData: ({totals:{today:0,seven:0,thirty:0},providers:{claude:{},codex:{}},hosts:[],unpriced:[],partial:true,excluded:0})
  property color ink; property color mutedInk; property color accent; property color warning; property color critical
  property color cardColor; property color borderColor; property color track
  property bool busy: false
  property string status: ''
  signal refresh()
  property string revealedId: ''
  property string revealedGeometry: ''
  property real revealOpacity: 0
  function revealIndex(id) {
    return arranged.cards.findIndex(function(item) { return item.ids.indexOf(id) >= 0 })
  }
  function hasCard(id) { return revealIndex(id) >= 0 }
  function reveal(id) {
    if (!hasCard(id)) return false
    revealHighlight.stop()
    revealedId = id
    revealedGeometry = ''
    revealOpacity = 0
    scheduleLayout()
    return true
  }
  function positionRevealedCard() {
    if (!revealedId || !visible || scrollView.height <= 0) return
    var index = revealIndex(revealedId)
    if (index < 0) {
      revealHighlight.stop()
      revealedId = ''
      revealOpacity = 0
      return
    }
    var card = cardRepeater.itemAt(index)
    if (!card || card.height <= 0) return
    var geometry = [card.y, card.height, scrollView.height, scrollView.contentHeight].join(':')
    if (geometry === revealedGeometry) return
    if (!revealedGeometry) {
      scrollView.cancelFlick()
      revealHighlight.start()
    }
    revealedGeometry = geometry
    var top = card.y, bottom = top + card.height
    var y = scrollView.contentY, height = scrollView.height
    if (card.height > height) y = top - 8
    else if (top < y) y = top
    else if (bottom > y + height) y = bottom - height
    scrollView.contentY = Math.max(0, Math.min(y, scrollView.contentHeight - height))
  }
  SequentialAnimation {
    id: revealHighlight
    PropertyAction { target: root; property: 'revealOpacity'; value: 1 }
    PauseAnimation { duration: 4000 }
    NumberAnimation { target: root; property: 'revealOpacity'; to: 0; duration: 350 }
    onFinished: root.revealedId = ''
  }
  function tapTargetAt(item, point) {
    if (scrollView.mapFromItem(item, point).y < 0) return false
    var target = scrollView.contentItem
    while (target && !target.tapTarget) {
      var inside = target.mapFromItem(item, point)
      target = target.childAt(inside.x, inside.y)
    }
    return !!target
  }
  function scheduleLayout() { Qt.callLater(updateLayout) }
  onArrangedChanged: scheduleLayout()
  onCardRowsChanged: scheduleLayout()
  onHostRowsChanged: scheduleLayout()
  function placeRows(rows, repeater, first, top) {
    var singleColumn = rows.length > 0 && rows[0].length === 1, previousKey
    rows.forEach(function(row) {
      var height = 0, headingHeight = 0
      row.forEach(function(slot, column) {
        var item = repeater.itemAt(first + column)
        if (!item) return
        item.x = slot.x; item.width = slot.width
        height = Math.max(height, item.contentHeight)
        if (item.headingItem) {
          item.showHeading = (column === 0 && !singleColumn) || item.entry.key !== previousKey
          previousKey = item.entry.key
          if (item.showHeading) headingHeight = Math.max(headingHeight, item.headingItem.height)
        }
      })
      if (headingHeight) top += headingHeight + 10
      for (var i = 0; i < row.length; i++) {
        var item = repeater.itemAt(first + i)
        if (item) { item.y = top; item.height = height }
      }
      first += row.length
      top += height + 10
    })
    return top
  }
  function updateLayout() {
    machineGrid.implicitHeight = Math.max(0, placeRows(hostRows, hostRepeater, 0, 0) - 10)
    var top = 0
    for (var layer = 0; layer < 3; layer++) {
      if (arranged.liveAt === layer) { liveCard.y = top; top += liveCard.height + 10 }
      if (layer < 2) top = placeRows(cardRows[layer], cardRepeater, layer ? arranged.upperCount : 0, top)
    }
    valueCard.y = top
    positionRevealedCard()
  }
  function checkLayout() {
    var failures = 0
    function differs(a, b) { return Math.abs(a - b) > 0.01 }
    function checkRows(rows, repeater, first, top) {
      var singleColumn = rows.length > 0 && rows[0].length === 1, previousKey
      rows.forEach(function(row) {
        var items = row.map(function(slot, column) { return repeater.itemAt(first + column) })
        if (items.some(function(item) { return !item })) { failures++; return }
        var headingHeight = 0, height = 0
        items.forEach(function(item) {
          height = Math.max(height, item.contentHeight)
          if (item.showHeading) headingHeight = Math.max(headingHeight, item.headingItem.height)
        })
        if (headingHeight) top += headingHeight + 10
        items.forEach(function(item, column) {
          if (differs(item.x, row[column].x) || differs(item.width, row[column].width) ||
              Math.abs(item.width - items[0].width) > 1 || differs(item.y, top) || differs(item.height, height)) failures++
          if (item.headingItem) {
            var show = (column === 0 && !singleColumn) || item.entry.key !== previousKey
            previousKey = item.entry.key
            if (item.showHeading !== show || (show && (differs(item.headingItem.y, -item.headingItem.height - 10) ||
                differs(item.headingItem.width, item.width)))) failures++
          } else if (root.compact && item.height < 44) failures++
        })
        first += row.length
        top += height + 10
      })
      return top
    }
    var top = 0
    for (var layer = 0; layer < 3; layer++) {
      if (arranged.liveAt === layer) {
        var hostBottom = Math.max(0, checkRows(hostRows, hostRepeater, 0, 0) - 10)
        if (differs(liveCard.width, scrollView.width) || differs(liveCard.x, 0) || differs(liveCard.y, top) ||
            differs(liveCard.height, liveCard.contentHeight) ||
            (hostRows.length && (differs(machineGrid.height, hostBottom) || differs(machineGrid.width, liveCard.width) ||
              differs(machineGrid.x + liveContent.x, 0)))) failures++
        top += liveCard.height + 10
      }
      if (layer < 2) top = checkRows(cardRows[layer], cardRepeater, layer ? arranged.upperCount : 0, top)
    }
    if (differs(valueCard.y, top)) failures++

    var rectangles = []
    function addRect(item) {
      if (!item || !item.visible || item.width <= 0 || item.height <= 0) return
      var pos = item.mapToItem(sections, 0, 0)
      var rect = {x:pos.x, y:pos.y, right:pos.x + item.width, bottom:pos.y + item.height}
      if (rect.x < -0.01 || rect.right > scrollView.width + 0.01) failures++
      for (var i = 0; i < rectangles.length; i++) {
        var other = rectangles[i]
        if (rect.x < other.right - 0.01 && rect.right > other.x + 0.01 &&
            rect.y < other.bottom - 0.01 && rect.bottom > other.y + 0.01) failures++
      }
      rectangles.push(rect)
    }
    addRect(liveCard)
    for (var i = 0; i < cardRepeater.count; i++) {
      var card = cardRepeater.itemAt(i)
      if (!card) continue
      addRect(card)
      addRect(card.headingItem)
    }
    addRect(valueCard)
    return failures
  }
  ColumnLayout {
    anchors.fill: parent; spacing: 10
    RowLayout {
      Layout.fillWidth: true; z: 1
      Text { textFormat: Text.PlainText; text: 'AGENT USAGE'; color: root.mutedInk; font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 12; Layout.fillWidth: true }
      Item {
        implicitWidth: arrangeButton.implicitWidth
        PageButton {
          id: arrangeButton; objectName: 'agents-arrange'
          ink: root.mutedInk; mutedInk: root.mutedInk; accent: root.accent; cardColor: root.cardColor; borderColor: root.borderColor
          // In compact mode the button looks the same, but its touch area also covers the free space around it.
          topInset: root.compact ? 4 : 0; bottomInset: root.compact ? 18 : 0
          anchors.verticalCenter: parent.verticalCenter; anchors.verticalCenterOffset: (bottomInset - topInset) / 2
          height: 22 + topInset + bottomInset; topPadding: 2 + topInset; bottomPadding: 2 + bottomInset; leftPadding: 8; rightPadding: 8; font.pixelSize: 11
          containmentMask: QtObject {
            function contains(point: point): bool {
              return point.x >= 0 && point.y >= 0 && point.x < arrangeButton.width && point.y < arrangeButton.height &&
                !(root.compact && root.tapTargetAt(arrangeButton, point))
            }
          }
          focusPolicy: Qt.TabFocus; text: 'Arrange'; Accessible.name: 'Arrange cards'
          onClicked: root.arrangeRequested()
        }
      }
      Text { textFormat: Text.PlainText; text: root.status; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 12 }

    }
    Text { objectName: 'agents-empty'; textFormat: Text.PlainText; visible: root.arrangeItems.length === 1; text: 'No agent usage reports yet.'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 13 }
    Flickable {
      id: scrollView
      Layout.fillWidth: true; Layout.fillHeight: true; clip: true
      contentWidth: width; contentHeight: sections.y + sections.height
      onHeightChanged: if (root.revealedId) root.scheduleLayout()
      onContentHeightChanged: if (root.revealedId) root.scheduleLayout()
      Item {
        id: sections; width: scrollView.width; height: valueCard.y + valueCard.height + (root.hiddenItems.length ? hiddenLine.height + 10 : 0)
        Rectangle {
          id: liveCard; objectName: 'agents-live-card'; visible: root.arranged.liveAt >= 0
          readonly property real contentHeight: liveContent.implicitHeight + 20
          width: sections.width; height: contentHeight
          onContentHeightChanged: root.scheduleLayout()
          radius: root.cyberStyle && root.cyberStyle.hudFrames ? 0 : 10; color: root.cardColor; border.width: root.cyberStyle && root.cyberStyle.hudFrames ? 0 : 1; border.color: root.borderColor; clip: true
          Loader { objectName: 'cyber-hud-loader'; anchors.fill: parent; active: root.cyberStyle && root.cyberStyle.hudFrames; sourceComponent: Cyber.HudFrame { accent: root.accent } }
          ColumnLayout {
            id: liveContent; anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top; anchors.topMargin: 10; spacing: 6
            Flow {
              Layout.fillWidth: true; Layout.leftMargin: 12; Layout.rightMargin: 12; spacing: 8
              Text { textFormat: Text.PlainText; text: 'Running now'; color: root.ink; font.family: root.displayFamily; font.pixelSize: 12; font.bold: true }
              Text { textFormat: Text.PlainText; objectName: 'agents-live-total'; text: root.fleetLiveAgents.reporting > 0 ? String(root.fleetLiveAgents.total || 0) + (root.fleetLiveAgents.truncated ? '+' : '') : '—'; color: root.ink; font.family: 'monospace'; font.pixelSize: 12; font.bold: true }
              Text { textFormat: Text.PlainText; objectName: 'agents-live-reporting'; text: (root.fleetLiveAgents.reporting || 0) + '/' + (root.fleetLiveAgents.hostsTotal || 0) + ' reporting'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11 }
              Text { objectName: 'agents-live-providers'; visible: root.fleetLiveAgents.reporting > 1 && text !== ''; width: Math.min(implicitWidth, parent.width); textFormat: Text.PlainText; text: root.providerText(root.fleetLiveAgents.providers); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
            }
            Text { textFormat: Text.PlainText; objectName: 'agents-live-empty'; Layout.fillWidth: true; Layout.leftMargin: 12; Layout.rightMargin: 12; visible: root.fleetLiveAgents.total === 0; text: root.fleetLiveAgents.reporting > 0 ? 'No agents running' : 'No machine reporting'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 12; elide: Text.ElideRight }
            Item {
              id: machineGrid; Layout.fillWidth: true; visible: root.reportingHosts.length > 0
              Repeater {
                id: hostRepeater; objectName: 'agents-live-hosts'; model: root.reportingHosts.length
                onItemAdded: root.scheduleLayout()
                onItemRemoved: root.scheduleLayout()
                delegate: Item {
                  id: liveHost; objectName: 'agents-live-host-row'
                  required property int index
                  readonly property var modelData: root.reportingHosts[index] || ({})
                  readonly property bool tapTarget: true
                  readonly property bool expanded: root.expandedHosts[modelData.host] === true
                  readonly property real contentHeight: Math.max(root.compact ? 44 : 0, hostContent.implicitHeight)
                  onContentHeightChanged: root.scheduleLayout()
                  Rectangle { objectName: 'agents-live-host-divider'; x: -5 - width / 2; width: 1; height: parent.height; visible: liveHost.x > 0; color: root.borderColor }
                  TapHandler { onTapped: root.toggleHost(liveHost.modelData.host) }
                  ColumnLayout {
                    id: hostContent; anchors.left: parent.left; anchors.right: parent.right; anchors.margins: 12; spacing: 3
                    Flow {
                      id: hostHeading
                      Layout.fillWidth: true; spacing: 5
                      readonly property bool stacked: hostName.implicitWidth + spacing + hostCount.implicitWidth > width
                      Text { id: hostName; textFormat: Text.PlainText; objectName: 'agents-live-host-name'; text: (liveHost.expanded ? '▾ ' : '▸ ') + (liveHost.modelData.host || ''); color: root.ink; font.family: root.displayFamily; font.pixelSize: 12; width: hostHeading.stacked ? parent.width : parent.width - hostHeading.spacing - hostCount.width; height: hostHeading.stacked ? implicitHeight : Math.max(implicitHeight, hostCount.implicitHeight); wrapMode: Text.Wrap; verticalAlignment: Text.AlignVCenter }
                      Text { id: hostCount; textFormat: Text.PlainText; objectName: 'agents-live-host-count'; text: String(liveHost.modelData.count || 0) + (liveHost.modelData.truncated ? '+' : '') + (liveHost.modelData.cap == null ? '' : ' / ' + liveHost.modelData.cap); color: liveHost.modelData.over ? root.critical : root.ink; font.family: root.displayFamily; font.pixelSize: 20; font.bold: true; width: hostHeading.stacked ? parent.width : implicitWidth; wrapMode: Text.Wrap; horizontalAlignment: Text.AlignRight }
                    }
                    Text { textFormat: Text.PlainText; objectName: 'agents-live-host-providers'; Layout.fillWidth: true; text: root.providerText(liveHost.modelData.providers); visible: text !== ''; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
                    Text { textFormat: Text.PlainText; Layout.fillWidth: true; visible: liveHost.modelData.headless > 0; text: liveHost.modelData.headless + ' headless'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10; elide: Text.ElideRight }
                    Repeater {
                      model: liveHost.expanded ? (liveHost.modelData.sessions || []).length : 0
                      delegate: Text {
                        objectName: 'agents-live-session'
                        required property int index
                        readonly property var session: (liveHost.modelData.sessions || [])[index] || null
                        Layout.fillWidth: true; textFormat: Text.PlainText; wrapMode: Text.Wrap
                        visible: session !== null
                        text: session ? (session.label || session.provider) + ' · ' + session.account + ' · ' + (session.project || '—') + ' · ' + root.liveAge(session.age_s) + ' · ' + (session.interactive === true ? 'interactive' : session.interactive === false ? 'headless' : 'unknown') + ' · ' + root.liveMemory(session.rss) : ''
                        color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11
                      }
                    }
                  }
                }
              }
            }
            Text { objectName: 'agents-live-not-reporting'; Layout.fillWidth: true; Layout.leftMargin: 12; Layout.rightMargin: 12; visible: root.missingHosts.length > 0; textFormat: Text.PlainText; text: 'Not reporting: ' + root.missingHosts.map(function(host) { return root.unbreakable(host.host + (host.note ? ' (' + host.note + ')' : '')) }).join(' · '); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
            Text { objectName: 'agents-live-accounts'; Layout.fillWidth: true; Layout.leftMargin: 12; Layout.rightMargin: 12; visible: text !== ''; textFormat: Text.PlainText; text: root.accountText(root.fleetLiveAgents.accounts); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
          }
        }
        Repeater {
          id: cardRepeater; objectName: 'agents-cards-repeater'; model: root.arranged.cards.length
          onItemAdded: root.scheduleLayout()
          onItemRemoved: root.scheduleLayout()
          delegate: Item {
            id: card; objectName: 'agents-card'
            required property int index
            readonly property var entry: root.arranged.cards[index] || ({})
            readonly property var modelData: entry.card || ({name:'', age:'', limits:[], activity:[], models:[]})
            readonly property var limits: {
              var readings = modelData.limits || []
              if (!modelData.geminiPlan) return readings
              return readings.filter(function(limit) {
                return root.geminiClock - limit.geminiQuotaAt <= 7200000 &&
                  (limit.resetMs === null || limit.resetMs > root.geminiClock)
              })
            }
            readonly property var gemini: Agents.geminiSummary(modelData.geminiUsage, root.geminiClock)
            readonly property int rowIndex: root.rows.indexOf(modelData.origin || modelData)
            readonly property var fleetSeries: rowIndex >= 0 && root.accountActivity.cards ? root.accountActivity.cards[rowIndex] : null
            readonly property var fleetAlias: rowIndex >= 0 && root.accountActivity.aliases ? root.accountActivity.aliases[rowIndex] : null
            readonly property bool fleetEligible: !modelData.geminiPlan && !modelData.legacyGemini && !!(modelData.accountKeys && modelData.accountKeys.length) && !!(root.accountActivity.scope.reported || []).length
            readonly property var providerDates: (root.accountActivity.providerDates || {})[modelData.provider] || []
            readonly property bool hasFleet: fleetEligible && providerDates.length > 0
            readonly property var activity: gemini ? gemini.days : fleetEligible ? (fleetSeries ? fleetSeries.days : providerDates.map(function(date) { return {date:date, tokens:0} })) : (modelData.activity || [])
            readonly property bool showActivity: gemini ? gemini.hasDays : (!fleetAlias || !fleetEligible) && activity.length > 0 && (hasFleet || (!modelData.broken && !modelData.sharedStatsWith && !!modelData.showLocalStats))
            readonly property var models: root.cardModels(modelData)
            readonly property var ids: entry.ids || []
            readonly property bool modelsOpen: Arrange.isExpanded({ids:ids}, root.arrangement)
            readonly property real contentHeight: content.implicitHeight + 24
            property alias headingItem: heading
            property bool showHeading: false
            onContentHeightChanged: root.scheduleLayout()
            Text { id: heading; objectName: 'agents-provider-heading'; visible: card.showHeading; y: -height - 10; width: parent.width; text: root.cyberStyle && root.cyberStyle.hudFrames ? (card.entry.subtitle || '').toUpperCase() : (card.entry.subtitle || ''); textFormat: Text.PlainText; color: root.mutedInk; font.family: root.displayFamily; font.pixelSize: 12; elide: Text.ElideRight; onImplicitHeightChanged: root.scheduleLayout() }
            Rectangle {
              id: cardBody
              objectName: 'agents-card-body'
              anchors.fill: parent; clip: true
              radius: root.cyberStyle && root.cyberStyle.hudFrames ? 0 : 10; color: root.cardColor; border.width: root.cyberStyle && root.cyberStyle.hudFrames ? 0 : 1; border.color: root.borderColor
              opacity: (card.gemini ? card.gemini.stale && !card.limits.length : card.modelData.stale) ? 0.55 : 1
              Loader { objectName: "cyber-hud-loader"; anchors.fill: parent; active: root.cyberStyle && root.cyberStyle.hudFrames; sourceComponent: Cyber.HudFrame { accent: root.accent } }
              ColumnLayout {
                id: content; anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top; anchors.margins: 12; spacing: 7
                GridLayout {
                  id: cardTitle
                  Layout.fillWidth: true; rowSpacing: 0
                  columns: !planName.text || Math.ceil(cardName.implicitWidth) + columnSpacing + Math.ceil(planName.implicitWidth) > width ? 1 : 2
                  Text { id: cardName; objectName: 'agents-card-name'; text: card.modelData.name || ''; color: root.ink; textFormat: Text.PlainText; font.family: root.displayFamily; font.pixelSize: 15; font.bold: true; wrapMode: Text.Wrap; Layout.fillWidth: true }
                  Text { id: planName; objectName: 'agents-card-plan'; visible: !!text; text: card.modelData.tier || ''; color: root.mutedInk; textFormat: Text.PlainText; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap; horizontalAlignment: Text.AlignRight; Layout.fillWidth: cardTitle.columns === 1 }
                }
                Text { textFormat: Text.PlainText; visible: !!card.modelData.broken; text: "Can't read this report"; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 12 }
                Text {
                  objectName: 'agents-report-age'; textFormat: Text.PlainText; visible: !card.modelData.broken && card.modelData.kind !== 'api-credits'
                  Layout.fillWidth: true; wrapMode: Text.Wrap
                  text: card.gemini ? card.gemini.age + (card.gemini.stale ? ' · stale' : '') + (card.gemini.partial ? ' · partial' : '') : card.modelData.age || ''
                  color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11
                }
                Text { objectName: 'agents-meter-age'; textFormat: Text.PlainText; visible: !!card.modelData.meterStale && card.limits.length > 0; Layout.fillWidth: true; text: card.modelData.meterAge === 'age unknown' ? 'Last reading on ' + (card.modelData.meterSource || 'this machine') + ': age unknown' : 'Last reading ' + card.modelData.meterAge + ' ago on ' + (card.modelData.meterSource || 'this machine'); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
                Text { visible: !!card.modelData.status; Layout.fillWidth: true; text: card.modelData.status || ''; textFormat: Text.PlainText; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
                Text {
                  objectName: 'agents-card-help'; visible: !!text; Layout.fillWidth: true
                  text: card.modelData.help || (card.modelData.geminiPlan && !card.gemini && !card.limits.length ? 'Google quota readings are unavailable.' : '')
                  textFormat: Text.PlainText; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap
                }
                Repeater {
                  objectName: 'agents-limits-repeater'; model: card.limits.length
                  delegate: ColumnLayout {
                    required property int index
                    readonly property var modelData: card.limits[index] || ({label:'', percent:null, reset:''})
                    readonly property var appearance: Agents.meterAppearance(modelData)
                    Layout.fillWidth: true; spacing: 3
                    GridLayout {
                      id: limitTitle
                      Layout.fillWidth: true; rowSpacing: 0
                      columns: !limitPercent.text || Math.ceil(limitName.implicitWidth) + columnSpacing + Math.ceil(limitPercent.implicitWidth) > width ? 1 : 2
                      Text { id: limitName; objectName: 'agents-limit-title'; Layout.fillWidth: true; text: modelData.label || ''; textFormat: Text.PlainText; color: root.ink; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
                      Text { id: limitPercent; objectName: 'agents-limit-percent'; textFormat: Text.PlainText; visible: !!text; text: appearance.text; Accessible.name: text; color: root.ink; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap; horizontalAlignment: Text.AlignRight; Layout.fillWidth: limitTitle.columns === 1 }
                    }
                    Meter { objectName: 'agents-limit-meter'; visible: card.modelData.kind !== 'jev' || modelData.percent != null; opacity: modelData.stale ? 0.4 : 1; cyberStyle: root.cyberStyle; Layout.fillWidth: true; implicitHeight: 6; fraction: appearance.fraction === null ? 0 : appearance.fraction; fill: appearance.tone === 'neutral' ? root.mutedInk : appearance.tone === 'critical' ? root.critical : appearance.tone === 'warning' ? root.warning : root.accent; track: root.track; critical: appearance.critical; warningInk: root.ink }
                    GridLayout {
                      id: limitTiming
                      Layout.fillWidth: true; visible: !!modelData.reset || !!modelData.forecast; columnSpacing: 10; rowSpacing: 0
                      columns: !resetText.text || !forecastText.text || Math.ceil(resetText.implicitWidth) + columnSpacing + Math.ceil(forecastText.implicitWidth) > width ? 1 : 2
                      Text { id: resetText; objectName: 'agents-limit-reset'; textFormat: Text.PlainText; visible: !!text; text: modelData.reset || ''; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10; wrapMode: Text.Wrap; Layout.fillWidth: true }
                      Text { id: forecastText; objectName: 'agents-limit-forecast'; textFormat: Text.PlainText; visible: !!text; text: modelData.forecast ? modelData.forecast.text : ''; color: modelData.forecast && modelData.forecast.warn ? root.warning : root.mutedInk; font.family: 'monospace'; font.pixelSize: 10; wrapMode: Text.Wrap; horizontalAlignment: Text.AlignRight; Layout.fillWidth: limitTiming.columns === 1 }
                    }
                  }
                }
                ColumnLayout {
                  id: paidRow
                  readonly property var paid: card.modelData.paidAllowance || null
                  visible: paid !== null; Layout.fillWidth: true; spacing: 3
                  Text { objectName: 'agents-paid-allowance'; textFormat: Text.PlainText; text: paidRow.paid ? paidRow.paid.text : ''; color: !paidRow.paid || paidRow.paid.muted ? root.mutedInk : paidRow.paid.critical ? root.critical : root.ink; font.family: 'monospace'; font.pixelSize: 11; Layout.fillWidth: true; wrapMode: Text.Wrap }
                  Meter { objectName: 'agents-paid-meter'; visible: !!paidRow.paid && paidRow.paid.fraction !== null; fraction: paidRow.paid && paidRow.paid.fraction !== null ? paidRow.paid.fraction : 0; cyberStyle: root.cyberStyle; Layout.fillWidth: true; implicitHeight: 6; fill: !paidRow.paid || paidRow.paid.muted ? root.mutedInk : paidRow.paid.critical ? root.critical : root.accent; track: root.track; critical: !!paidRow.paid && paidRow.paid.critical; warningInk: root.ink }
                  Text { objectName: 'agents-paid-reset'; visible: text !== ''; textFormat: Text.PlainText; text: paidRow.paid ? paidRow.paid.reset : ''; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10; Layout.fillWidth: true; wrapMode: Text.Wrap }
                }
                Repeater {
                  objectName: 'agents-api-credits-repeater'
                  model: card.entry.credits || []
                  delegate: Text {
                    required property var modelData
                    readonly property var line: Agents.apiCreditLine(modelData, root.geminiClock)
                    objectName: 'agents-api-credit'; textFormat: Text.PlainText; text: line.text
                    color: line.tone === 'warning' ? root.warning : line.tone === 'muted' ? root.mutedInk : root.ink
                    Layout.fillWidth: true; Layout.minimumWidth: 0; wrapMode: Text.Wrap
                    font.family: 'monospace'; font.pixelSize: 11
                  }
                }
                Text { objectName: 'agents-meter-reports'; textFormat: Text.PlainText; visible: !!(card.modelData.alsoReportedAs && card.modelData.alsoReportedAs.length); Layout.fillWidth: true; text: 'Same meter also reported by ' + root.reportText(card.modelData.alsoReportedAs); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
                Text { objectName: 'agents-meter-folded'; textFormat: Text.PlainText; visible: !!card.modelData.meterFoldedInto; Layout.fillWidth: true; text: (card.modelData.meterFoldedLabels || []).join(', ') + ': same meter as ' + (card.modelData.meterFoldedInto || '') + (root.hiddenItems.some(function(item) { return item.ids.indexOf(card.modelData.meterFoldedIntoId) >= 0 }) ? ' (hidden card)' : ' (shown there)'); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
                Text { objectName: 'agents-shared-stats'; textFormat: Text.PlainText; visible: !!card.modelData.sharedStatsWith; Layout.fillWidth: true; text: 'Local stats shared with ' + Agents.sharedStatsName(card.modelData, root.rows) + (card.modelData.sharedProjectsFolder ? ' (same projects folder)' : ''); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
                Text { objectName: 'agents-same-account'; textFormat: Text.PlainText; visible: !!card.fleetAlias && card.hasFleet; Layout.fillWidth: true; text: 'Same account as ' + (card.fleetAlias ? card.fleetAlias.sameAccountAs : ''); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
                Text {
                  objectName: 'agents-local-stats'; textFormat: Text.PlainText; Layout.fillWidth: true; Layout.minimumWidth: 0
                  visible: !card.modelData.broken && !card.modelData.sharedStatsWith &&
                    (card.modelData.legacyGemini ? !!card.modelData.geminiReportedStats : !!card.modelData.showLocalStats)
                  text: card.modelData.legacyGemini ? 'Reported  ' + (card.modelData.geminiReportedStats || '') :
                    'Today  ' + Agents.units(card.modelData.prompts) + ' prompts · ' + Agents.units(card.modelData.sessions) + ' sessions · ' + Agents.units(card.modelData.tokens) + ' tokens'
                  color: root.ink; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap
                }
                ColumnLayout {
                  visible: !!card.gemini; Layout.fillWidth: true; spacing: 4
                  Text { objectName: 'agents-gemini-today'; textFormat: Text.PlainText; Layout.fillWidth: true; wrapMode: Text.Wrap; text: card.gemini ? 'Today  ' + Agents.geminiTokens(card.gemini.today) : ''; color: root.ink; font.family: 'monospace'; font.pixelSize: 11 }
                  Text { objectName: 'agents-gemini-seven'; textFormat: Text.PlainText; Layout.fillWidth: true; wrapMode: Text.Wrap; text: card.gemini ? 'Last 7 days  ' + Agents.geminiTokens(card.gemini.seven) : ''; color: root.ink; font.family: 'monospace'; font.pixelSize: 11 }
                  Text { objectName: 'agents-gemini-limits'; textFormat: Text.PlainText; Layout.fillWidth: true; wrapMode: Text.Wrap; text: card.limits.length ? 'Google plan limits apply separately.' : 'Google quota readings are unavailable.'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10 }
                  Text { objectName: 'agents-gemini-cost'; textFormat: Text.PlainText; Layout.fillWidth: true; wrapMode: Text.Wrap; visible: !!text; text: card.gemini && card.gemini.costUsd !== null ? '7-day USD estimate  ' + UsageValue.money(card.gemini.costUsd) + (card.gemini.partial ? ' · partial' : '') : ''; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10 }
                }
                Text { objectName: 'agents-activity-label'; textFormat: Text.PlainText; Layout.fillWidth: true; Layout.minimumWidth: 0; wrapMode: Text.Wrap; visible: card.showActivity; text: card.gemini ? 'TOKENS · 7 DAYS · AMSTERDAM' : card.hasFleet ? 'TOKENS · ' + card.activity.length + ' DAYS (UTC) · ' + root.accountActivity.scope.short : 'MESSAGES · ' + card.activity.length + ' DAYS · THIS MACHINE' + (card.modelData.accountKeysStatus && card.modelData.accountKeysStatus !== 'ok' ? ' · no account identity' : ''); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10 }
                Row {
                  id: activityBars
                  visible: card.showActivity; Layout.fillWidth: true; Layout.preferredHeight: 25; spacing: 3
                  property real peak: !card.gemini && card.hasFleet ? Math.max(1, root.accountActivity.peak[card.modelData.provider] || 0) : Math.max(1, ...card.activity.map(function(day) { return day && Number(card.gemini ? day.tokens : day.count) || 0 }))
                  Repeater {
                    objectName: 'agents-activity-repeater'; model: card.activity.length
                    delegate: Item {
                      required property int index
                      readonly property var modelData: card.activity[index] || ({date:'', count:0})
                      readonly property var barCount: card.gemini || card.hasFleet ? modelData.tokens : modelData.count
                      width: Math.max(1, (parent.width - Math.max(0, card.activity.length - 1) * 3) / Math.max(1, card.activity.length)); height: 25
                      Rectangle { objectName: 'agents-activity-bar'; anchors.bottom: parent.bottom; width: parent.width; visible: !card.gemini || parent.barCount != null; height: Math.max(2, parent.height * (Number(parent.barCount) || 0) / parent.parent.peak); color: root.accent; opacity: parent.barCount ? 0.8 : 0.2; radius: 1 }
                      MouseArea { id: hover; anchors.fill: parent; hoverEnabled: true; acceptedButtons: Qt.NoButton; onEntered: card.z = 10; onExited: card.z = 0 }
                      Rectangle {
                        readonly property real cardX: content.x + activityBars.x + parent.x
                        visible: hover.containsMouse; z: 10; y: -height; width: Math.min(tip.implicitWidth + 8, Math.max(0, card.width)); height: Math.max(20, tip.implicitHeight + 4); color: root.cardColor; border.color: root.borderColor
                        x: Math.max(-cardX, Math.min(0, card.width - cardX - width))
                        Text {
                          id: tip; objectName: 'agents-activity-tooltip'; textFormat: Text.PlainText; anchors.centerIn: parent; width: Math.max(0, parent.width - 8); wrapMode: Text.Wrap; color: root.ink; font.pixelSize: 10
                          text: (modelData.date || '') + (card.gemini ? ': ' + Agents.geminiTokens({tokens:modelData.tokens}) :
                            card.hasFleet ? ' UTC: ' + Agents.units(modelData.tokens) + ' tokens' : ': ' + (modelData.count || 0))
                        }
                      }
                    }
                  }
                }
                Text {
                  objectName: 'agents-account-incomplete'; textFormat: Text.PlainText; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10; Layout.fillWidth: true; wrapMode: Text.Wrap
                  readonly property var hosts: root.accountActivity.scope.partialHosts || []
                  visible: !!(card.modelData.accountKeys && card.modelData.accountKeys.length) && !card.fleetAlias && root.accountActivity.scope.partial && hosts.length > 0
                  text: 'incomplete: ' + hosts.join(', ')
                }
                PageButton {
                  id: modelsHeader; objectName: 'agents-models-header'
                  readonly property bool tapTarget: true
                  readonly property var total: Agents.modelsTotal(card.models)
                  visible: card.models.length > 1; Layout.fillWidth: true; Layout.minimumWidth: 0
                  implicitHeight: root.compact ? 44 : contentItem.implicitHeight + 4
                  padding: 0; horizontalPadding: 0; leftInset: -4; rightInset: -4
                  Accessible.name: 'Models, ' + card.models.length + (card.modelsOpen ? ', expanded' : ', collapsed')
                  onClicked: root.saveArrangement(Arrange.setExpanded(root.arrangement, root.arrangeItems, card.ids[0], !card.modelsOpen))
                  background: Rectangle { color: 'transparent'; radius: 4; border.width: modelsHeader.visualFocus ? 1 : 0; border.color: root.accent }
                  contentItem: RowLayout {
                    spacing: 5
                    Text { objectName: 'agents-models-title'; textFormat: Text.PlainText; text: (card.modelsOpen ? '▾ ' : '▸ ') + 'Models · ' + card.models.length; color: root.ink; font.family: 'monospace'; font.pixelSize: 12; Layout.fillWidth: true; Layout.minimumWidth: 0; elide: Text.ElideRight }
                    Text { objectName: 'agents-models-total'; textFormat: Text.PlainText; visible: text !== ''; text: modelsHeader.total === null ? '' : Agents.units(modelsHeader.total) + ' tokens'; color: root.ink; font.family: 'monospace'; font.pixelSize: 12; font.bold: true }
                  }
                }
                Repeater {
                  objectName: 'agents-models-repeater'; model: card.models.length > 1 && !card.modelsOpen ? 0 : card.models.length
                  delegate: Text {
                    required property int index
                    readonly property var modelData: card.models[index] || ({name:''})
                    Layout.fillWidth: true
                    text: (modelData.name || '') + '  ' + (modelData.total !== undefined ? Agents.units(modelData.total) + ' total' : 'in ' + Agents.units(modelData.input) + ' · out ' + Agents.units(modelData.output) + ' · cache ' + Agents.units(modelData.cache))
                    textFormat: Text.PlainText; color: root.ink; font.family: 'monospace'; font.pixelSize: 10; wrapMode: Text.Wrap
                  }
                }
                Loader {
                  objectName: 'agents-jev-loader'
                  active: card.modelData.kind === 'jev'; visible: active; Layout.fillWidth: true
                  sourceComponent: ColumnLayout {
                    id: jevContent
                    spacing: 7
                    readonly property var snapshot: root.jevData || ({today:null, days:null, hosts:[], markers:[]})
                    readonly property var countedHosts: (snapshot.hosts || []).filter(function(host) {
                      return host.state !== 'absent'
                    })
                    Text {
                      objectName: 'agents-jev-today'; textFormat: Text.PlainText; Layout.fillWidth: true; wrapMode: Text.Wrap
                      text: !jevContent.snapshot.today ? 'Today  —' : 'Today  ' + Agents.units(jevContent.snapshot.today.decisions) + ' decisions · ' + Agents.units(jevContent.snapshot.today.provider_calls) + ' provider calls · ' + Agents.units(jevContent.snapshot.today.cached) + ' cached · ' + Agents.units(jevContent.snapshot.today.denied) + ' denied'
                      color: root.ink; font.family: 'monospace'; font.pixelSize: 11
                    }
                    Text {
                      objectName: 'agents-jev-label'; textFormat: Text.PlainText; Layout.fillWidth: true; wrapMode: Text.Wrap
                      text: 'DECISIONS · 7 DAYS (UTC) · ' + (jevContent.snapshot.scope || '0 OF 0 MACHINES')
                      color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10
                    }
                    Row {
                      Layout.fillWidth: true; Layout.preferredHeight: 25; spacing: 3
                      property real peak: Math.max(1, ...(jevContent.snapshot.days || []).map(function(day) { return Number(day.decisions) || 0 }))
                      Repeater {
                        objectName: 'agents-jev-bars'; model: (jevContent.snapshot.days || []).length
                        delegate: Item {
                          required property int index
                          readonly property var modelData: jevContent.snapshot.days[index] || ({date:'', decisions:0})
                          width: Math.max(1, (parent.width - 18) / 7); height: 25
                          Rectangle { objectName: 'agents-jev-bar'; anchors.bottom: parent.bottom; width: parent.width; height: Math.max(2, parent.height * (Number(modelData.decisions) || 0) / parent.parent.peak); color: root.accent; opacity: modelData.decisions ? 0.8 : 0.2; radius: 1 }
                          MouseArea { id: jevHover; anchors.fill: parent; hoverEnabled: true; acceptedButtons: Qt.NoButton; onEntered: card.z = 10; onExited: card.z = 0 }
                          Rectangle {
                            readonly property real cardX: {
                              // mapToItem does not track ancestor geometry. These reads update the clamp after layout changes.
                              var geometry = parent.x + parent.width + parent.parent.x + jevContent.x + jevContent.width + content.x + card.width
                              return parent.mapToItem(card, 0, 0).x
                            }
                            visible: jevHover.containsMouse; z: 10; y: -20; width: Math.min(jevTip.implicitWidth + 8, Math.max(0, card.width)); height: 20; x: Math.max(-cardX, Math.min(0, card.width - cardX - width)); color: root.cardColor; border.color: root.borderColor
                            Text { id: jevTip; objectName: 'agents-jev-tooltip'; textFormat: Text.PlainText; anchors.centerIn: parent; width: Math.max(0, parent.width - 8); elide: Text.ElideRight; text: (modelData.date || '') + ' UTC: ' + Agents.units(modelData.decisions) + ' decisions'; color: root.ink; font.pixelSize: 10 }
                          }
                        }
                      }
                    }
                    Repeater {
                      objectName: 'agents-jev-hosts'; model: jevContent.countedHosts
                      delegate: Text {
                        required property var modelData
                        objectName: 'agents-jev-host'; textFormat: Text.PlainText; Layout.fillWidth: true; wrapMode: Text.Wrap
                        text: modelData.name + '  ' + (modelData.state === 'ok' || modelData.state === 'partial' ? '' : 'last ' + (modelData.last_date || modelData.day_utc || '—') + ': ') + Jev.money(modelData.month_usd) + (modelData.cap == null ? ' · cap unknown' : ' of ' + Jev.money(modelData.cap) + (modelData.cap_source === 'default' ? ' (Jev default, unverified)' : '')) + (modelData.percent == null ? '' : ' · ' + Agents.percent(modelData.percent)) + ' · ' + (modelData.today_decisions == null ? '—' : String(modelData.today_decisions).replace(/\B(?=(\d{3})+(?!\d))/g, ',')) + (modelData.state === 'ok' ? ' today' : ' decisions · ' + (modelData.state === 'partial' ? modelData.state_word || 'partial' : modelData.state === 'old' ? 'earlier day' : modelData.state === 'unconfigured' ? 'setup' : modelData.state)) + (modelData.state === 'error' && modelData.error ? ' · ' + modelData.error : '')
                        color: modelData.state !== 'ok' && modelData.state !== 'partial' ? root.mutedInk : modelData.level === 'Critical' ? root.critical : modelData.level === 'Warning' ? root.warning : root.mutedInk; opacity: modelData.state === 'ok' || modelData.state === 'partial' ? 1 : 0.55; font.family: 'monospace'; font.pixelSize: 10
                      }
                    }
                    Text { objectName: 'agents-jev-incomplete'; textFormat: Text.PlainText; Layout.fillWidth: true; wrapMode: Text.Wrap; visible: (jevContent.snapshot.markers || []).length > 0; text: (jevContent.snapshot.markers || []).map(function(marker) { return (marker.name ? marker.name + ': ' : '') + marker.word }).join(' · '); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10 }
                  }
                }
              }
            }
            Rectangle {
              objectName: 'agents-reveal-border'
              anchors.fill: parent; radius: cardBody.radius; color: 'transparent'
              border.width: 2; border.color: root.critical
              opacity: root.revealOpacity
              visible: opacity > 0 && card.ids.indexOf(root.revealedId) >= 0
            }
          }
        }
        Card {
          id: valueCard; objectName: 'agents-value-card'
          x: 0; width: sections.width; height: valueContent.implicitHeight + 54
          cyberStyle: root.cyberStyle; accent: root.accent; title: 'VALUE AT API PRICES'; color: root.cardColor; borderColor: root.borderColor; labelColor: root.mutedInk
          ColumnLayout {
            id: valueContent; width: parent.width; spacing: 6
            RowLayout {
              Layout.fillWidth: true
              Repeater {
                objectName: 'agents-value-totals-repeater'; model: root.valueTotals.length
                delegate: ColumnLayout {
                  required property int index
                  readonly property var modelData: root.valueTotals[index] || ({label:'', value:0, atLeast:false, missing:''})
                  Layout.fillWidth: true; Layout.fillHeight: false; Layout.alignment: Qt.AlignTop
                  Text { textFormat: Text.PlainText; text: modelData.label; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10 }
                  Text { objectName: 'agents-value-total'; textFormat: Text.PlainText; Layout.fillWidth: true; Layout.minimumWidth: 0; wrapMode: Text.Wrap; text: (modelData.atLeast ? 'at least ' : '') + UsageValue.money(modelData.value) + (root.valueData.partial ? ' partial' : '') + (root.valueData.stale ? ' · includes stale data' : ''); color: root.ink; font.family: root.cyberStyle && root.cyberStyle.displayFont ? root.cyberStyle.fontFamily : 'monospace'; font.pixelSize: 16; font.bold: true }
                  Text { objectName: 'agents-value-missing'; textFormat: Text.PlainText; visible: text !== ''; Layout.fillWidth: true; Layout.minimumWidth: 0; Layout.preferredWidth: 0; wrapMode: Text.Wrap; text: modelData.missing; color: root.warning; font.family: 'monospace'; font.pixelSize: 10 }
                }
              }
            }
            Repeater {
              objectName: "agents-value-repeater"
              model: root.valueRows.length
              delegate: Text {
                required property int index
                readonly property var modelData: root.valueRows[index] || ({name:'', totals:{}})
                Layout.fillWidth: true; textFormat: Text.PlainText; color: root.ink; font.family: 'monospace'; font.pixelSize: 11; elide: Text.ElideRight
                text: (modelData.name || modelData.host || '') + '  ' + (modelData.status && modelData.status !== 'ready' && !modelData.note ? modelData.status : (modelData.note ? modelData.note + ' · ' : '') + UsageValue.money((modelData.totals || {}).today) + '  /  ' + UsageValue.money((modelData.totals || {}).seven) + '  /  ' + UsageValue.money((modelData.totals || {}).thirty))
              }
            }
            Text { textFormat: Text.PlainText; visible: root.valueData.excluded > 0; text: root.valueData.excluded + (root.valueData.excluded === 1 ? ' machine not included' : ' machines not included'); color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10 }
            Repeater { objectName: 'agents-unpriced-repeater'; model: (root.valueData.unpriced && root.valueData.unpriced.length) || 0; delegate: Text { required property int index; readonly property var modelData: (root.valueData.unpriced && root.valueData.unpriced[index]) || ""; textFormat: Text.PlainText; text: modelData + ' — no price · ' + Agents.units((root.valueData.unpricedTokens || {})[modelData]) + ' tokens'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10; Layout.fillWidth: true; elide: Text.ElideRight } }
            Text { textFormat: Text.PlainText; Layout.fillWidth: true; text: 'Estimate at public API list prices; subscription fees not included.'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10; wrapMode: Text.Wrap }
            Text { objectName: 'agents-value-at-least'; textFormat: Text.PlainText; Layout.fillWidth: true; visible: root.valueTotals.some(function(row) { return row.atLeast }); text: 'At least: long prompts and OpenAI cache writes cost more, and the token data does not show them.'; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10; wrapMode: Text.Wrap }
            Text { objectName: 'agents-real-spend'; textFormat: Text.PlainText; Layout.fillWidth: true; Layout.topMargin: 8; visible: text !== ''; text: root.realSpend.text; color: root.ink; font.family: 'monospace'; font.pixelSize: 11; wrapMode: Text.Wrap }
            Text { objectName: 'agents-real-spend-note'; textFormat: Text.PlainText; Layout.fillWidth: true; visible: root.realSpend.readAt !== null; text: visible ? 'Credits count from the start of each pool, read ' + Agents.readingAge(root.realSpend.readAt, root.geminiClock) + ' ago.' : ''; color: root.mutedInk; font.family: 'monospace'; font.pixelSize: 10; wrapMode: Text.Wrap }
          }
        }
        PageButton {
          id: hiddenLine; objectName: 'agents-hidden-line'
          visible: root.hiddenItems.length > 0
          ink: root.mutedInk; mutedInk: root.mutedInk; accent: root.accent; cardColor: 'transparent'; borderColor: 'transparent'
          y: valueCard.y + valueCard.height + 10; anchors.horizontalCenter: parent.horizontalCenter; height: 44; font.pixelSize: 11
          focusPolicy: Qt.TabFocus; text: root.hiddenItems.length + (root.hiddenItems.length === 1 ? ' card hidden' : ' cards hidden')
          Accessible.name: text + ', arrange cards'
          onClicked: root.arrangeRequested()
        }
      }
    }
  }
}
