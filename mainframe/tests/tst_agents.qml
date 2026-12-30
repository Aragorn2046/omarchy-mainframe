import QtQuick
import QtTest
import ".."
import "../lib/navigation.js" as Navigation
import "../lib/agents.js" as Agents
import "../lib/account_activity.js" as AccountActivity
import "../lib/live_agents.js" as LiveAgents
import "../lib/jev.js" as Jev
import "../lib/usage_value.js" as UsageValue

TestCase {
  id: testCase
  name: "Agents"
  width: 900; height: 700; visible: true; when: windowShown
  AgentsView {
    id: view
    anchors.fill: parent
    onSaveArrangement: function(saved) { arrangement = saved }
    ink: "white"; mutedInk: "gray"; accent: "blue"; warning: "yellow"; critical: "red"; cardColor: "black"; borderColor: "gray"; track: "gray"
  }
  function valueData(amount, hosts) {
    return {totals:{today:amount,seven:0,thirty:0}, providers:{claude:{today:amount,seven:0,thirty:0},codex:{today:0,seven:0,thirty:0}}, hosts:hosts, unpriced:[], unpricedTokens:{}, partial:false, excluded:0}
  }
  function init() {
    view.jevData = null
    view.apiCredits = []
    view.apiCreditAccounts = ({})
    view.fleetLiveAgents = {total:0, reporting:0, hostsTotal:0, hosts:[], accounts:[]}
    view.cyberStyle = null
    view.expandedHosts = ({})
    view.arrangement = ({})
    view.rows = []
    view.accountActivity = AccountActivity.build([], [], Date.now())
    view.valueData = valueData(0, [])
    testCase.width = 900
    testCase.height = 700
    view.visible = true
  }
  function cleanup() {
    view.geminiClock = Date.now()
    view.jevData = null
    view.apiCredits = []
    view.apiCreditAccounts = ({})
    view.fleetLiveAgents = {total:0, reporting:0, hostsTotal:0, hosts:[], accounts:[]}
    testCase.width = 900
    view.rows = []
    view.accountActivity = AccountActivity.build([], [], Date.now())
    view.valueData = valueData(0, [])
    view.cyberStyle = null
    view.flick.cancelFlick()
    view.flick.contentY = 0
  }
  function jevSample() {
    return {present:true, stale:false, age_s:120, month_usd:1.55, cap:2, capState:'ok', percent:77.5, level:'', reporting:2, scope:'ALL MACHINES', markers:[],
      today:{decisions:1234,provider_calls:5,cached:4,denied:1},
      days:[{date:'2026-11-25',decisions:0},{date:'2026-11-26',decisions:1},{date:'2026-11-27',decisions:2},
            {date:'2026-11-28',decisions:3},{date:'2026-11-29',decisions:4},{date:'2026-11-30',decisions:5},{date:'2026-12-01',decisions:10}],
      hosts:[{name:'Alpha',state:'ok',month_usd:0.62,cap:2,percent:31,level:'',today_decisions:1234,last_date:'2026-12-01'}, {name:'Beta',state:'ok',month_usd:0.93,cap:2,percent:46.5,level:'',today_decisions:0,last_date:'2026-12-01'}],
      incomplete:[], setup:[]}
  }
  function jevCard() {
    return agentCards().find(function(card) { return card.modelData.kind === 'jev' }) || null
  }
  function agentCards() {
    var cards = [], repeater = findChild(view, 'agents-cards-repeater')
    for (var i = 0; i < repeater.count; i++) cards.push(repeater.itemAt(i))
    return cards
  }
  function agentCard(name) {
    return agentCards().find(function(card) { return card.modelData.name === name })
  }
  function revealRows() {
    return Array.from({length:9}, function(_, i) {
      return {id:'plan-' + i, usageId:'plan-' + i, name:'Plan ' + i, provider:'claude',
        limits:[{label:'Weekly', percent:100}], foldedIds:i === 8 ? ['folded-report'] : []}
    })
  }
  function fullyVisible(card) {
    return card.y >= view.flick.contentY - 0.01 && card.y + card.height <= view.flick.contentY + view.flick.height + 0.01
  }
  function test_reveal_offscreen_and_after_columns_change() {
    testCase.width = 360
    testCase.height = 295
    view.rows = revealRows()
    tryVerify(function() { return view.checkLayout() === 0 && agentCards().length === 9 })
    var card = agentCard('Plan 8')
    var border = findChild(card, 'agents-reveal-border')
    var snapshot = JSON.stringify(view.arrangement)
    verify(!fullyVisible(card))
    verify(view.hasCard('folded-report'))
    verify(view.reveal('folded-report'))
    tryVerify(function() { return fullyVisible(card) && border.visible })
    compare(border.border.color, view.critical)
    compare(border.opacity, 1)
    verify(!findChild(agentCard('Plan 0'), 'agents-reveal-border').visible)
    var previousTop = card.y
    testCase.width = 867
    tryVerify(function() { return card.y < previousTop && view.checkLayout() === 0 && fullyVisible(card) })
    compare(JSON.stringify(view.arrangement), snapshot)
  }
  function test_reveal_visible_and_unknown() {
    view.rows = revealRows()
    tryVerify(function() { return view.checkLayout() === 0 && agentCards().length === 9 })
    var card = agentCard('Plan 4')
    verify(fullyVisible(card))
    view.flick.contentY = 0
    verify(view.reveal(card.ids[0]))
    var border = findChild(card, 'agents-reveal-border')
    tryCompare(border, 'opacity', 1)
    compare(view.flick.contentY, 0)
    verify(!view.hasCard('unknown'))
    verify(!view.reveal('unknown'))
    compare(border.opacity, 1)
    compare(view.flick.contentY, 0)
    wait(3000)
    compare(border.opacity, 1)
    tryCompare(border, 'visible', false, 2000)
  }
  function test_reveal_just_shown_and_taller_than_the_view() {
    view.visible = false
    var rows = revealRows()
    rows[8].limits = Array.from({length:16}, function(_, i) { return {label:'Limit ' + i, percent:100} })
    view.rows = rows
    testCase.width = 412
    testCase.height = 295
    view.visible = true
    verify(view.reveal('folded-report'))
    var card = agentCard('Plan 8')
    tryVerify(function() { return card.height > view.flick.height && card.y - view.flick.contentY === 8 })
    verify(findChild(card, 'agents-reveal-border').visible)
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_api_credits_attach_once_and_wrap_with_provider_fallback() {
    var now = Date.now(), oldReading = new Date(now - 90000000).toISOString()
    var expiry = new Date(now + 3 * 86400000).toISOString().slice(0, 10)
    testCase.width = 220
    view.rows = [
      {id:'acct-a', usageId:'acct-a', name:'Alpha', provider:'claude', limits:[{label:'Weekly', percent:35}],
       paidAllowance:{text:'Paid allowance', fraction:null, critical:false, muted:false, reset:''}},
      {name:'Beta', provider:'anthropic', limits:[]}
    ]
    view.apiCreditAccounts = {'claude-1':'acct-a', 'claude-2':'acct-a'}
    view.apiCredits = [
      {pool:'openai-1', status:'sign_in_needed'},
      {pool:'claude-1', status:'ok', reading:{remaining_cents:5101, total_cents:9200, expires_at:expiry, observed_at:oldReading}},
      {pool:'claude-2', status:'unavailable'}
    ]
    tryVerify(function() { return view.checkLayout() === 0 && agentCards().length === 3 })
    var alpha = agentCard('Alpha'), beta = agentCard('Beta'), fallback = agentCard('API credits')
    var credits = findChild(alpha, 'agents-api-credits-repeater')
    compare(credits.count, 2)
    compare(findChild(beta, 'agents-api-credits-repeater').count, 0)
    verify(findChild(alpha, 'agents-paid-allowance').visible)
    verify(findChild(alpha, 'agents-limit-title').visible)
    var warning = credits.itemAt(0)
    compare(warning.color, view.warning)
    compare(warning.textFormat, Text.PlainText)
    verify(warning.text.indexOf('expires soon ' + expiry + ' · old, read ' + oldReading.slice(0, 10)) > 0)
    tryVerify(function() { return warning.lineCount > 1 })
    compare(credits.itemAt(1).text, 'API 2 · unavailable')
    compare(findChild(fallback, 'agents-api-credits-repeater').itemAt(0).text, 'API · sign-in needed')
    compare(findChild(fallback, 'agents-api-credit').color, view.mutedInk)

    view.geminiClock = Date.parse(expiry + 'T00:00:00Z') + 86400000
    compare(warning.color, view.mutedInk)
    verify(warning.text.indexOf('expired ' + expiry + ' · old, read ' + oldReading.slice(0, 10)) > 0)
    view.rows = []
    tryVerify(function() { return agentCards().length === 2 && view.checkLayout() === 0 })
    compare(agentCards().map(function(card) { return card.entry.subtitle }).join(', '), 'Anthropic, OpenAI')
    verify(!findChild(view, 'agents-empty').visible)
  }
  function creditTexts(name) {
    var card = agentCard(name), texts = []
    if (!card) return 'no card'
    var credits = findChild(card, 'agents-api-credits-repeater')
    for (var i = 0; i < credits.count; i++) texts.push(credits.itemAt(i).text)
    return texts.join(', ')
  }
  function test_api_credits_follow_their_account_data() {
    var one = 'API 1 · unavailable', two = 'API 2 · unavailable', both = one + ', ' + two
    var mapped = {'claude-1':'acct-b', 'claude-2':'acct-a'}
    return [
      {tag:'both mapped', ids:['acct-a', 'acct-b'], mapping:mapped, a:two, b:one, separate:'no card'},
      {tag:'one mapped card hidden', ids:['acct-a'], mapping:mapped, a:two, b:'no card', separate:one},
      {tag:'two accounts without mapping', ids:['acct-a', 'acct-b'], mapping:{}, a:'', b:'', separate:both},
      {tag:'one account without mapping', ids:['acct-a'], mapping:{}, a:'', b:'no card', separate:both},
      {tag:'bad mapping values', ids:['acct-a', 'acct-b'], mapping:{'claude-1':5, 'claude-2':null}, a:'', b:'', separate:both}
    ]
  }
  function test_api_credits_follow_their_account(data) {
    view.rows = data.ids.map(function(id) { return {id:id, usageId:id, name:id, provider:'claude', limits:[]} })
    view.apiCredits = [{pool:'claude-1', status:'unavailable'}, {pool:'claude-2', status:'unavailable'}]
    view.apiCreditAccounts = data.mapping
    tryVerify(function() { return view.checkLayout() === 0 })
    compare(creditTexts('acct-a'), data.a)
    compare(creditTexts('acct-b'), data.b)
    compare(creditTexts('API credits'), data.separate)
  }
  function test_api_credits_refresh_clock_while_timer_is_running() {
    var now = Date.now()
    var row = {pool:'claude-1', status:'ok', reading:{
      remaining_cents:1000, total_cents:2000, expires_at:'2099-12-31',
      observed_at:new Date(now - 60000).toISOString()
    }}
    view.apiCredits = [row]
    verify(findChild(agentCard('API credits'), 'agents-api-credit').text.includes('$10.00'))

    view.geminiClock = now - 40000
    view.apiCredits = [{pool:row.pool, status:'ok', reading:Object.assign({}, row.reading, {
      remaining_cents:1500, observed_at:new Date(now).toISOString()
    })}]
    verify(view.geminiClock >= now)
    verify(findChild(agentCard('API credits'), 'agents-api-credit').text.includes('$15.00'))

    view.apiCredits = [{pool:row.pool, status:'ok', reading:Object.assign({}, row.reading, {
      observed_at:new Date(now + 60000).toISOString()
    })}]
    compare(findChild(agentCard('API credits'), 'agents-api-credit').text, 'API 1 · unavailable')
  }
  function test_gemini_team_premium_shows_help_without_meters() {
    var now = Date.now()
    var record = {id:'gemini-team-premium', name:'Gemini Team Premium', provider:'command',
                  collectorProvider:'gemini', billing:'subscription', ready:true, hasLocalStats:false,
                  updatedAt:new Date(now).toISOString(), limits:[],
                  authHelpText:"No fresh quota readings are available. " +
                               "Google's Antigravity CLI currently omits per-user quota values and reset dates for Team Premium."}
    view.rows = Agents.visible([Agents.parse(JSON.stringify(record), 'gemini-team-premium.json', now)], false)
    var card = agentCard('Gemini')
    verify(!!card)
    var help = findChild(card, 'agents-card-help')
    verify(help.visible)
    compare(help.text, record.authHelpText)
    compare(findChild(card, 'agents-limits-repeater').count, 0)
  }
  function test_gemini_used_meter_data() {
    return [
      {tag:'six percent used', used:6, text:'6%', fraction:0.06, tone:'accent'},
      {tag:'fractional reading', used:4.34, text:'4%', fraction:0.0434, tone:'accent'},
      {tag:'small reading', used:0.75, text:'0.8%', fraction:0.0075, tone:'accent'},
      {tag:'empty bar', used:0, text:'0%', fraction:0, tone:'accent'},
      {tag:'full bar', used:100, text:'Critical · 100%', fraction:1, tone:'critical'},
      {tag:'warning', used:85, text:'Warning · 85%', fraction:0.85, tone:'warning'},
      {tag:'260-pixel card', used:99.6, text:'Critical · 100%', fraction:0.996, tone:'critical', width:260, label:'Weekly (7-day)'},
      {tag:'350-pixel card', used:99.6, text:'Critical · 100%', fraction:0.996, tone:'critical', width:350},
      {tag:'old reading', used:4.34, text:'≈4% · old', fraction:0.0434, tone:'mutedInk', legacy:true},
      {tag:'unknown reading', used:null, text:'—', fraction:0, tone:'mutedInk', legacy:true}
    ]
  }
  function test_gemini_used_meter(data) {
    var now = Date.now()
    var label = data.label || 'Session (5-hour)'
    var record = {id:data.legacy ? 'agy' : 'gemini-team-premium', tierLabel:'Team Premium',
      limitsFetchedAt:data.legacy ? now - 7200001 : now, limits:[{label:label, percent:data.used}]}
    if (data.width) testCase.width = data.width
    view.geminiClock = now
    view.rows = [Agents.parse(JSON.stringify(record), record.id + '.json', now)]
    var card = agentCard('Gemini')
    var title = findChild(card, 'agents-limit-title')
    var percent = findChild(card, 'agents-limit-percent')
    var meter = findChild(card, 'agents-limit-meter')
    compare(title.text, label)
    compare(percent.text, data.text)
    compare(percent.Accessible.name, percent.text)
    verify(Math.abs(meter.fraction - data.fraction) < 1e-12)
    compare(meter.fill, view[data.tone])
    compare(meter.critical, data.tone === 'critical')
    if (data.fraction === 0 || data.fraction === 1) compare(meter.shown, data.fraction)
    if (data.width) {
      tryCompare(card, 'width', testCase.width)
      tryVerify(function() {
        return !title.truncated && title.contentWidth <= title.width + 0.01 &&
          percent.contentWidth <= percent.width + 0.01 && title.x + title.width <= percent.x &&
          percent.mapToItem(card, percent.width, 0).x <= card.width
      }, 1000, 'Title ' + title.contentWidth + '/' + title.width + ', percentage ' + percent.contentWidth + '/' + percent.width +
        ', percentage right edge ' + percent.mapToItem(card, percent.width, 0).x + ', card width ' + card.width)
    }
  }
  function test_provider_limit_meters_share_text_fill_and_tone() {
    var now = Date.now()
    view.jevData = Object.assign(jevSample(), {percent:85, level:'Warning'})
    var labels = ['Session (5-hour)', 'Weekly (7-day)']
    var reports = ['claude', 'codex', 'grok', 'cursor', 'agy', 'gemini', 'gemini-shelby', 'gemini-google', 'custom']
      .map(function(id) { return {id:id, provider:id} })
    reports.push({id:'gemini-team-premium', provider:'command', collectorProvider:'gemini', billing:'subscription'},
                 {id:'gemini-api-plan', provider:'gemini', billing:'api'})
    reports.forEach(function(record) {
      record.tierLabel = 'Team Premium'
      record.limitsFetchedAt = now
      record.limits = labels.map(function(label) { return {label:label, percent:85} })
      view.rows = [Agents.parse(JSON.stringify(record), record.id + '.json', now)]
      var cards = agentCards()
      compare(cards.length, 2, record.id)
      cards.forEach(function(card) {
        var limits = findChild(card, 'agents-limits-repeater')
        compare(limits.count, card.modelData.kind === 'jev' ? 1 : labels.length, record.id)
        for (var i = 0; i < limits.count; i++) {
          var row = limits.itemAt(i)
          var meter = findChild(row, 'agents-limit-meter')
          compare(findChild(row, 'agents-limit-percent').text, 'Warning · 85%', record.id)
          compare(meter.fraction, 0.85, record.id)
          compare(meter.shown, 0.85, record.id)
          compare(meter.fill, view.warning, record.id)
        }
      })
    })
  }
  function test_gemini_fleet_tokens_and_missing_day_use_one_card() {
    var now = Date.parse('2099-07-14T22:15:00Z')
    var canonical = {id:'gemini-team-premium', provider:'google', geminiUsage:{
      schema:1, generated_at:'2099-07-14T22:10:00Z', timezone:'Europe/Amsterdam',
      days:[{date:'2099-07-14', tokens:50}, {date:'2099-07-15', tokens:123, input:100, output:23}],
      partial:true, missing:['cli'], cost_usd:0.12
    }}
    var quota = {id:'gemini-team-premium', provider:'command', collectorProvider:'gemini',
      billing:'subscription', ready:true, limitsFetchedAt:now, limits:[{label:'Weekly (7-day)', percent:37}]}
    view.rows = [canonical, quota, {id:'agy', todayTotalTokens:999}, {id:'gemini-google'}, {id:'claude', provider:'claude', name:'Claude'}]
      .map(function(record) { return Agents.parse(JSON.stringify(record), record.id + '.json', now) })
    view.geminiClock = now
    compare(agentCards().length, 2)
    var card = agentCard('Gemini')
    verify(!!card)
    compare(findChild(card, 'agents-gemini-today').text, 'Today  123 tokens · 100 in · 23 out')
    compare(findChild(card, 'agents-gemini-seven').text, 'Last 7 days  173 tokens')
    compare(findChild(card, 'agents-activity-label').text, 'TOKENS · 7 DAYS · AMSTERDAM')
    var bars = findChild(card, 'agents-activity-repeater')
    compare(bars.count, 7)
    verify(!findChild(bars.itemAt(0), 'agents-activity-bar').visible)
    verify(findChild(bars.itemAt(6), 'agents-activity-bar').visible)
    compare(findChild(bars.itemAt(6), 'agents-activity-tooltip').text, '2099-07-15: 123 tokens')
    compare(findChild(card, 'agents-report-age').text.indexOf('partial') >= 0, true)
    compare(findChild(card, 'agents-gemini-cost').text, '7-day USD estimate  $0.12 · partial')
    compare(findChild(card, 'agents-limits-repeater').count, 1)
    compare(findChild(card, 'agents-limit-percent').text, '37%')
    view.geminiClock = Date.parse('2099-07-15T22:00:00Z')
    compare(findChild(card, 'agents-gemini-today').text, 'Today  —')
    compare(findChild(card, 'agents-report-age').text.indexOf('stale') >= 0, true)
    verify(!findChild(card, 'agents-gemini-cost').visible)
    compare(findChild(card, 'agents-limits-repeater').count, 0)
  }
  function test_gemini_reopen_refreshes_today_immediately() {
    var previousDay = Agents.amsterdamDay(Date.now()) - 86400000
    var yesterday = previousDay + 12 * 3600000
    var record = {id:'gemini-team-premium', provider:'google', geminiUsage:{
      schema:1, generated_at:new Date(yesterday).toISOString(), timezone:'Europe/Amsterdam',
      days:[{date:new Date(previousDay).toISOString().slice(0, 10), tokens:123}], partial:true, missing:[]
    }}
    view.rows = [Agents.parse(JSON.stringify(record), 'gemini-team-premium.json', Date.now())]
    view.geminiClock = yesterday
    compare(findChild(agentCard('Gemini'), 'agents-gemini-today').text, 'Today  123 tokens')
    view.visible = false
    view.visible = true
    compare(findChild(agentCard('Gemini'), 'agents-gemini-today').text, 'Today  —')
  }
  function test_legacy_gemini_displays_reported_requests_only_as_requests() {
    var now = Date.now()
    var record = {id:'agy', provider:'agy', updatedAt:new Date(now).toISOString(), limitsFetchedAt:now,
      limits:[{label:'Provider quota', percent:37}], todayRequests:4,
      recentDays:[{date:new Date(now).toISOString().slice(0, 10), messageCount:4}]}
    view.rows = [record, {id:'gemini-google'}].map(function(row) {
      return Agents.parse(JSON.stringify(row), row.id + '.json', now)
    })
    compare(agentCards().length, 1)
    var card = agentCard('Gemini')
    verify(!!card)
    compare(findChild(card, 'agents-limit-percent').text, '37%')
    compare(findChild(card, 'agents-local-stats').text, 'Reported  4 requests')
    compare(findChild(card, 'agents-activity-label').text, 'MESSAGES · 1 DAYS · THIS MACHINE')
    verify(!findChild(card, 'agents-gemini-today').visible)
  }
  function test_jev_absent_and_account_cards_unchanged() {
    view.rows = [{name:'Alpha account',category:'llm',provider:'claude'}, {name:'Beta account',category:'llm',provider:'codex'}]
    var cards = findChild(view, 'agents-cards-repeater')
    compare(cards.count, 2)
    compare(jevCard(), null)
    view.jevData = {present:false}
    compare(cards.count, 2)
    compare(jevCard(), null)
    compare(cards.itemAt(0).rowIndex, 0)
    compare(cards.itemAt(1).rowIndex, 1)
    view.jevData = jevSample()
    compare(cards.count, 3)
    verify(jevCard() !== null)
    compare(cards.itemAt(0).rowIndex, 0)
    compare(cards.itemAt(1).rowIndex, 1)
    compare(jevCard().rowIndex, -1)
    view.jevData = null
    compare(cards.count, 2)
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_paid_allowance_uses_existing_cards_and_only_capped_bars() {
    var now = Date.now()
    function row(name, provider, allowance) {
      allowance.fetched_at = now
      return Agents.parse(JSON.stringify({name:name, provider:provider, ready:false, updatedAt:new Date(now).toISOString(), paidAllowance:allowance}), name, now)
    }
    var balance = {remaining:1234.5, currency:'credits'}
    var service = {name:'Service', provider:'other', ready:true, limits:[], balance:balance}
    var fresh = Agents.parse(JSON.stringify(Object.assign({}, service, {updatedAt:new Date(now).toISOString()})), 'service', now)
    var old = Agents.parse(JSON.stringify(Object.assign({}, service, {name:'Other service'})), 'other-service', now)
    view.rows = [row('Account A', 'claude', {state:'cap_reached',spent_minor:1125,cap_minor:1000,exponent:2,currency:'USD'}),
                 row('Account B', 'claude', {state:'off'}), row('Account C', 'codex', {state:'active',balance:'630.03125',stale:true}), fresh, old]
    var cards = agentCards()
    compare(cards.length, 5)
    compare(view.arranged.upperCount, 3)
    compare(cards.slice(0, 3).map(function(card) { return card.modelData.name }), ['Account A', 'Account B', 'Account C'])
    var capped = cards.find(function(card) { return card.modelData.name === 'Account A' })
    var off = cards.find(function(card) { return card.modelData.name === 'Account B' })
    var credits = cards.find(function(card) { return card.modelData.name === 'Account C' })
    compare(findChild(capped, 'agents-paid-allowance').text, 'Extra usage · $11.25 / $10.00 · Cap reached')
    verify(findChild(capped, 'agents-paid-meter').visible)
    compare(findChild(capped, 'agents-paid-meter').fraction, 1)
    compare(findChild(off, 'agents-paid-allowance').text, 'Extra usage · Off')
    verify(!findChild(off, 'agents-paid-meter').visible)
    compare(findChild(credits, 'agents-paid-allowance').text, 'Credits · 630.03 · Last known')
    verify(!findChild(credits, 'agents-paid-meter').visible)
    var serviceLine = findChild(agentCard('Service'), 'agents-paid-allowance')
    compare(serviceLine.text, 'Credits · 1234.50')
    compare(serviceLine.color, view.ink)
    var oldLine = findChild(agentCard('Other service'), 'agents-paid-allowance')
    compare(oldLine.text, 'Credits · 1234.50 · Last known')
    compare(oldLine.color, view.mutedInk)
  }
  function test_jev_card_content_and_layout() {
    view.rows = []
    verify(findChild(view, 'agents-empty').visible)
    view.jevData = jevSample()
    var card = jevCard()
    verify(card !== null)
    compare(card.headingItem.text, 'Other')
    compare(agentCards().length, 1)
    compare(card.modelData.name, 'Jev')
    compare(card.modelData.tier, 'decisions')
    compare(card.modelData.age, 'Updated 2 min ago')
    verify(!findChild(view, 'agents-empty').visible)
    compare(findChild(card, 'agents-limit-title').text, 'Month to date · ALL MACHINES')
    compare(findChild(card, 'agents-limit-percent').text, '78%')
    compare(findChild(card, 'agents-limit-reset').text, '$1.55 of $2.00 cap')
    verify(findChild(card, 'agents-limit-meter').visible)
    compare(findChild(card, 'agents-jev-today').text, 'Today  1.2K decisions · 5 provider calls · 4 cached · 1 denied')
    compare(findChild(card, 'agents-jev-label').text, 'DECISIONS · 7 DAYS (UTC) · ALL MACHINES')
    var bars = findChild(card, 'agents-jev-bars')
    compare(bars.count, 7)
    compare(findChild(bars.itemAt(0), 'agents-jev-bar').height, 2)
    compare(findChild(bars.itemAt(0), 'agents-jev-bar').opacity, 0.2)
    compare(findChild(bars.itemAt(6), 'agents-jev-bar').height, 25)
    compare(findChild(bars.itemAt(6), 'agents-jev-tooltip').text, '2026-12-01 UTC: 10 decisions')
    var hosts = findChild(card, 'agents-jev-hosts')
    compare(hosts.count, 2)
    compare(hosts.itemAt(0).objectName, 'agents-jev-host')
    compare(hosts.itemAt(0).text, 'Alpha  $0.62 of $2.00 · 31% · 1,234 today')
    verify(!findChild(card, 'agents-jev-incomplete').visible)
    testCase.width = 412
    tryVerify(function() { return card.height === card.contentHeight && view.checkLayout() === 0 })
    testCase.width = 1600
    tryVerify(function() { return card.height === card.contentHeight && view.checkLayout() === 0 })
  }
  function test_jev_partial_marks_and_null_meter() {
    var data = jevSample()
    data.capState = 'unknown'; data.cap = null; data.percent = null
    data.stale = true; data.scope = '1 OF 3 MACHINES'
    data.markers = [{name:'Beta',word:'stale'}, {name:'Gamma',word:'setup'}]
    data.hosts[1].state = 'stale'
    data.hosts[1].percent = 95; data.hosts[1].level = 'Critical'
    data.hosts.push({name:'Gamma',state:'unconfigured',month_usd:null,cap:null,percent:null,level:'',today_decisions:null})
    view.jevData = data
    var card = jevCard()
    compare(findChild(card, 'agents-limit-percent').text, '—')
    compare(findChild(card, 'agents-limit-meter').fraction, 0)
    verify(!findChild(card, 'agents-limit-meter').visible)
    compare(findChild(card, 'agents-limit-reset').text, '$1.55 · cap unknown')
    compare(findChild(card, 'agents-limit-title').text, 'Month to date · 1 OF 3 MACHINES')
    compare(findChild(card, 'agents-jev-label').text, 'DECISIONS · 7 DAYS (UTC) · 1 OF 3 MACHINES')
    compare(findChild(card, 'agents-jev-hosts').itemAt(1).text, 'Beta  last 2026-12-01: $0.93 of $2.00 · 95% · 0 decisions · stale')
    compare(findChild(card, 'agents-jev-hosts').itemAt(1).opacity, 0.55)
    compare(findChild(card, 'agents-jev-hosts').itemAt(1).color, view.mutedInk)
    compare(findChild(card, 'agents-jev-incomplete').text, 'Beta: stale · Gamma: setup')
    verify(findChild(card, 'agents-jev-incomplete').visible)
    var one = jevSample()
    one.hosts = [one.hosts[0]]; one.reporting = 1; one.capState = 'unknown'; one.percent = null
    view.jevData = one
    card = jevCard()
    compare(findChild(card, 'agents-jev-hosts').count, 1)
    compare(findChild(card, 'agents-limit-reset').text, '$1.55 · cap unknown')
    tryVerify(function() { return card.height === card.contentHeight && view.checkLayout() === 0 })
  }
  function test_jev_qml_aggregation() {
    var now = Date.parse('2026-12-01T12:00:00Z')
    var start = Date.parse('2026-12-01T00:00:00Z'), days = []
    for (var i = 6; i >= 0; i--) days.push({date:new Date(start - i * 86400000).toISOString().slice(0, 10), decisions:6-i})
    var sample = {v:1,present:true,status:'ok',scanned_at:now/1000,day_utc:'2026-12-01',month_utc:'2026-12',complete:true,
      monthly_cap_usd:5,cap_source:'config',month_to_date_usd:0.76,today:{decisions:6,provider_calls:4,cached:2,denied:0,cost_usd:0.76},days:days,error:null}
    verify(Jev.validRecord(sample))
    view.jevData = Jev.build(Jev.entriesFor('Alpha',sample,[],{}),now)
    compare(view.jevData.today.decisions,6)
    compare(findChild(jevCard(),'agents-limit-reset').text,'$0.76 of $5.00 cap')
    compare(findChild(jevCard(),'agents-jev-bars').count,7)
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_jev_partial_error_and_clock_ahead_rows() {
    var now = Date.parse('2026-12-01T12:00:00Z')
    var start = Date.parse('2026-12-01T00:00:00Z'), days = []
    for (var i = 6; i >= 0; i--) days.push({date:new Date(start - i * 86400000).toISOString().slice(0, 10),decisions:1})
    var sample = {v:1,present:true,status:'ok',scanned_at:now/1000,day_utc:'2026-12-01',month_utc:'2026-12',complete:true,
      monthly_cap_usd:10,cap_source:'config',month_to_date_usd:1,today:{decisions:2,provider_calls:1,cached:0,denied:0,cost_usd:1},days:days,error:null,skipped_lines:0}
    var partial = Object.assign({},sample,{complete:false,skipped_lines:2,incomplete_reason:'unreadable_lines',month_to_date_usd:2})
    var error = Object.assign({},sample,{status:'error',complete:false,error:'manifest_invalid',today:null,days:null,month_to_date_usd:null})
    var ahead = Object.assign({},sample,{scanned_at:now/1000+301})
    view.jevData = Jev.build([{name:'Local',jev:sample},{name:'Day',jev:partial}],now)
    var card = jevCard(), hosts = findChild(card,'agents-jev-hosts')
    compare(findChild(card,'agents-limit-reset').text,'$3.00 of $20.00 cap')
    compare(findChild(card,'agents-jev-label').text,'DECISIONS · 7 DAYS (UTC) · ALL MACHINES · PARTIAL')
    compare(hosts.itemAt(1).text,'Day  $2.00 of $10.00 · 20% · 2 decisions · partial (2 unreadable lines)')
    compare(hosts.itemAt(1).opacity,1)
    compare(findChild(card,'agents-jev-incomplete').text,'Day: partial (2 unreadable lines)')
    var reasons = [['truncated','partial (truncated)'], ['group_limit','partial (too many decisions)'], ['overflow','partial (overflow)']]
    for (var r = 0; r < reasons.length; r++) {
      partial = Object.assign({},partial,{incomplete_reason:reasons[r][0]})
      view.jevData = Jev.build([{name:'Local',jev:sample},{name:'Day',jev:partial}],now)
      card = jevCard(); hosts = findChild(card,'agents-jev-hosts')
      verify(hosts.itemAt(1).text.indexOf(reasons[r][1]) >= 0)
      compare(findChild(card,'agents-jev-incomplete').text,'Day: ' + reasons[r][1])
    }
    view.jevData = Jev.build([{name:'Local',jev:sample},{name:'Day',jev:error},{name:'Future',jev:ahead}],now)
    card = jevCard(); hosts = findChild(card,'agents-jev-hosts')
    verify(hosts.itemAt(1).text.indexOf('error · manifest_invalid') >= 0)
    compare(hosts.itemAt(2).opacity,0.55)
    verify(hosts.itemAt(2).text.indexOf('clock ahead') >= 0)
    compare(findChild(card,'agents-jev-incomplete').text,'Day: error · manifest_invalid · Future: clock ahead')
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_jev_offline_rows_and_own_warning_level() {
    var data = jevSample()
    data.scope = '1 OF 2 MACHINES'
    data.hosts[0].month_usd = 1.6; data.hosts[0].percent = 80; data.hosts[0].level = 'Warning'
    data.hosts[1].state = 'offline'
    data.markers = [{name:'Beta',word:'offline'}]
    view.jevData = data
    var card = jevCard(), hosts = findChild(card,'agents-jev-hosts')
    compare(hosts.itemAt(0).color, view.warning)
    compare(hosts.itemAt(0).text, 'Alpha  $1.60 of $2.00 · 80% · 1,234 today')
    compare(hosts.itemAt(1).opacity, 0.55)
    compare(hosts.itemAt(1).text, 'Beta  last 2026-12-01: $0.93 of $2.00 · 47% · 0 decisions · offline')
    compare(hosts.itemAt(1).color, view.mutedInk)
    compare(findChild(card,'agents-jev-incomplete').text, 'Beta: offline')
  }
  function test_jev_empty_headlines_and_waiting_scope() {
    var now = Date.parse('2026-12-01T12:00:00Z')
    var start = Date.parse('2026-12-01T00:00:00Z'), days = []
    for (var i = 6; i >= 0; i--) days.push({date:new Date(start - i * 86400000).toISOString().slice(0, 10), decisions:1})
    var sample = {v:1,present:true,status:'ok',scanned_at:now/1000,day_utc:'2026-12-01',month_utc:'2026-12',complete:true,
      monthly_cap_usd:10,cap_source:'config',month_to_date_usd:5,today:{decisions:1,provider_calls:1,cached:0,denied:0,cost_usd:5},days:days,error:null,skipped_lines:0}
    var cases = [Object.assign({},sample,{status:'error',complete:false}), Object.assign({},sample,{status:'unconfigured',complete:false}),
      Object.assign({},sample,{day_utc:'2026-11-30',month_utc:'2026-11',days:days.map(function(day) { return {date:new Date(Date.parse(day.date + 'T00:00:00Z')-86400000).toISOString().slice(0,10),decisions:1} })})]
    for (var j = 0; j < cases.length; j++) {
      view.jevData = Jev.build([{name:'Alpha',jev:cases[j]}],now)
      var card = jevCard()
      compare(card.modelData.age,'Updated —')
      compare(findChild(card,'agents-limit-reset').text,'— · cap unknown')
      compare(findChild(card,'agents-limit-percent').text,'—')
      compare(findChild(card,'agents-jev-today').text,'Today  —')
      compare(findChild(card,'agents-jev-bars').count,0)
    }
    view.jevData = Jev.build([{name:'Alpha',jev:sample},{name:'Beta',jev:null}],now)
    compare(findChild(jevCard(),'agents-jev-label').text,'DECISIONS · 7 DAYS (UTC) · 1 OF 2 MACHINES')
    compare(findChild(jevCard(),'agents-jev-incomplete').text,'Beta: waiting')
  }
  function test_jev_default_caps_and_non_ok_dates() {
    var now = Date.parse('2026-12-01T12:00:00Z')
    var start = Date.parse('2026-12-01T00:00:00Z'), days = []
    for (var i = 6; i >= 0; i--) days.push({date:new Date(start - i * 86400000).toISOString().slice(0, 10),decisions:1})
    var sample = {v:1,present:true,status:'ok',scanned_at:now/1000,day_utc:'2026-12-01',month_utc:'2026-12',complete:true,
      monthly_cap_usd:10,cap_source:'default',month_to_date_usd:9.5,today:{decisions:1,provider_calls:1,cached:0,denied:0,cost_usd:9.5},days:days,error:null,skipped_lines:0}
    var priorDays = days.map(function(day) { return {date:new Date(Date.parse(day.date + 'T00:00:00Z')-86400000).toISOString().slice(0,10),decisions:1} })
    var old = Object.assign({},sample,{day_utc:'2026-11-30',month_utc:'2026-11',days:priorDays})
    var stale = Object.assign({},sample,{scanned_at:now/1000-901})
    var normal = Object.assign({},sample,{cap_source:'config',monthly_cap_usd:20,month_to_date_usd:1})
    view.jevData = Jev.build([{name:'Default',jev:sample},{name:'Normal',jev:normal},{name:'Old',jev:old},
      {name:'Stale',jev:stale},{name:'Offline',connected:false,last:old}],now)
    var card = jevCard(), hosts = findChild(card,'agents-jev-hosts')
    compare(findChild(card,'agents-limit-reset').text,'$10.50 · cap unknown')
    verify(!findChild(card,'agents-limit-meter').visible)
    verify(findChild(card,'agents-jev-incomplete').text.indexOf('cap unverified on Default') >= 0)
    compare(hosts.itemAt(0).text,'Default  $9.50 of $10.00 (Jev default, unverified) · 95% · 1 today')
    compare(hosts.itemAt(0).color,view.critical)
    var dates = ['2026-11','2026-12-01','2026-11']
    for (var j = 2; j < 5; j++) {
      var row = hosts.itemAt(j)
      verify(row.text.indexOf('last ' + dates[j-2] + ':') >= 0, row.text)
      verify(row.text.indexOf('today') < 0, row.text)
      compare(row.color,view.mutedInk); compare(row.opacity,0.55)
    }
    tryVerify(function() { return view.checkLayout() === 0 })
    var nextDay = now + 86400000
    var yesterday = Object.assign({},sample,{scanned_at:nextDay/1000})
    view.jevData = Jev.build([{name:'Earlier',jev:yesterday}],nextDay)
    var earlier = findChild(jevCard(),'agents-jev-hosts').itemAt(0)
    verify(earlier.text.indexOf('last 2026-12-01:') >= 0, earlier.text)
    verify(earlier.text.indexOf('today') < 0, earlier.text)
    compare(earlier.color,view.mutedInk); compare(earlier.opacity,0.55)
    var confirmed = Object.assign({},sample,{cap_source:'manifest'})
    view.jevData = Jev.build([{name:'Confirmed',jev:confirmed},{name:'Normal',jev:normal}],now)
    card = jevCard()
    compare(findChild(card,'agents-limit-reset').text,'$10.50 of $30.00 cap')
    verify(findChild(card,'agents-limit-meter').visible)
    verify(!findChild(card,'agents-jev-incomplete').visible)
  }
  function test_jev_worst_machine_controls_meter_and_at_cap_marker() {
    var now = Date.parse('2026-12-01T12:00:00Z')
    var start = Date.parse('2026-12-01T00:00:00Z'), days = []
    for (var i = 6; i >= 0; i--) days.push({date:new Date(start - i * 86400000).toISOString().slice(0,10),decisions:1})
    var sample = {v:1,present:true,status:'ok',scanned_at:now/1000,day_utc:'2026-12-01',month_utc:'2026-12',complete:true,
      monthly_cap_usd:10,cap_source:'config',month_to_date_usd:10,today:{decisions:1,provider_calls:1,cached:0,denied:0,cost_usd:10},days:days,error:null}
    var other = Object.assign({},sample,{monthly_cap_usd:30,cap_source:'env',month_to_date_usd:0})
    view.jevData = Jev.build([{name:'Day',jev:sample},{name:'Dusk',jev:other}],now)
    var card = jevCard(), meter = findChild(card,'agents-limit-meter')
    compare(meter.fraction,0.25)
    compare(meter.fill,view.critical)
    compare(findChild(card,'agents-limit-percent').text,'Critical · 25%')
    compare(findChild(card,'agents-jev-incomplete').text,'Day at cap')
  }
  function test_jev_explicit_absence_clears_the_card() {
    var absent = {v:1,present:false,status:'absent'}
    var now = Date.parse('2026-12-01T12:00:00Z')
    view.jevData = jevSample()
    verify(jevCard() !== null)
    view.jevData = Jev.build([{name:'Day',jev:absent},{name:'Dusk',jev:absent}],now,true)
    verify(view.jevData.allExplicitlyAbsent)
    compare(jevCard(),null)
    view.jevData = Jev.build([{name:'Day',jev:absent},{name:'Dusk',jev:null}],now,false)
    compare(jevCard(),null)
    view.jevData = Jev.build([{name:'Day',jev:absent},{name:'Dusk',jev:null}],now,true)
    verify(jevCard() !== null)
  }
  function test_jev_mixed_fleet_absence_and_offline() {
    var now = Date.parse('2026-12-01T12:00:00Z')
    var start = Date.parse('2026-12-01T00:00:00Z'), days = []
    for (var i = 6; i >= 0; i--) days.push({date:new Date(start - i * 86400000).toISOString().slice(0,10),decisions:1})
    var sample = {v:1,present:true,status:'ok',scanned_at:now/1000,day_utc:'2026-12-01',month_utc:'2026-12',complete:true,
      monthly_cap_usd:10,cap_source:'config',month_to_date_usd:1,today:{decisions:1,provider_calls:1,cached:0,denied:0,cost_usd:1},days:days,error:null}
    var absent = {v:1,present:false,status:'absent'}
    var neverReported = {name:'Never',jev:null,connectedAt:now-90000}
    view.jevData = Jev.build([neverReported,{name:'Day',jev:sample}],now,false)
    verify(jevCard() !== null)
    view.jevData = Jev.build([neverReported,{name:'Day',jev:absent,last:sample}],now,true)
    verify(view.jevData.clearPresence)
    compare(jevCard(),null)
    view.jevData = Jev.build([neverReported,{name:'Day',connected:false,last:sample}],now,true)
    verify(!view.jevData.clearPresence)
    verify(jevCard() !== null)
  }
  function test_jev_overflow_is_visible_as_unknown() {
    var now = Date.parse('2026-12-01T12:00:00Z')
    var start = Date.parse('2026-12-01T00:00:00Z'), days = []
    for (var i = 6; i >= 0; i--) days.push({date:new Date(start - i * 86400000).toISOString().slice(0,10),decisions:1})
    var sample = {v:1,present:true,status:'ok',scanned_at:now/1000,day_utc:'2026-12-01',month_utc:'2026-12',complete:true,
      monthly_cap_usd:1e307,cap_source:'config',month_to_date_usd:1e308,today:{decisions:1,provider_calls:1,cached:0,denied:0,cost_usd:1},days:days,error:null}
    view.jevData = Jev.build([{name:'Day',jev:sample},{name:'Dusk',jev:sample}],now)
    var card = jevCard()
    compare(view.jevData.month_usd,null)
    verify(findChild(card,'agents-limit-reset').text.indexOf('— of ') === 0)
    verify(findChild(card,'agents-jev-incomplete').text.indexOf('overflow: month to date') >= 0)
    verify(findChild(card,'agents-limit-reset').text.indexOf('Infinity') < 0)
    sample.today.decisions = 1e308
    sample.days[0].decisions = 1e308
    view.jevData = Jev.build([{name:'Day',jev:sample},{name:'Dusk',jev:sample}],now)
    card = jevCard()
    compare(findChild(card,'agents-jev-today').text,'Today  —')
    compare(findChild(card,'agents-jev-bars').count,0)
    verify(findChild(card,'agents-jev-incomplete').text.indexOf('today decisions') >= 0)
    verify(findChild(card,'agents-jev-incomplete').text.indexOf('decisions on 2026-11-25') >= 0)
  }
  function test_jev_card_click_keyboard_and_tooltip_bounds() {
    failOnWarning(/.?/)
    view.rows = [{name:'Account',category:'llm',provider:'claude'}]
    view.jevData = jevSample()
    var card = jevCard()
    tryVerify(function() { return card && card.width > 0 && card.height > 0 && view.checkLayout() === 0 })
    compare(card.rowIndex,-1)
    mouseClick(card, 10, 10)
    card.forceActiveFocus()
    keyClick(Qt.Key_Tab)
    keyClick(Qt.Key_Down)
    keyClick(Qt.Key_Return)
    for (var width of [120, 260, 412, 900, 1600]) {
      testCase.width = width
      tryVerify(function() { return view.checkLayout() === 0 })
      wait(0)
      var bars = findChild(card,'agents-jev-bars')
      for (var i = 0; i < bars.count; i++) {
        var tooltip = findChild(bars.itemAt(i),'agents-jev-tooltip').parent
        var x = tooltip.mapToItem(card,0,0).x
        verify(x >= -0.01 && x + tooltip.width <= card.width + 0.01,
          'tooltip ' + i + ': x=' + x + ', width=' + tooltip.width + ', card=' + card.width + ', window=' + width)
      }
    }
  }
  function test_activity_tooltip_bounds_after_resize() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var days = Array.from({length:7}, function(_, i) {
      return {date:'2026-11-' + (22 + i), count:i + 1, tokens:i + 1}
    })
    var key = 'codex:dir:0123456789abcdef', buckets = {}
    days.forEach(function(day) { buckets[day.date + 'T12'] = {[key]:{input:day.tokens}} })
    var gemini = {id:'gemini-team-premium', provider:'google', geminiUsage:{schema:1,
      generated_at:new Date(now).toISOString(), timezone:'Europe/Amsterdam', days:days, partial:false, missing:[]}}
    view.rows = [
      {name:'Plain', provider:'claude', showLocalStats:true, activity:days},
      {name:'Fleet', provider:'codex', accountKeys:[key]},
      Agents.parse(JSON.stringify(gemini), gemini.id + '.json', now)
    ]
    view.geminiClock = now
    view.accountActivity = AccountActivity.build([{host:'Local', local:true,
      usage:{accounts:buckets, scanned_at:new Date(now).toISOString()}}], view.rows, now)
    var cards = [agentCard('Plain'), agentCard('Fleet'), agentCard('Gemini')]
    for (var width of [332, 412, 1100, 1748]) {
      testCase.width = width
      tryVerify(function() { return view.flick.width === width && view.checkLayout() === 0 })
      wait(0)
      cards.forEach(function(card) {
        var body = findChild(card, 'agents-card-body')
        var bars = findChild(card, 'agents-activity-repeater')
        compare(bars.count, days.length)
        for (var i = 0; i < bars.count; i++) {
          var bar = bars.itemAt(i)
          verify(findChild(bar, 'agents-activity-bar').visible)
          var tip = findChild(bar, 'agents-activity-tooltip').parent
          var pos = tip.mapToItem(body, 0, 0)
          var label = card.modelData.name + ' bar ' + i + ' at ' + width + ' px'
          verify(pos.x >= -0.01 && pos.x + tip.width <= body.width + 0.01, label)
          verify(pos.y >= -0.01 && pos.y + tip.height <= body.height + 0.01, label)
        }
      })
    }
  }
  function test_live_card() {
    compare(view.checkLayout(), 0)
    view.rows = [{name:'Agent', category:'llm'}]
    view.fleetLiveAgents = {total:2, reporting:1, hostsTotal:1, hosts:[{host:'laptop', count:2, cap:3, over:false, headless:0, providers:[], sessions:[], status:'reporting'}], accounts:[]}
    compare(findChild(view, 'agents-live-total').text, '2')
    var rows = findChild(view, 'agents-live-hosts')
    compare(rows.count, 1)
    compare(findChild(rows.itemAt(0), 'agents-live-host-count').text, '2 / 3')
    tryVerify(function() { return view.checkLayout() === 0 })
    view.fleetLiveAgents = {total:256, truncated:true, reporting:1, hostsTotal:1, hosts:[{host:'host', count:256, truncated:true, cap:256, over:true, headless:0, providers:[], sessions:[], status:'reporting'}], accounts:[]}
    compare(findChild(view, 'agents-live-total').text, '256+')
    compare(findChild(rows.itemAt(0), 'agents-live-host-count').text, '256+ / 256')
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_live_not_reporting_and_layout() {
    testCase.width = 1600
    view.rows = [{name:'Agent', category:'llm'}]
    var live = findChild(view, 'agents-live-card')
    var card = findChild(view, 'agents-cards-repeater').itemAt(0)
    var empty = findChild(view, 'agents-live-empty')
    var missing = findChild(view, 'agents-live-not-reporting')
    var host = {host:'A long reporting machine name that must fit inside this card', count:1, cap:2, over:false, headless:1, providers:[{provider:'codex', count:1}], sessions:[], status:'reporting'}
    var unavailable = function(name) { return {host:name, status:'not reporting'} }
    view.fleetLiveAgents = {total:1, reporting:1, hostsTotal:4, providers:[{provider:'codex', count:1}], hosts:[host, unavailable('Host A'), unavailable('Host B'), unavailable('Host C')], accounts:[{label:'An unusually long account label that must wrap inside the card', count:1}]}
    tryVerify(function() { return live.width === view.flick.width && view.checkLayout() === 0 })
    compare(findChild(view, 'agents-live-hosts').count, 1)
    compare(missing.text, 'Not reporting: Host\u00a0A · Host\u00a0B · Host\u00a0C')
    verify(missing.visible)
    verify(!findChild(view, 'agents-live-providers').visible)
    var hostRow = findChild(view, 'agents-live-hosts').itemAt(0)
    var hostProviders = findChild(hostRow, 'agents-live-host-providers')
    verify(hostProviders.visible)
    compare(hostProviders.text, 'codex\u00a01')
    compare(findChild(view, 'agents-live-reporting').text, '1/4 reporting')
    var livePosition = live.mapToItem(view.flick.contentItem, 0, 0)
    var cardPosition = card.mapToItem(view.flick.contentItem, 0, 0)
    compare(cardPosition.x, livePosition.x)
    verify(cardPosition.y >= livePosition.y + live.height)
    testCase.width = 350
    tryVerify(function() { return live.width === view.flick.width && card.width === live.width && view.checkLayout() === 0 })
    compare(live.mapToItem(view.flick.contentItem, 0, 0).y, 0)
    verify(card.mapToItem(view.flick.contentItem, 0, 0).y >= live.mapToItem(view.flick.contentItem, 0, 0).y + live.height)
    view.fleetLiveAgents = {total:0, reporting:0, hostsTotal:3, hosts:[unavailable('Host A'), unavailable('Host B'), unavailable('Host C')], accounts:[]}
    compare(empty.text, 'No machine reporting')
    compare(findChild(view, 'agents-live-total').text, '—')
    compare(findChild(view, 'agents-live-hosts').count, 0)
    compare(findChild(view, 'agents-live-reporting').text, '0/3 reporting')
    tryVerify(function() { return view.checkLayout() === 0 })
    view.fleetLiveAgents = {total:0, reporting:1, hostsTotal:1, hosts:[Object.assign({}, host, {count:0, headless:0})], accounts:[]}
    compare(empty.text, 'No agents running')
    compare(findChild(view, 'agents-live-reporting').text, '1/1 reporting')
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_live_expansion_and_wrapping() {
    testCase.width = 350
    var session = {provider:'codex', account:'x'.repeat(100), project:'project', age_s:90, interactive:false, rss:1048576}
    var providers = [{provider:'p'.repeat(100), count:1}]
    var host = {host:'A long reporting host name ' + 'h'.repeat(100), count:1, cap:0, over:true, headless:1, providers:providers, sessions:[session], status:'reporting'}
    view.fleetLiveAgents = {total:1, truncated:true, reporting:2, hostsTotal:3, providers:providers, hosts:[host, Object.assign({}, host, {host:'other'}), {host:'A long missing host name ' + 'm'.repeat(100), status:'not reporting'}], accounts:[{label:session.account, count:1}]}
    var live = findChild(view, 'agents-live-card')
    var rows = findChild(view, 'agents-live-hosts')
    var line = rows.itemAt(0)
    tryVerify(function() { return view.checkLayout() === 0 && line.width > 0 })
    verify(findChild(view, 'agents-live-providers').visible)
    compare(findChild(view, 'agents-live-reporting').text, '2/3 reporting')
    compare(findChild(rows.itemAt(0), 'agents-live-host-count').color, view.critical)
    var oldHeight = live.height
    var oldContentHeight = view.flick.contentHeight
    mouseClick(line, 5, line.height - 2)
    tryVerify(function() { return findChild(rows.itemAt(0), 'agents-live-session') !== null && live.height > oldHeight && view.flick.contentHeight > oldContentHeight && view.checkLayout() === 0 })
    var detail = findChild(rows.itemAt(0), 'agents-live-session')
    verify(detail.text.indexOf('codex · ') === 0 && detail.text.indexOf('headless · 1 MB') >= 0)
    compare(detail.wrapMode, Text.Wrap)
    compare(detail.x, findChild(rows.itemAt(0), 'agents-live-host-providers').x)
    var accounts = findChild(view, 'agents-live-accounts')
    // A single unbreakable over-long account label must wrap rather than clip.
    verify(accounts.lineCount > 1)
    function verifyTextGeometry(item) {
      if (item.visible && typeof item.paintedWidth === 'number') {
        verify(item.width > 0, 'Text has no width: ' + item.text)
        verify(item.paintedWidth <= item.width + 0.5, 'Text paints outside its width: ' + item.text)
      }
      for (var i = 0; i < item.children.length; i++) verifyTextGeometry(item.children[i])
    }
    verifyTextGeometry(live)
  }
  function test_live_host_rows_and_word_wrapping() {
    testCase.width = 412
    var providers = [{provider:'claude', count:13}, {provider:'codex', count:1}, {provider:'grok', count:1}, {provider:'another-provider', count:2}, {provider:'one more provider', count:3}]
    var host = {host:'host', count:17, cap:20, over:false, headless:0, providers:providers, sessions:[], status:'reporting'}
    view.fleetLiveAgents = {total:17, reporting:2, hostsTotal:3, providers:providers, hosts:[host, Object.assign({}, host, {host:'another machine'}), {host:'A machine that is not reporting', status:'not reporting'}], accounts:[{label:'first account',count:13}, {label:'second account on this machine',count:1}]}
    var live = findChild(view, 'agents-live-card')
    var rows = findChild(view, 'agents-live-hosts')
    var row = rows.itemAt(0)
    var name = findChild(rows.itemAt(0), 'agents-live-host-name')
    var count = findChild(rows.itemAt(0), 'agents-live-host-count')
    var hostProviders = findChild(rows.itemAt(0), 'agents-live-host-providers')
    var accounts = findChild(view, 'agents-live-accounts')
    var missing = findChild(view, 'agents-live-not-reporting')
    var fleetProviders = findChild(view, 'agents-live-providers')
    tryVerify(function() { return view.checkLayout() === 0 && row.width > 0 && hostProviders.lineCount > 1 })
    compare(count.text, '17 / 20')
    compare(count.color, findChild(view, 'agents-live-total').color)
    verify(count.font.bold)
    compare(name.mapToItem(row, 0, 0).x, 12)
    compare(count.mapToItem(row, count.width, 0).x, row.width - 12)
    compare(fleetProviders.parent.mapToItem(live, 0, 0).x, 12)
    compare(missing.mapToItem(live, 0, 0).x, 12)
    compare(accounts.mapToItem(live, 0, 0).x, 12)
    verify(name.x + name.width <= count.x && count.font.pixelSize === 20)
    verify(hostProviders.y >= count.mapToItem(row, 0, count.height).y)
    compare(hostProviders.color, view.mutedInk)
    verify(hostProviders.x + hostProviders.width <= row.width)
    compare(hostProviders.text, 'claude\u00a013 · codex\u00a01 · grok\u00a01 · another-provider\u00a02 · one\u00a0more\u00a0provider\u00a03')
    compare(fleetProviders.text, hostProviders.text)
    compare(accounts.text, 'first\u00a0account\u00a013 · second\u00a0account\u00a0on\u00a0this\u00a0machine\u00a01')
    var pairs = accounts.text.split(' · ')
    for (var i = 0; i < pairs.length; i++) compare(pairs[i].indexOf(' '), -1)
    testCase.width = 350
    tryVerify(function() { return live.width === view.flick.width && view.checkLayout() === 0 })
    var measure = Qt.createQmlObject('import QtQuick; Text {}', testCase)
    measure.font = accounts.font
    for (i = 0; i < pairs.length; i++) {
      measure.text = pairs[i]
      verify(measure.implicitWidth <= accounts.width)
    }
    measure.text = accounts.text
    verify(measure.implicitWidth > accounts.width)
    compare(accounts.lineCount, pairs.length)
    measure.destroy()
    compare(accounts.wrapMode, Text.Wrap)
    compare(missing.wrapMode, Text.Wrap)
    compare(hostProviders.wrapMode, Text.Wrap)
    compare(fleetProviders.wrapMode, Text.Wrap)
  }
  function test_live_cyber_style() {
    var style = Qt.createQmlObject('import QtQuick; QtObject { property bool hudFrames: true; property bool displayFont: true; property string fontFamily: "serif"; property bool segmentedMeters: false; property bool neonGlow: false }', testCase)
    view.cyberStyle = style
    view.rows = [{name:'Agent', category:'llm'}]
    view.fleetLiveAgents = {total:1, reporting:1, hostsTotal:1, hosts:[{host:'host', count:1, cap:null, over:false, headless:0, providers:[{provider:'codex',count:1}], sessions:[], status:'reporting'}], accounts:[]}
    var live = findChild(view, 'agents-live-card')
    tryVerify(function() { return findChild(live, 'cyber-hud-loader').active && live.height === live.contentHeight && view.checkLayout() === 0 })
    compare(findChild(live, 'agents-live-host-name').font.family, style.fontFamily)
    compare(findChild(live, 'agents-live-host-count').font.family, style.fontFamily)
    view.cyberStyle = null
    tryVerify(function() { return !findChild(live, 'cyber-hud-loader').active })
    style.destroy()
  }
  function test_host_expansion_survives_refresh_and_missing_host() {
    failOnWarning(/TypeError/)
    var session = {provider:'codex', account:'account', project:'project'}
    function entry(name, valid) {
      return {host:name, live:valid ? {supported:true, sessions:[session]} : null, receivedMs:1000}
    }
    function refresh(first, second, third) {
      view.fleetLiveAgents = LiveAgents.summarize([entry('first', first), entry('second', second), entry('constructor', third)], [], 1000)
    }
    refresh(true, true, true)
    var rows = findChild(view, 'agents-live-hosts')
    compare(rows.count, view.fleetLiveAgents.reporting)
    var row = rows.itemAt(1)
    tryVerify(function() { return row.width > 0 && rows.itemAt(1).y === rows.itemAt(0).y && rows.itemAt(1).x > rows.itemAt(0).x && view.checkLayout() === 0 })
    mouseClick(row, 5, 5)
    tryVerify(function() { return rows.itemAt(1).expanded && findChild(rows.itemAt(1), 'agents-live-session') !== null })
    refresh(true, true, true)
    compare(rows.count, view.fleetLiveAgents.reporting)
    tryVerify(function() { return rows.itemAt(1).expanded && findChild(rows.itemAt(1), 'agents-live-session') !== null })
    verify(!rows.itemAt(0).expanded)
    verify(!rows.itemAt(2).expanded)
    refresh(false, true, true)
    compare(rows.count, view.fleetLiveAgents.reporting)
    compare(findChild(view, 'agents-live-reporting').text, '2/3 reporting')
    compare(rows.itemAt(0).modelData.host, 'second')
    tryVerify(function() { return rows.itemAt(0).expanded && findChild(rows.itemAt(0), 'agents-live-session') !== null })
    verify(!rows.itemAt(1).expanded)
    tryVerify(function() { return view.checkLayout() === 0 })
    var fleet = view.fleetLiveAgents
    view.fleetLiveAgents = Object.assign({}, fleet, {hosts:fleet.hosts.map(function(host) {
      return host.host === 'second' ? Object.assign({}, host, {sessions:[]}) : host
    })})
    tryVerify(function() { return findChild(rows.itemAt(0), 'agents-live-session') === null })
    view.fleetLiveAgents = fleet
    tryVerify(function() { return findChild(rows.itemAt(0), 'agents-live-session') !== null })
    view.fleetLiveAgents = Object.assign({}, fleet, {hosts:[]})
    compare(rows.count, 0)
  }
  function test_duplicate_account_labels() {
    view.fleetLiveAgents = {total:4, reporting:1, hostsTotal:1, hosts:[], accounts:[
      {label:'personal', provider:'claude', count:2}, {label:'personal', provider:'codex', count:1},
      {label:'work', provider:'codex', count:1}]}
    compare(findChild(view, 'agents-live-accounts').text,
            'personal\u00a0(claude)\u00a02 · personal\u00a0(codex)\u00a01 · work\u00a01')
  }
  function test_duplicate_accounts_show_provider_labels() {
    var now = Date.now()
    var sessions = [{provider:'cursor-agent', dir:'~/build'}, {provider:'grok', dir:'~/chat'}]
    var accounts = [{id:'build', name:'Shared', provider:'cursor-agent', dir:'~/build'},
                    {id:'chat', name:'Shared', provider:'grok', dir:'~/chat'}]
    view.fleetLiveAgents = LiveAgents.summarize([{host:'local', local:true, receivedMs:now, live:{supported:true, sessions:sessions}}], accounts, now)
    var text = findChild(view, 'agents-live-accounts').text.replace(/\u00a0/g, ' ')
    compare(text, 'Shared (Grok Build) 1 · Shared (grok) 1')
    verify(text.indexOf('cursor-agent') < 0)
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_value_card_follows_agent_sections() {
    var rows = []
    var providers = ['claude', 'codex', 'grok', 'gemini', 'other']
    for (var i = 0; i < providers.length; i++)
      for (var j = 0; j < 3; j++) rows.push({name:providers[i] + j, provider:providers[i]})
    view.valueData = {totals:{today:12,seven:65,thirty:240}, providers:{claude:{today:8,seven:42,thirty:150},codex:{today:4,seven:23,thirty:90}}, hosts:[{host:'dawn',totals:{today:12,seven:65,thirty:240}}], unpriced:[], unpricedTokens:{}, partial:false, excluded:0}
    compare(view.checkLayout(), 0)
    view.rows = rows
    var cards = findChild(view, 'agents-cards-repeater')
    var valueCard = findChild(view, 'agents-value-card')
    compare(cards.count, rows.length)
    tryVerify(function() {
      var last = cards.itemAt(cards.count - 1)
      return valueCard.y === last.y + last.height + 10 && view.checkLayout() === 0
    })
    compare(view.checkLayout(), 0)
    verify(view.flick.contentHeight > view.flick.height)
    // The standalone view has no End shortcut; the shell calls this function for End.
    view.flick.contentY = Navigation.scrollTarget(view.flick.contentY, view.flick.contentHeight, view.flick.height, 'bottom')
    var top = valueCard.mapToItem(view.flick, 0, 0).y
    var bottom = top + valueCard.height
    verify(valueCard.visible)
    verify(top >= 0)
    verify(bottom <= view.flick.height + 1)
  }
  function test_windows_history_displays_cached_value() {
    var now = new Date(), day = UsageValue.localDay(now)
    var days = {}; days[day] = {'codex/model':{input:1000000}}
    var usage = {scanned_at:now.toISOString(), days:days}
    var entries = UsageValue.entriesFor({scanned_at:now.toISOString(),days:{}},
      [{name:'Old PC',ssh:'pc',os:'windows'}], {pc:{activated:true}}, {}, {pc:{at:now.getTime(),usage:usage}}, now.getTime())
    view.valueData = UsageValue.calculate(entries, {codex:{models:{model:{input:1,cached_input:1,output:1}}}}, now)
    var repeater = findChild(view, 'agents-value-repeater')
    tryCompare(repeater, 'count', 4)
    compare(repeater.itemAt(3).text, 'Old PC  history · $1.00  /  $1.00  /  $1.00')
    compare(view.valueData.excluded, 0)
    compare(view.valueData.partial, false)
  }
  function test_late_machine_shows_amount_and_age() {
    var now = new Date(), day = UsageValue.localDay(now)
    var days = {}; days[day] = {'codex/model':{input:1000000}}
    var usage = {scanned_at:now.toISOString(), days:days}, note = 'Slow answer · last seen 2 min ago'
    var entries = UsageValue.entriesFor({scanned_at:now.toISOString(),days:{}}, [{name:'Host A',ssh:'a'}],
      {a:{phase:'connected',generation:1,reach:'delayed',reachText:note}}, {a:{generation:1,usage:usage}}, {}, now.getTime())
    view.valueData = UsageValue.calculate(entries, {codex:{models:{model:{input:1,cached_input:1,output:1}}}}, now)
    var repeater = findChild(view, 'agents-value-repeater')
    tryCompare(repeater, 'count', 4)
    compare(repeater.itemAt(3).text, 'Host A  ' + note + ' · $1.00  /  $1.00  /  $1.00')
  }
  function test_machine_bar_and_card_layers_at_multiple_widths() {
    var names = ['this machine', 'Host B', 'Host A', 'Host C']
    var sessions = [{provider:'claude', project:'A project name that wraps inside its machine cell', interactive:false}]
    view.fleetLiveAgents = LiveAgents.summarize(names.map(function(name) {
      return {host:name, cap:2, live:{supported:true, sessions:sessions}, receivedMs:1000}
    }).concat({host:'Host D', live:null}), [], 1000)
    view.rows = [
      {name:'Claude A', provider:'claude', models:[{name:'first', input:4}, {name:'second', input:7}]},
      {name:'Claude B', provider:'claude'}, {name:'Codex', provider:'codex'}, {name:'Gemini', provider:'gemini'},
      {name:'Grok A', provider:'grok'}, {name:'Grok B', provider:'grok'}, {name:'Grok C', provider:'grok'},
      {name:'ElevenLabs'}, {name:'Higgsfield'}, {name:'Other'},
    ]
    var bar = findChild(view, 'agents-live-card'), hosts = findChild(bar, 'agents-live-hosts')
    var cards = agentCards(), upper = cards.slice(0, 4), lower = cards.slice(4)
    compare(upper.map(function(card) { return card.modelData.name }), ['Claude A', 'Claude B', 'Codex', 'Gemini'])
    compare(hosts.count, 4)
    compare(findChild(bar, 'agents-live-reporting').text, '4/5 reporting')
    for (var i = 0; i < hosts.count; i++) compare(hosts.itemAt(i).modelData.host, names[i])
    var widths = [412, 700, 1109, 1110, 1252, 1400, 1548, 1748, 2508]
    widths.forEach(function(width) {
      testCase.width = width
      tryVerify(function() { return bar.width === width && view.checkLayout() === 0 })
      compare(bar.y, 0)
      verify(upper[0].y > bar.height)
      verify(lower[0].y > upper[3].y + upper[3].height)
      compare(findChild(view, 'agents-value-card').y, lower[5].y + lower[5].height + 10)
      if (width >= 1110) {
        verify(upper.every(function(card) {
          return card.y === upper[0].y && Math.abs(card.width - upper[0].width) <= 1 && card.height === upper[0].height
        }))
        compare(upper[0].headingItem.y, upper[2].headingItem.y)
      } else if (width === 1109) {
        compare(upper[0].y, upper[1].y)
        verify(upper[2].y > upper[0].y + upper[0].height)
        compare(upper[2].y, upper[3].y)
      }
      if (width === 412) {
        compare(hosts.itemAt(0).y, hosts.itemAt(1).y)
        verify(hosts.itemAt(2).y > hosts.itemAt(0).y)
        compare(hosts.itemAt(2).y, hosts.itemAt(3).y)
        verify(cards.every(function(card) { return card.width === width }))
        verify(upper.slice(1).every(function(card, index) { return card.y > upper[index].y + upper[index].height }))
      }
      if (width === 1748) {
        upper.forEach(function(card, index) {
          var host = hosts.itemAt(index)
          compare(host.mapToItem(bar, 0, 0).x, card.x)
          compare(host.width, card.width)
        })
      }
      compare(upper[0].showHeading, true)
      compare(upper[1].showHeading, false)
      compare(upper[2].showHeading, true)
      compare(lower[0].showHeading, true)
      compare(lower[1].showHeading, false)
      compare(lower[2].showHeading, width !== 412 && lower[2].y !== lower[1].y)
      compare(lower[3].showHeading, true)
      var oldBar = bar.height, oldCard = upper[0].height
      view.toggleHost(names[0])
      view.toggleModelLists()
      tryVerify(function() {
        return bar.height > oldBar && upper[0].height > oldCard && view.checkLayout() === 0
      })
      verify(findChild(hosts.itemAt(0), 'agents-live-session') !== null)
      verify(findChild(hosts.itemAt(1), 'agents-live-session') === null)
      if (width >= 1110) compare(upper[3].height, upper[0].height)
      view.toggleHost(names[0])
      view.toggleModelLists()
      tryVerify(function() { return bar.height === oldBar && upper[0].height === oldCard && view.checkLayout() === 0 })
    })
  }
  function test_subscription_text_fits_four_cards() {
    var reset = 'resets in 13 d 17 h', forecast = 'at this pace full Wed 04:16'
    var day = '2099-07-15', now = Date.parse(day + 'T12:00:00Z')
    view.apiCreditAccounts = {'claude-1':'example-1'}
    view.apiCredits = [{pool:'claude-1', status:'ok', reading:{remaining_cents:8000, total_cents:10000,
      expires_at:'2099-07-18', observed_at:'2099-07-13T12:00:00Z'}}]
    view.rows = ['claude', 'claude', 'codex', 'gemini'].map(function(provider, index) {
      var row = {name:'Example Assistant ' + (index + 1), tier:'Premium Plus', provider:provider,
        usageId:'example-' + (index + 1),
        age:'Updated just now', limits:[{label:'Weekly', percent:40, reset:reset, forecast:{text:forecast, warn:true}}],
        paidAllowance:{text:'Credits · 1234.50 / 2500.00 · Last known', fraction:null, critical:false, reset:'renews in 13 d 17 h'},
        showLocalStats:true, prompts:1234, sessions:567, tokens:8900000,
        activity:[{date:day, count:100}], accountKeysStatus:'no-identity'}
      if (provider === 'gemini') {
        row.showLocalStats = false
        row.geminiUsage = {generated_at:new Date(now).toISOString(), partial:false, missing:[],
          days:[{date:day, tokens:123456789, input:100000000, output:23456789}]}
      }
      if (index === 0) {
        row.limits.push({label:'A longer weekly limit for additional models', percent:85, reset:reset})
        row.models = [{name:'example-model-with-a-long-name', input:20000, output:3000, cache:40000}]
      }
      return row
    })
    view.geminiClock = now

    function checkText(item, card) {
      if (!item.visible) return
      if (item.lineCount !== undefined && item.text) {
        var topLeft = item.mapToItem(card, 0, 0), bottomRight = item.mapToItem(card, item.width, item.height)
        verify(topLeft.x >= 0 && topLeft.y >= 0 && bottomRight.x <= card.width + 0.01 &&
          bottomRight.y <= card.height + 0.01, item.text)
        verify(!item.truncated && item.contentWidth <= item.width + 0.01 && item.contentHeight <= item.height + 0.01, item.text)
        verify(item.implicitWidth <= item.width + 0.01 || item.lineCount > 1, item.text)
      }
      for (var child of item.children) checkText(child, card)
    }
    function checkPair(left, right, card, spacing) {
      verify(left.visible && right.visible)
      var leftEnd = left.mapToItem(card, left.width, left.height)
      var rightStart = right.mapToItem(card, 0, 0)
      var needsStack = Math.ceil(left.implicitWidth) + spacing + Math.ceil(right.implicitWidth) > card.width - 24
      if (needsStack) {
        verify(rightStart.y >= leftEnd.y - 0.01, right.text)
      } else {
        verify(rightStart.x >= leftEnd.x + spacing - 0.01 && rightStart.y < leftEnd.y, right.text)
      }
      fuzzyCompare(rightStart.x + right.width, card.width - 12, 0.01)
      return needsStack
    }

    for (var width of [1110, 1252]) {
      testCase.width = width
      tryVerify(function() { return view.flick.width === width && view.checkLayout() === 0 })
      var cards = agentCards()
      compare(view.arranged.upperCount, 4)
      compare(cards.length, 4)
      verify(cards.some(function(card) { return card.contentHeight < card.height }))
      for (var card of cards) {
        compare(card.y, cards[0].y)
        compare(card.height, cards[0].height)
        var resetItem = findChild(card, 'agents-limit-reset'), forecastItem = findChild(card, 'agents-limit-forecast')
        compare(resetItem.text, reset)
        compare(forecastItem.text, forecast)
        checkPair(resetItem, forecastItem, card, 10)
        checkPair(findChild(card, 'agents-card-name'), findChild(card, 'agents-card-plan'), card, 5)
        checkPair(findChild(card, 'agents-limit-title'), findChild(card, 'agents-limit-percent'), card, 5)
        verify(findChild(card, 'agents-paid-allowance').visible)
        verify(findChild(card, 'agents-activity-label').visible, card.modelData.name)
        verify(findChild(card, card.gemini ? 'agents-gemini-today' : 'agents-local-stats').visible)
        checkText(findChild(card, 'agents-card-body'), card)
      }
      verify(findChild(cards[0], 'agents-api-credit').visible)
    }

    view.rows = view.rows.slice(0, 1)
    var firstCard = agentCards()[0]
    var resetText = findChild(firstCard, 'agents-limit-reset'), forecastText = findChild(firstCard, 'agents-limit-forecast')
    var fitWidth = Math.ceil(resetText.implicitWidth) + 10 + Math.ceil(forecastText.implicitWidth)
    for (var offset of [0, -1]) {
      testCase.width = fitWidth + 24 + offset
      tryCompare(resetText.parent, 'width', fitWidth + offset)
      compare(checkPair(resetText, forecastText, firstCard, 10), offset < 0)
      if (offset === 0) {
        compare(resetText.lineCount, 1)
        compare(forecastText.lineCount, 1)
      }
    }
  }
  function test_machine_bar_phone_sizes() {
    var hosts = findChild(view, 'agents-live-hosts')
    var widths = [330, 332, 384], counts = [2, 4]
    widths.forEach(function(width) {
      testCase.width = width
      counts.forEach(function(count) {
        var reporting = Array.from({length:count}, function(_, index) {
          return {host:'Shared machine name with a long common prefix ' + index, count:12, cap:20, status:'reporting'}
        })
        view.fleetLiveAgents = {total:12 * count, reporting:count, hostsTotal:count, hosts:reporting}
        tryVerify(function() { return view.flick.width === width && hosts.count === count && view.checkLayout() === 0 })
        for (var index = 0; index < count; index += 2) {
          var left = hosts.itemAt(index), right = hosts.itemAt(index + 1)
          compare(left.x, 0)
          compare(left.y, right.y)
          compare(left.width, (width - 10) / 2)
          compare(right.x + right.width, width)
          verify(left.height >= 44 && right.height >= 44)
          if (width === 330) {
            var name = findChild(left, 'agents-live-host-name'), other = findChild(right, 'agents-live-host-name')
            var number = findChild(left, 'agents-live-host-count')
            compare(left.width, 160)
            verify(!name.truncated && !other.truncated && name.text.endsWith(String(index)) && other.text.endsWith(String(index + 1)))
            compare(number.text, '12 / 20')
            verify(!number.truncated && number.y >= name.y + name.height)
          }
          if (index) verify(left.y > hosts.itemAt(0).y)
          var divider = findChild(right, 'agents-live-host-divider')
          verify(divider.visible)
          compare(right.x + divider.x + divider.width / 2, left.width + 5)
          verify(!findChild(left, 'agents-live-host-divider').visible)
        }
      })
    })
    var cell = hosts.itemAt(1)
    mouseClick(cell, cell.width - 1, 43)
    tryVerify(function() { return cell.expanded })
  }
  function geometryProblem(hostCount, upperCount, lowerCount, columns, liveAt) {
    var area = view.flick.contentItem, width = view.width
    var bar = findChild(view, 'agents-live-card'), hosts = findChild(bar, 'agents-live-hosts')
    var value = findChild(view, 'agents-value-card'), cards = agentCards()
    if (hosts.count !== hostCount || cards.length !== upperCount + lowerCount) return 'wrong item count'
    function box(item) {
      var first = item.mapToItem(area, 0, 0), last = item.mapToItem(area, item.width, item.height)
      return {x:first.x, y:first.y, right:last.x, bottom:last.y, name:item.objectName || item.toString()}
    }
    function contains(outer, inner) {
      return inner.x >= outer.x - 1 && inner.y >= outer.y - 1 &&
        inner.right <= outer.right + 1 && inner.bottom <= outer.bottom + 1
    }
    function inspect(item, bounds, skip) {
      if (!item.visible || item === skip || (item.width === 0 && item.height === 0)) return ''
      if (!contains(bounds, box(item))) return (item.objectName || item.toString()) + ' exceeds ' + bounds.name
      if (typeof item.paintedWidth === 'number' &&
          (item.paintedWidth > item.width + 1 || item.paintedHeight > item.height + 1)) return 'text exceeds its box: ' + item.text
      for (var i = 0; i < item.children.length; i++) {
        var problem = inspect(item.children[i], bounds, skip)
        if (problem) return problem
      }
      return ''
    }
    function overlaps(boxes) {
      for (var i = 0; i < boxes.length; i++) {
        for (var j = i + 1; j < boxes.length; j++) {
          var a = boxes[i], b = boxes[j]
          if (a.x < b.right - 0.01 && b.x < a.right - 0.01 && a.y < b.bottom - 0.01 && b.y < a.bottom - 0.01)
            return a.name + ' overlaps ' + b.name
        }
      }
      return ''
    }
    function rows(boxes, capacity) {
      if (!boxes.length) return ''
      var lengths = Array(Math.ceil(boxes.length / capacity)).fill(0)
      boxes.forEach(function(_, i) { lengths[i % lengths.length]++ })
      var start = 0, bottom = -1
      for (var i = 0; i < lengths.length; i++) {
        var row = boxes.slice(start, start + lengths[i])
        if (Math.abs(row[0].x) > 1 || Math.abs(row[row.length - 1].right - width) > 1 || row[0].y <= bottom)
          return row[0].name + ' does not fill its expected row'
        for (var j = 0; j < row.length; j++) {
          if (j && row[j].x <= row[j - 1].right) return row[j].name + ' is out of row order'
          for (var k = j + 1; k < row.length; k++) {
            if (Math.abs(row[j].y - row[k].y) > 1 ||
                Math.abs((row[j].bottom - row[j].y) - (row[k].bottom - row[k].y)) > 1 ||
                Math.abs((row[j].right - row[j].x) - (row[k].right - row[k].x)) > 1)
              return row[j].name + ' is out of alignment'
          }
        }
        bottom = Math.max.apply(null, row.map(function(item) { return item.bottom }))
        start += row.length
      }
      return ''
    }
    if (bar.visible !== (liveAt >= 0)) return 'wrong bar visibility'
    var valueBox = box(value)
    if (!value.visible || valueBox.x !== 0 || valueBox.right !== width) return 'value card is out of position'
    var problem = inspect(value, valueBox)
    if (problem) return problem
    var machines = [], cardBoxes = [], layers = [[], []]
    var barBox = bar.visible ? box(bar) : null
    if (barBox) {
      if (barBox.x !== 0 || barBox.right !== width) return 'bar does not fill the page width'
      problem = inspect(bar, barBox)
      if (problem) return problem
      for (var hostIndex = 0; hostIndex < hostCount; hostIndex++) {
        var host = hosts.itemAt(hostIndex), hostBox = box(host)
        if (!contains(barBox, hostBox)) return 'machine is outside the bar'
        problem = inspect(host, hostBox, findChild(host, 'agents-live-host-divider'))
        if (problem) return problem
        machines.push(hostBox)
      }
    }
    for (var cardIndex = 0; cardIndex < cards.length; cardIndex++) {
      var card = cards[cardIndex], cardBox = box(card), heading = card.headingItem
      var cardLayer = layers[cardIndex < upperCount ? 0 : 1]
      problem = inspect(card, cardBox, heading)
      if (problem) return problem
      if (heading.visible) {
        var headingBox = box(heading)
        if (headingBox.bottom >= cardBox.y ||
            headingBox.x !== cardBox.x || headingBox.right !== cardBox.right) return 'provider heading is out of position'
        problem = inspect(heading, headingBox)
        if (problem) return problem
        cardLayer.push(headingBox)
      }
      cardBoxes.push(cardBox)
      cardLayer.push(cardBox)
    }
    if (barBox) layers.splice(liveAt, 0, [barBox])
    layers.push([valueBox])
    var nextTop = 0
    for (var i = 0; i < layers.length; i++) {
      var layer = layers[i]
      if (!layer.length) continue
      var top = Math.min.apply(null, layer.map(function(item) { return item.y }))
      if (Math.abs(top - nextTop) > 1) return layer[0].name + ' is out of position'
      nextTop = Math.max.apply(null, layer.map(function(item) { return item.bottom })) + 10
    }
    return overlaps([].concat.apply([], layers)) || overlaps(machines) || rows(machines, columns[0]) ||
      rows(cardBoxes.slice(0, upperCount), columns[1]) || rows(cardBoxes.slice(upperCount), columns[2])
  }
  function verifyGeometry(hostCount, upperCount, lowerCount, columns, liveAt, label) {
    var problem
    for (var i = 0; i < 10; i++) {
      wait(1)
      problem = geometryProblem(hostCount, upperCount, lowerCount, columns, liveAt)
      if (!problem) break
    }
    compare(problem, '', label)
  }
  function test_independent_bar_and_card_geometry() {
    var hostPrefix = 'Shared machine name with a long common prefix '
    var longName = 'A long agent name that fills the card and must stay in its slot'
    var session = {provider:'codex', account:'A long session account', project:'project'.repeat(12), interactive:false}
    var machines = Array.from({length:8}, function(_, i) {
      return {host:hostPrefix + (i + 1), status:'reporting', count:12, cap:20, headless:1,
        providers:[{provider:'codex', count:12}], sessions:[session]}
    })
    var reports = ['claude', 'grok', 'codex', 'other', 'gemini', 'other', 'claude', 'grok'].map(function(provider, i) {
      return {id:'agent-' + i, provider:provider, name:longName + ' ' + i,
        stale:i === 0, showLocalStats:true, prompts:999900, sessions:999900, tokens:999900000,
        activity:[{date:'2026-01-01', count:2}], accountKeysStatus:'no-identity',
        models:i === 0 ? [{name:longName, total:4}, {name:'second model', total:7}] : []}
    })
    var cardCounts = [[0, 0], [1, 1], [4, 2], [5, 3], [8, 4]]
    var hostCounts = [0, 1, 2, 3, 5, 8]
    var layouts = [[332, 2, 1, 1], [412, 2, 1, 1], [830, 4, 3, 3], [1100, 6, 3, 3], [1748, 10, 5, 6], [2600, 15, 7, 9]]
    view.valueData = valueData(1000, [{name:hostPrefix + 'with cached usage', totals:{today:1000,seven:1000,thirty:1000}}])
    view.toggleHost(machines[0].host)
    cardCounts.forEach(function(counts) {
      var count = counts[0], upper = counts[1]
      view.rows = reports.slice(0, count)
      if (count && !view.arrangement.expanded) view.toggleModelLists()
      hostCounts.forEach(function(hostCount) {
        view.fleetLiveAgents = {total:12 * hostCount, reporting:hostCount, hostsTotal:hostCount, hosts:machines.slice(0, hostCount)}
        layouts.forEach(function(layout) {
          testCase.width = layout[0]
          verifyGeometry(hostCount, upper, count - upper, layout.slice(1), 0,
            layout[0] + ' px, ' + hostCount + ' machines, ' + count + ' cards')
          if (layout[0] === 332 && hostCount === 2 && count === 1) {
            var hosts = findChild(view, 'agents-live-hosts'), card = agentCards()[0]
            verify(findChild(hosts.itemAt(0), 'agents-live-session').visible)
            compare(findChild(card, 'agents-models-repeater').count, 2)
            compare(card.opacity, 1)
            compare(findChild(card, 'agents-card-body').opacity, 0.55)
            verify(card.headingItem.visible && card.headingItem.opacity === 1)
            var labels = ['agents-local-stats', 'agents-activity-label']
            labels.forEach(function(id) {
              var label = findChild(card, id)
              verify(label.visible && label.lineCount > 1 && !label.truncated)
            })
          }
        })
      })
    })
  }
  function test_independent_geometry_at_other_bar_positions_data() {
    var cases = []
    for (var width of [412, 1748]) {
      var columns = width === 412 ? [2, 1, 1] : [10, 5, 6]
      cases.push({tag:width + ' px, between', width:width, columns:columns, liveAt:1},
        {tag:width + ' px, below', width:width, columns:columns, liveAt:2},
        {tag:width + ' px, hidden', width:width, columns:columns, liveAt:-1})
    }
    return cases
  }
  function test_independent_geometry_at_other_bar_positions(data) {
    testCase.width = data.width
    view.rows = [
      {name:'Alpha', provider:'claude'}, {name:'Beta', provider:'codex'},
      {name:'Gamma', provider:'grok'}, {name:'Delta', provider:'other'}
    ]
    view.fleetLiveAgents = {total:2, reporting:2, hostsTotal:2, hosts:[
      {host:'Host A', status:'reporting', count:1}, {host:'Host B', status:'reporting', count:1}
    ]}
    var order = view.arrangeItems.slice(1).map(function(item) { return item.id })
    order.splice(data.liveAt === 2 ? order.length : 2, 0, 'live')
    view.arrangement = {order:order, hidden:data.liveAt < 0 ? ['live'] : []}
    verifyGeometry(2, 2, 2, data.columns, data.liveAt, data.tag)
  }
  function test_layout_updates_after_content_and_width_change() {
    testCase.width = 900
    view.rows = [{name:'Agent', category:'other', age:'', limits:[]}]
    var card = agentCard('Agent')
    tryVerify(function() { return card.height === card.contentHeight && view.checkLayout() === 0 })
    var oldHeight = card.height
    view.rows = [{name:'Agent', category:'other', age:'', limits:[{label:'Limit', percent:50}]}]
    tryVerify(function() { return card.height > oldHeight && card.height === card.contentHeight && view.checkLayout() === 0 })
    testCase.width = 350
    tryVerify(function() { return card.width === view.flick.width && view.checkLayout() === 0 })
  }
  function test_check_layout_counts_heading_overlap_and_overflow() {
    view.rows = [{name:'First', provider:'claude'}, {name:'Second', provider:'codex'}]
    var first = agentCard('First'), second = agentCard('Second')
    tryVerify(function() { return first.headingItem.visible && second.headingItem.visible && view.checkLayout() === 0 })
    first.headingItem.x = second.x - first.x
    compare(view.checkLayout(), 1)
    first.headingItem.x += 1
    compare(view.checkLayout(), 2)
    first.headingItem.x = 0
    compare(view.checkLayout(), 0)
  }
  function test_value_card_marks_minimum_and_missing_prices() {
    var totals = findChild(view, 'agents-value-totals-repeater')
    var note = findChild(view, 'agents-value-at-least')
    var card = findChild(view, 'agents-value-card')
    function amount(i) { return findChild(totals.itemAt(i), 'agents-value-total') }
    function missing(i) { return findChild(totals.itemAt(i), 'agents-value-missing') }
    compare(totals.count, 3)
    // Data without the new fields keeps the plain text.
    compare(amount(0).text, '$0.00')
    compare(note.visible, false)
    for (var i = 0; i < 3; i++) compare(missing(i).visible, false)
    var plainHeight = card.height

    var value = valueData(1234, [{host:'host', totals:{today:1234,seven:0,thirty:0}}])
    value.atLeast = {today:true, seven:false, thirty:false}
    value.missing = {today:['alpha','beta','gamma'], seven:['alpha'], thirty:[]}
    view.valueData = value
    compare(amount(0).text, 'at least $1,234')
    compare(amount(1).text, '$0.00')
    compare(note.visible, true)
    compare(note.text, 'At least: long prompts and OpenAI cache writes cost more, and the token data does not show them.')
    compare(note.color, view.mutedInk)
    compare(missing(0).text, 'price missing for alpha, beta and 1 more')
    compare(missing(0).color, view.warning)
    compare(missing(1).text, 'price missing for alpha')
    compare(missing(1).visible, true)
    compare(missing(2).visible, false)
    var rows = findChild(view, 'agents-value-repeater')
    compare(rows.itemAt(0).text, 'Claude  $1,234  /  $0.00  /  $0.00')
    compare(rows.itemAt(2).text, 'host  $1,234  /  $0.00  /  $0.00')
    tryVerify(function() { return card.height > plainHeight && missing(0).y >= amount(0).y + amount(0).height })
    compare(amount(0).mapToItem(card, 0, 0).y, amount(2).mapToItem(card, 0, 0).y)

    testCase.width = 350
    value = valueData(1234, [])
    value.partial = true; value.stale = true
    value.atLeast = {today:true, seven:true, thirty:true}
    var name = 'a-model-with-a-very-long-name-20261201'
    value.missing = {today:[name], seven:[name], thirty:[name]}
    view.valueData = value
    tryVerify(function() {
      for (var j = 0; j < 3; j++) {
        var column = totals.itemAt(j)
        if (column.mapToItem(card, column.width, 0).x > card.width + 0.01 || missing(j).width > column.width + 0.01 || amount(j).width > column.width + 0.01) return false
      }
      return true
    })
    view.valueData = valueData(0, [])
    compare(note.visible, false)
    compare(missing(0).visible, false)
  }
  function test_value_card_shows_real_spend() {
    var line = findChild(view, 'agents-real-spend'), note = findChild(view, 'agents-real-spend-note')
    var card = findChild(view, 'agents-value-card'), plainHeight = card.height, now = Date.now()
    function credit(pool, remaining, minutes) {
      return {pool:pool, status:'ok', reading:{remaining_cents:remaining, total_cents:5000, expires_at:'2099-12-31', observed_at:new Date(now - minutes * 60000).toISOString()}}
    }
    verify(!line.visible); verify(!note.visible)
    view.jevData = Object.assign(jevSample(), {month_usd:2})
    compare(line.text, 'Real API spend: Jev this month $2.00')
    verify(line.visible); verify(!note.visible)
    view.apiCredits = [credit('claude-1', 4000, 5), credit('claude-2', 4500, 130)]
    compare(line.text, 'Real API spend: credits used $15.00 · Jev this month $2.00')
    compare(note.text, 'Credits count from the start of each pool, read 2 h ago.')
    compare(note.color, view.mutedInk)
    verify(note.visible)
    tryVerify(function() { return card.height > plainHeight && note.y >= line.y + line.height && note.mapToItem(card, 0, note.height).y <= card.height })
    view.geminiClock = now + 60 * 60000
    compare(note.text, 'Credits count from the start of each pool, read 3 h ago.')
    view.apiCredits = [credit('claude-1', 4000, 5), {pool:'claude-2', status:'unavailable'}]
    view.jevData = Object.assign(jevSample(), {month_usd:2, scope:'1 OF 2 MACHINES'})
    compare(line.text, 'Real API spend: credits used at least $10.00 · Jev this month at least $2.00')
    view.jevData = null
    compare(line.text, 'Real API spend: credits used at least $10.00')
    view.apiCredits = [{pool:'claude-2', status:'unavailable'}]
    verify(!line.visible); verify(!note.visible)
    tryCompare(card, 'height', plainHeight)
  }
  function test_refresh_preserves_value_rows() {
    view.valueData = valueData(1, [])
    var repeater = findChild(view, "agents-value-repeater")
    compare(repeater.count, 2)
    var row = repeater.itemAt(0)
    var oldText = row.text
    view.valueData = valueData(2, [])
    compare(repeater.itemAt(0), row)
    verify(row.text !== oldText)
    compare(row.modelData.totals.today, 2)
    view.valueData = valueData(2, [{host:"host", totals:{today:1,seven:0,thirty:0}}])
    compare(repeater.count, 3)
    verify(repeater.itemAt(2) !== null)
    view.valueData = valueData(2, [])
    compare(repeater.count, 2)
    verify(repeater.itemAt(0) !== null)
  }
  function test_fleet_bars_and_fallback() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var a = 'claude:id:0123456789abcdef', b = 'claude:id:1111111111111111'
    var rows = [{name:'A', category:'llm', provider:'claude', accountKeys:[a], sharedStatsWith:'B'}, {name:'B', category:'llm', provider:'claude', accountKeys:[b], showLocalStats:true, activity:[{date:'today',count:1}]}]
    var buckets = {}; buckets['2026-11-27T12'] = {}; buckets['2026-11-27T12'][a] = {input:10}; buckets['2026-11-27T12'][b] = {input:20}; buckets['2026-11-27T12']['claude:unknown'] = {input:5}
    view.rows = rows
    view.accountActivity = AccountActivity.build([{host:'Day',local:true,usage:{accounts:buckets,scanned_at:new Date(now).toISOString()}}], rows, now)
    var repeater = findChild(view, 'agents-cards-repeater')
    compare(repeater.count, 2)
    var small = repeater.itemAt(0), large = repeater.itemAt(1)
    compare(findChild(small, 'agents-activity-label').text, 'TOKENS · 2 DAYS (UTC) · THIS MACHINE ONLY')
    var smallBars = findChild(small, 'agents-activity-repeater'), largeBars = findChild(large, 'agents-activity-repeater')
    compare(smallBars.count, 2)
    compare(findChild(smallBars.itemAt(0), 'agents-activity-tooltip').text, '2026-11-27 UTC: 10 tokens')
    verify(findChild(smallBars.itemAt(0), 'agents-activity-bar').height < findChild(largeBars.itemAt(0), 'agents-activity-bar').height)
    view.accountActivity = AccountActivity.build([], [], now)
    compare(findChild(repeater.itemAt(1), 'agents-activity-label').text, 'MESSAGES · 1 DAYS · THIS MACHINE')
  }
  function test_fleet_zero_series_and_empty_activity() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var a = 'claude:id:0123456789abcdef', b = 'claude:id:1111111111111111', x = 'codex:dir:0123456789abcdef'
    var rows = [{name:'A',category:'llm',provider:'claude',accountKeys:[a],showLocalStats:true,activity:[{count:5}]}, {name:'B',category:'llm',provider:'claude',showLocalStats:true,activity:[{count:2}]}, {name:'C',category:'llm',provider:'codex',accountKeys:[x],showLocalStats:true,activity:[]}]
    var accounts = {}; accounts[b] = {input:1}; accounts[x] = {input:2}
    view.rows = rows
    compare(agentCards()[0].modelData, rows[0])
    view.accountActivity = AccountActivity.build([{host:'Day',local:true,usage:{accounts:{'2026-11-28T12':accounts},scanned_at:new Date(now).toISOString()}}], rows, now)
    var repeater = findChild(view, 'agents-cards-repeater')
    compare(findChild(repeater.itemAt(0), 'agents-activity-label').text, 'TOKENS · 1 DAYS (UTC) · THIS MACHINE ONLY')
    compare(findChild(repeater.itemAt(0), 'agents-activity-repeater').count, 1)
    compare(findChild(repeater.itemAt(1), 'agents-activity-label').text, 'MESSAGES · 1 DAYS · THIS MACHINE')
    view.accountActivity = AccountActivity.build([{host:'Day',local:true,usage:{accounts:{},scanned_at:new Date(now).toISOString()}}], rows, now)
    verify(!findChild(repeater.itemAt(0), 'agents-activity-label').visible)
    compare(findChild(repeater.itemAt(0), 'agents-activity-repeater').count, 0)
    view.accountActivity = AccountActivity.build([], [], now)
    compare(findChild(repeater.itemAt(0), 'agents-activity-label').text, 'MESSAGES · 1 DAYS · THIS MACHINE')
    verify(!findChild(agentCard('C'), 'agents-activity-label').visible)
  }
  function test_account_status_and_scope_messages() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var key = 'claude:id:0123456789abcdef'
    var rows = [{name:'A',category:'llm',provider:'claude',accountKeys:[key]}, {name:'B',category:'llm',provider:'claude',accountKeysStatus:'identity-unreadable',showLocalStats:true,activity:[{count:1}]}]
    var accounts = {}; accounts[key] = {input:10}
    view.rows = rows
    view.accountActivity = AccountActivity.build([{host:'Here',local:true,usage:{accounts:{'2026-11-28T12':accounts},accounts_meta:{log:'absent'},scanned_at:new Date(now).toISOString()}},{host:'Away',usage:{days:{}}}],rows,now)
    var repeater = findChild(view, 'agents-cards-repeater')
    compare(findChild(repeater.itemAt(1), 'agents-activity-label').text, 'MESSAGES · 1 DAYS · THIS MACHINE · no account identity')

  }
  function test_provider_axes() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var a = 'claude:id:0123456789abcdef', x = 'codex:dir:0123456789abcdef'
    var rows = [{name:'A',category:'llm',provider:'claude',accountKeys:[a]}, {name:'C',category:'llm',provider:'codex',accountKeys:[x]}]
    var early = {}; early[a] = {input:10}
    var late = {}; late[x] = {input:3}
    view.rows = rows
    view.accountActivity = AccountActivity.build([
      {host:'Here',local:true,usage:{accounts:{'2026-11-23T12':early,'2026-11-27T12':late},accounts_meta:{log:'ok',log_since:'2026-11-25T23:30:00-02:00'},scanned_at:new Date(now).toISOString()}},
      {host:'Unsafe',usage:{accounts:{},accounts_meta:{log:'unsafe'}}},
      {host:'Error',usage:{accounts:{},accounts_meta:{log:'error'}}}
    ],rows,now)
    var repeater = findChild(view, 'agents-cards-repeater')
    compare(findChild(repeater.itemAt(0), 'agents-activity-label').text, 'TOKENS · 6 DAYS (UTC) · ALL MACHINES')
    compare(findChild(agentCard('C'), 'agents-activity-label').text, 'TOKENS · 2 DAYS (UTC) · ALL MACHINES')
    compare(findChild(repeater.itemAt(0), 'agents-activity-repeater').count, 6)
    compare(findChild(agentCard('C'), 'agents-activity-repeater').count, 2)

  }
  function test_fleet_alias() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var key = 'claude:id:0123456789abcdef'
    var rows = [{name:'Z',category:'llm',provider:'claude',accountKeys:[key],showLocalStats:true,activity:[{count:1}]}, {name:'A',category:'llm',provider:'claude',accountKeys:[key]}]
    var accounts = {}; accounts[key] = {input:10}
    for (var i = 1; i <= 5; i++) accounts['claude:id:' + String(i).padStart(16, '0')] = {input:i}
    view.rows = rows
    view.accountActivity = AccountActivity.build([{host:'Day',local:true,usage:{accounts:{'2026-11-28T12':accounts},scanned_at:new Date(now).toISOString()}}], rows, now)
    var repeater = findChild(view, 'agents-cards-repeater'), alias = repeater.itemAt(1)
    compare(findChild(alias, 'agents-same-account').text, 'Same account as A')
    verify(findChild(alias, 'agents-same-account').visible)
    verify(!findChild(alias, 'agents-activity-label').visible)
    compare(view.accountActivity.other.claude.length, 5)
    compare(view.accountActivity.other.claude.map(function(s) { return s.total }).join(','), '5,4,3,2,1')
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_fleet_incomplete_marks() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var a = 'claude:id:0123456789abcdef', b = 'claude:id:1111111111111111'
    var rows = [{name:'A',category:'llm',provider:'claude',accountKeys:[a]}, {name:'B',category:'llm',provider:'claude',accountKeys:[b]}, {name:'Z',category:'llm',provider:'claude',accountKeys:[a]}, {name:'Fallback',category:'llm',provider:'claude',showLocalStats:true,activity:[{count:1}]}]
    var accounts = {}; accounts[a] = {input:10}; accounts[b] = {input:20}
    var buckets = {'2026-11-28T12':accounts}
    view.rows = rows
    view.accountActivity = AccountActivity.build([{host:'Day',local:true,usage:{accounts:buckets,partial:true}}],rows,now)
    var repeater = findChild(view, 'agents-cards-repeater')
    var fleet = 0, alias = 0, fallback = 0
    for (var i = 0; i < repeater.count; i++) {
      var card = repeater.itemAt(i), mark = findChild(card, 'agents-account-incomplete')
      if (card.fleetAlias) { alias++; verify(!mark.visible) }
      else if (!card.hasFleet) { fallback++; verify(!mark.visible) }
      else { fleet++; verify(mark.visible); compare(mark.text, 'incomplete: Day') }
    }
    compare(fleet, 2); compare(alias, 1); compare(fallback, 1)
    view.accountActivity = AccountActivity.build([{host:'Day',local:true,usage:{accounts:buckets}}],rows,now)
    for (var j = 0; j < repeater.count; j++) verify(!findChild(repeater.itemAt(j), 'agents-account-incomplete').visible)
    view.accountActivity = AccountActivity.build([{host:'A',usage:{accounts:buckets,partial:true}},{host:'B',usage:{partial:true}},{host:'C',usage:{partial:true}},{host:'D',usage:{partial:true}}],rows,now)
    for (var k = 0; k < repeater.count; k++) {
      var next = repeater.itemAt(k), nextMark = findChild(next, 'agents-account-incomplete')
      if (next.showActivity && next.hasFleet) { verify(nextMark.visible); compare(nextMark.text, 'incomplete: A, B, C, D') }
      else verify(!nextMark.visible)
    }
  }
  function test_incomplete_wraps_all_hosts() {
    testCase.width = 350
    var now = Date.parse('2026-11-28T12:00:00Z')
    var key = 'claude:id:0123456789abcdef'
    var rows = [{name:'A',category:'llm',provider:'claude',accountKeys:[key]}]
    view.rows = rows
    view.accountActivity = AccountActivity.build([{host:'Short',usage:{partial:true}}],rows,now)
    var card = findChild(view, 'agents-cards-repeater').itemAt(0)
    var mark = findChild(card, 'agents-account-incomplete')
    tryVerify(function() { return mark.visible && mark.width > 0 && mark.lineCount === 1 })
    var oneLineHeight = mark.implicitHeight
    var hosts = ['A-very-long-machine-name-for-the-first-host', 'Another-very-long-machine-name-for-the-second-host', 'Third-long-machine-name-for-the-last-host']
    view.accountActivity = AccountActivity.build(hosts.map(function(host) { return {host:host,usage:{partial:true}} }),rows,now)
    tryVerify(function() { return mark.lineCount > 1 && mark.implicitHeight > oneLineHeight && view.checkLayout() === 0 })
    compare(mark.text, 'incomplete: ' + hosts.join(', '))
    for (var i = 0; i < hosts.length; i++) verify(mark.text.indexOf(hosts[i]) >= 0)
  }
  function test_incomplete_without_bars() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var key = 'claude:id:0123456789abcdef'
    var rows = [{name:'A',category:'llm',provider:'claude',accountKeys:[key]}, {name:'Z',category:'llm',provider:'claude',accountKeys:[key]}, {name:'Fallback',category:'llm',provider:'claude'}]
    var accounts = {}; accounts[key] = {input:-1}
    view.rows = rows
    view.accountActivity = AccountActivity.build([{host:'Day',local:true,usage:{accounts:{'2026-11-28T12':accounts}}}],rows,now)
    var repeater = findChild(view, 'agents-cards-repeater'), owners = 0, aliases = 0, fallback = 0
    for (var i = 0; i < repeater.count; i++) {
      var card = repeater.itemAt(i), mark = findChild(card, 'agents-account-incomplete')
      verify(!card.showActivity)
      compare(findChild(card, 'agents-activity-repeater').count, 0)
      if (card.fleetAlias) { aliases++; verify(!mark.visible) }
      else if (!card.fleetEligible) { fallback++; verify(!mark.visible) }
      else { owners++; verify(mark.visible); compare(mark.text, 'incomplete: Day') }
    }
    compare(owners, 1); compare(aliases, 1); compare(fallback, 1)
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_incomplete_without_accounts_map() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var key = 'claude:id:0123456789abcdef'
    var rows = [{name:'A',category:'llm',provider:'claude',accountKeys:[key],showLocalStats:true,activity:[{count:2}]}, {name:'Z',category:'llm',provider:'claude',accountKeys:[key]}, {name:'Fallback',category:'llm',provider:'claude',showLocalStats:true,activity:[{count:1}]}]
    view.rows = rows
    var repeater = findChild(view, 'agents-cards-repeater')
    function check(expected, localBars) {
      var owners = 0, aliases = 0, fallback = 0
      for (var i = 0; i < repeater.count; i++) {
        var card = repeater.itemAt(i), mark = findChild(card, 'agents-account-incomplete')
        if (card.fleetAlias) { aliases++; verify(!mark.visible) }
        else if (!card.modelData.accountKeys) { fallback++; verify(!mark.visible) }
        else {
          owners++; compare(mark.visible, !!expected)
          if (expected) compare(mark.text, 'incomplete: ' + expected)
          if (localBars) { verify(card.showActivity); compare(findChild(card, 'agents-activity-label').text, 'MESSAGES · 1 DAYS · THIS MACHINE') }
        }
      }
      compare(owners, 1); compare(aliases, 1); compare(fallback, 1)
    }
    view.accountActivity = AccountActivity.build([{host:'Partial',local:true,usage:{partial:true,reason:'lock unavailable'}}],rows,now)
    check('Partial', true)
    view.accountActivity = AccountActivity.build([{host:'Truncated',local:true,usage:{accounts_meta:{truncated:true}}}],rows,now)
    check('Truncated', true)
    var accounts = {}; accounts[key] = {input:10}
    view.accountActivity = AccountActivity.build([{host:'Partial',usage:{partial:true}},{host:'Clean',usage:{accounts:{'2026-11-28T12':accounts}}}],rows,now)
    check('Partial', false)
    view.accountActivity = AccountActivity.build([{host:'Partial',usage:{accounts:{}}},{host:'Clean',usage:{accounts:{'2026-11-28T12':accounts}}}],rows,now)
    check('', false)
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_incomplete_with_empty_provider_axis() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var a = 'claude:id:0123456789abcdef', x = 'codex:dir:0123456789abcdef'
    var rows = [{name:'Claude',category:'llm',provider:'claude',accountKeys:[a]}, {name:'Codex',category:'llm',provider:'codex',accountKeys:[x]}]
    var accounts = {}; accounts[a] = {input:10}
    view.rows = rows
    view.accountActivity = AccountActivity.build([{host:'Day',local:true,usage:{accounts:{'2026-11-28T12':accounts},partial:true}}],rows,now)
    compare(view.accountActivity.providerDates.codex.length, 0)
    var cards = agentCards(), seen = 0
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i], mark = findChild(card, 'agents-account-incomplete')
      verify(mark.visible); compare(mark.text, 'incomplete: Day')
      if (card.modelData.provider === 'codex') { seen++; verify(!card.showActivity); compare(findChild(card, 'agents-activity-repeater').count, 0) }
      else verify(card.showActivity)
    }
    compare(seen, 1)
    tryVerify(function() { return view.checkLayout() === 0 })
  }
  function test_no_all_accounts_delegates() {
    var now = Date.parse('2026-11-28T12:00:00Z')
    var a = 'claude:id:0123456789abcdef', x = 'codex:dir:0123456789abcdef'
    var rows = [{name:'Claude',category:'llm',provider:'claude',accountKeys:[a]}, {name:'Codex',category:'llm',provider:'codex',accountKeys:[x]}]
    var accounts = {}; accounts[a] = {input:10}; accounts[x] = {input:20}
    view.rows = rows
    view.accountActivity = AccountActivity.build([{host:'Here',local:true,usage:{accounts:{'2026-11-28T12':accounts}}},{host:'Away',usage:{accounts:{}}}],rows,now)
    var cards = agentCards()
    compare(cards.length, rows.length)
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i]
      verify(card.modelData.name.toLowerCase().indexOf('all accounts') < 0)
      compare(card.objectName, 'agents-card')
      var absent = ['agents-fleet-summary','agents-fleet-footer','agents-codex-scope','agents-account-partial']
      for (var j = 0; j < absent.length; j++) verify(findChild(card, absent[j]) === null)
    }
    verify(findChild(view, 'agents-fleet-summary') === null)
  }
  function test_missing_arrays_and_removing_delegates() {
    var value = valueData(1, [])
    value.unpriced = ['unknown']
    value.unpricedTokens = {unknown: 12}
    view.valueData = value
    var unpriced = findChild(view, 'agents-unpriced-repeater')
    compare(unpriced.count, 1)
    value = valueData(1, [])
    delete value.unpriced
    delete value.unpricedTokens
    view.valueData = value
    compare(unpriced.count, 0)

    view.rows = [{name:'Agent', category:'other', age:'', limits:[{label:'Limit', percent:50, reset:''}], models:[{name:'Model', total:1}], activity:[{date:'today', count:2}]}]
    var cards = findChild(view, 'agents-cards-repeater')
    compare(cards.count, 1)
    var card = cards.itemAt(0)
    var limits = findChild(card, 'agents-limits-repeater')
    var models = findChild(card, 'agents-models-repeater')
    compare(limits.count, 1)
    compare(models.count, 1)
    view.rows = [{name:'Agent', category:'other', age:''}]
    compare(limits.count, 0)
    compare(models.count, 0)
    view.rows = []
    compare(agentCards().length, 0)
  }
  function test_same_count_refresh_updates_visible_values() {
    function row(percent, modelTotal, activityCount) {
      return {name:'Agent', category:'other', age:'', showLocalStats:true,
              limits:[{label:'Limit', percent:percent}],
              models:[{name:'Model', total:modelTotal}],
              activity:[{date:'today', count:activityCount}, {date:'yesterday', count:10}]}
    }
    view.rows = [row(25, 1, 2)]
    var card = agentCard('Agent')
    var limits = findChild(card, 'agents-limits-repeater')
    var models = findChild(card, 'agents-models-repeater')
    var activity = findChild(card, 'agents-activity-repeater')
    var percent = findChild(limits.itemAt(0), 'agents-limit-percent')
    var model = models.itemAt(0)
    var bar = findChild(activity.itemAt(0), 'agents-activity-bar')
    compare(percent.text, '25%')
    compare(model.text, 'Model  1 total')
    compare(bar.height, 5)
    view.rows = [row(75, 3, 6)]
    compare(findChild(view, 'agents-cards-repeater').itemAt(0), card)
    compare(limits.count, 1)
    compare(models.count, 1)
    compare(activity.count, 2)
    compare(percent.text, '75%')
    compare(model.text, 'Model  3 total')
    compare(bar.height, 15)
    view.rows = [row(undefined, 3, 6)]
    compare(percent.text, '—')
  }
  function test_normalized_limits_show_matching_text_and_meter() {
    // Values match the records emitted by agents_usage.py for helper fractions.
    var record = {name:'Agent', limits:[{label:'Session', percent:29},
                                       {title:'Fable Weekly', percent:80}]}
    view.rows = [Agents.parse(JSON.stringify(record), 'agent', Date.now())]
    var card = findChild(view, 'agents-cards-repeater').itemAt(0)
    var limits = findChild(card, 'agents-limits-repeater')
    compare(limits.count, 2)
    compare(findChild(limits.itemAt(0), 'agents-limit-percent').text, '≈29% · old')
    compare(findChild(limits.itemAt(0), 'agents-limit-meter').shown, 0.29)
    compare(findChild(limits.itemAt(1), 'agents-limit-percent').text, 'Warning · ≈80% · old')
    compare(findChild(limits.itemAt(1), 'agents-limit-meter').shown, 0.8)
    compare(findChild(limits.itemAt(1), 'agents-limit-title').text, 'Fable Weekly')
    record.limits = [{percent:null}, {percent:true}, {percent:false}, {}, {}, {}]
    card = null
    limits = null
    view.rows = [Agents.parse(JSON.stringify(record), 'agent', Date.now())]
    tryVerify(function() {
      var cards = findChild(view, 'agents-cards-repeater')
      var currentCard = cards && cards.itemAt(0)
      var currentLimits = currentCard && findChild(currentCard, 'agents-limits-repeater')
      return currentLimits && currentLimits.count === 6 && currentLimits.itemAt(5)
    })
    card = findChild(view, 'agents-cards-repeater').itemAt(0)
    limits = findChild(card, 'agents-limits-repeater')
    compare(limits.count, 6)
    for (var i = 0; i < limits.count; i++)
      compare(findChild(limits.itemAt(i), 'agents-limit-percent').text, '—')
  }
  function test_claude_and_codex_limit_meters_still_show_percent_used() {
    var now = Date.now()
    var names = ['Claude', 'Codex']
    view.rows = names.map(function(name) {
      var provider = name.toLowerCase()
      var record = {id:provider, name:name, provider:provider, limitsFetchedAt:now, limits:[{label:'Weekly', percent:85}]}
      return Agents.parse(JSON.stringify(record), provider, now)
    })
    for (var name of names) {
      var card = agentCard(name)
      compare(findChild(card, 'agents-limit-percent').text, 'Warning · 85%')
      var meter = findChild(card, 'agents-limit-meter')
      compare(meter.shown, 0.85)
      compare(meter.fill, view.warning)
    }
  }
  function test_forecast_line_preserves_card_height() {
    var now = Date.now()
    var parsed = Agents.parse(JSON.stringify({updatedAt:new Date(now).toISOString(), limits:[{label:'Weekly', percent:40, resetsAt:new Date(now + 120 * 3600000).toISOString(), history:[[now / 1000 - 10800, 20], [now / 1000, 26]]}]}), 'unit', now)
    compare(parsed.limits[0].forecast.kind, 'full')
    for (var style = 0; style < 2; style++) {
      view.cyberStyle = style ? {hudFrames:true, displayFont:false, windowActive:false, dataAnimations:false, segmentedMeters:false, neonGlow:false} : null
      function row(forecast) {
        return {name:'Agent', category:'llm', age:'', showLocalStats:false,
                limits:[{label:'Weekly', percent:40, reset:'resets in 25 h 6 min', forecast:forecast}]}
      }
      view.rows = [row(null)]
      var card = findChild(view, 'agents-cards-repeater').itemAt(0)
      tryVerify(function() { return card.height > 0 })
      var height = card.contentHeight
      tryCompare(card, 'height', height)
      view.rows = [row({text:'at this pace full Thu 14:00', warn:true})]
      var line = findChild(card, 'agents-limit-forecast')
      compare(line.text, 'at this pace full Thu 14:00')
      compare(line.color, view.warning)
      compare(card.contentHeight, height)
      tryCompare(card, 'height', height)
      view.rows = [row({text:'on pace for ~60%', warn:false})]
      compare(line.text, 'on pace for ~60%')
      compare(line.color, view.mutedInk)
      compare(card.contentHeight, height)
      tryCompare(card, 'height', height)
      compare(findChild(card, 'agents-limit-reset').text, 'resets in 25 h 6 min')
      var longReset = row({text:'on pace for ~60%', warn:false})
      longReset.limits[0].reset = 'resets in an exceptionally long amount of time'
      view.rows = [longReset]
      var reset = findChild(card, 'agents-limit-reset')
      tryVerify(function() { return reset.width > 0 && line.width > 0 })
      tryVerify(function() { return Math.abs(line.width - line.implicitWidth) < 1 })
    }
  }

  function test_forecast_stacks_when_the_reset_needs_the_full_row() {
    testCase.width = 350
    var limit = {label:'Weekly', percent:40, reset:'resets in an exceptionally long amount of time'}
    view.rows = [{name:'Agent', category:'llm', age:'', showLocalStats:false, limits:[limit]}]
    var card = findChild(view, 'agents-cards-repeater').itemAt(0)
    var reset = findChild(card, 'agents-limit-reset')
    var line = findChild(card, 'agents-limit-forecast')
    tryVerify(function() { return reset.width > 0 && Math.abs(reset.width - reset.parent.width) < 1 })
    view.rows = [{name:'Agent', category:'llm', age:'', showLocalStats:false, limits:[{label:'Weekly', percent:40, reset:limit.reset, forecast:{text:'at this pace full Thu 14:00', warn:true}}]}]
    tryVerify(function() { return line.visible && line.y >= reset.y + reset.height && reset.width >= reset.implicitWidth })
    verify(!line.truncated)
    verify(line.text.endsWith('Thu 14:00'))
    view.rows = [{name:'Agent', category:'llm', age:'', showLocalStats:false, limits:[{label:'Weekly', percent:40, reset:limit.reset, forecast:{text:'forecast '.repeat(100), warn:true}}]}]
    tryVerify(function() { return line.lineCount > 1 && !line.truncated && reset.width >= reset.implicitWidth })
  }

  function test_fold_notes_keep_rows_and_wrap_without_overlaps() {
    var now = Date.parse('2026-12-09T12:00:00Z')
    var reset = '2026-12-10T02:29:33.909000+00:00'
    function record(id, name, percent, fetched, extra) {
      var source = {id:id, name:name, updatedAt:new Date(now).toISOString(), limitsFetchedAt:fetched,
        hasLocalStats:false, limits:[{label:'Weekly', percent:percent, resetsAt:reset}]}
      return Agents.parse(JSON.stringify(Object.assign(source, extra || {})), id, now)
    }
    var build = record('cursor', 'Cursor', 30.9, now-57000, {limits:[{label:'Included total',percent:30.9,resetsAt:reset},{label:'Auto models',percent:30.9,resetsAt:reset}]})
    var bot = record('grokbot', 'Grok Bot', 30, now-60000)
    var old = record('grok', 'Grok', 26, now-3.3*86400000, {limitsStale:true})
    var longName = record('extra', 'Grok reporter with a long descriptive name that wraps inside the card', 30.9, now-59000)
    view.rows = [build, bot, old, longName]
    var card = agentCard('Grok Build')
    compare(card.modelData.name, 'Grok Build')
    compare(card.rowIndex, 0)
    compare(card.limits.length, 2)
    var buildLimits = findChild(card, 'agents-limits-repeater')
    compare(findChild(buildLimits.itemAt(0), 'agents-limit-percent').text, '31%')
    compare(findChild(buildLimits.itemAt(1), 'agents-limit-percent').text, '31%')
    var note = findChild(card, 'agents-meter-reports')
    verify(note.visible)
    verify(note.text.indexOf('Grok Bot (30%)') >= 0)
    verify(note.text.indexOf('Grok (last reading 3 d ago)') < 0)
    verify(note.text.indexOf('Cursor') < 0)
    var originalCards = findChild(view, 'agents-cards-repeater')
    compare(originalCards.count, 2)
    var oldCard = agentCard('Grok')
    compare(oldCard.modelData.name, 'Grok')
    compare(findChild(oldCard, 'agents-meter-age').text, 'Last reading 3 d ago on this machine')
    compare(findChild(oldCard, 'agents-limit-percent').text, '≈26% · old')
    compare(findChild(oldCard, 'agents-limit-meter').opacity, 0.4)
    verify(!findChild(oldCard, 'agents-limit-forecast').visible)
    compare(oldCard.limits[0].level, '')
    for (var widthIndex = 0; widthIndex < 3; widthIndex++) {
      testCase.width = [350, 900, 1600][widthIndex]
      tryVerify(function() { return card.height === card.contentHeight && view.checkLayout() === 0 })
      verify(note.width <= card.width - 24)
    }
    testCase.width = 350
    tryVerify(function() { return note.lineCount > 1 && view.checkLayout() === 0 })
    var local = record('grok', 'Grok', 30, now-60000, {todayPrompts:3, todayTotalTokens:150,
      limits:[{label:'Daily',percent:30,resetsAt:reset},{label:'Monthly',percent:30,resetsAt:reset}]})
    var wideBuild = record('cursor', 'Cursor', 30.9, now-57000, {limits:[{label:'Included total',percent:30.9,resetsAt:reset},{label:'Auto models',percent:30.9,resetsAt:reset},{label:'Third',percent:30.9,resetsAt:reset}]})
    view.rows = [wideBuild, bot, local]
    var cards = findChild(view, 'agents-cards-repeater')
    compare(cards.count, 2)
    var retained = agentCard('Grok')
    compare(retained.rowIndex, 2)
    compare(retained.limits.length, 0)
    compare(findChild(retained, 'agents-meter-folded').text, 'Daily, Monthly: same meter as Grok Build (shown there)')
    verify(findChild(retained, 'agents-meter-folded').visible)
    tryVerify(function() { return view.checkLayout() === 0 })
  }

  function test_shared_stats_link_uses_owner_display_name() {
    var now = Date.now()
    var owner = Agents.parse(JSON.stringify({id:'cursor', name:'Cursor', todayPrompts:1}), 'cursor', now)
    var shared = Agents.parse(JSON.stringify({id:'grokbot', name:'Grok Bot', sharedStatsWith:'Cursor', todayPrompts:2}), 'grokbot', now)
    view.rows = [owner, shared]
    var cards = findChild(view, 'agents-cards-repeater')
    compare(cards.count, 2)
    var card = agentCard('Grok Bot')
    compare(card.modelData.name, 'Grok Bot')
    compare(findChild(card, 'agents-shared-stats').text, 'Local stats shared with Grok Build')
    view.rows = Agents.visible([owner, shared], false)
    compare(findChild(agentCard('Grok Bot'), 'agents-shared-stats').text, 'Local stats shared with Grok Build')
    tryVerify(function() { return view.checkLayout() === 0 })
  }

  function test_fetch_time_strict_grammar_in_real_js() {
    var now = Date.parse('2026-12-09T12:00:00Z')
    var cases = [
      ['2026-01-01T00:00:00.123456+00:00', 1767225600123],
      ['2026-01-01T00:00:00.123Z', 1767225600123],
      ['2026-01-01T00:00:00Z', 1767225600000],
      ['2026-01-01T24:00:00Z', null],
      ['2026-02-30T00:00:00Z', null],
      ['2026-01-01t00:00:00z', null],
      ['2026-01-01T00:00:00+0200', null],
      ['2026-01-01T00:00:00', null]
    ]
    var extra = [
      ['2024-02-29T03:04:05.123456789+02:30', Date.UTC(2024, 1, 29, 0, 34, 5, 123)],
      ['2026-01-01T00:00:00-03:30', Date.UTC(2026, 0, 1, 3, 30)],
      ['2026-02-29T00:00:00Z', null], ['2026-04-31T12:00:00Z', null],
      ['2026-01-01T00:00Z', null], ['2026-01-01T00:00:00.1234567890Z', null],
      ['2026-01-01T00:00:00+24:00', null], ['2026-01-01T00:00:00+01:60', null],
      ['2026-01-01T00:00:00Z\n', null]
    ]
    cases.concat(extra).forEach(function(fixture) {
      var source = {id:'grok', name:'Grok', limits:[{percent:96}], limitsFetchedAt:fixture[0]}
      compare(Agents.parse(JSON.stringify(source), 'grok', now).meterAt, fixture[1], fixture[0])
    })
  }

  function test_fallback_meter_time_uses_card_date_parser() {
    var now = Date.parse('2026-12-09T12:00:00Z')
    var values = ['2026-12-09T11:58:30.123456+00:00', '2026-12-09T11:58:30Z',
      '2026-12-09T11:58:30', '2026-12-09t11:58:30z', '2026-02-30T00:00:00Z',
      new Date(now + 1000).toISOString(), 'bad', null]
    values.forEach(function(value) {
      var source = {id:'grok', name:'Grok', updatedAt:value, limits:[{percent:96}]}
      var parsed = Date.parse(value)
      var expected = isFinite(parsed) ? Math.min(parsed, now) : null
      var card = Agents.parse(JSON.stringify(source), 'grok', now)
      compare(card.meterAt, expected, String(value))
      compare(card.age, Agents.age(value, now).text, String(value))
      compare(card.meterAge === 'age unknown', expected === null, String(value))
      if (expected !== null && now - expected <= 7200000) compare(card.meterStale, false)
    })
    var futureData = {updatedAt:new Date(now + 3600000).toISOString(),
      limits:[{label:'Weekly', percent:96, resetsAt:'2026-12-10T02:29:33Z',
        history:[[now / 1000 - 4 * 3600, 80], [now / 1000, 96]]}]}
    var future = Agents.parse(JSON.stringify(futureData), 'grok', now)
    futureData.updatedAt = new Date(now).toISOString()
    var current = Agents.parse(JSON.stringify(futureData), 'grok', now)
    compare(future.age, 'Updated just now')
    compare(future.stale, false)
    compare(future.meterAt, now)
    compare(future.meterAge, '0 min')
    compare(future.meterStale, false)
    compare(future.limits[0].level, 'Critical')
    compare(future.limits[0].forecast.kind, 'full')
    compare(JSON.stringify(future.limits[0].forecast), JSON.stringify(current.limits[0].forecast))
    var recent = Agents.parse(JSON.stringify({updatedAt:new Date(now - 60000).toISOString(), limits:[{percent:96}]}), 'grok', now)
    compare(recent.age, 'Updated 1 min ago')
    compare(recent.meterAt, now - 60000)
    compare(recent.meterStale, false)
    var stale = Agents.parse(JSON.stringify({updatedAt:new Date(now).toISOString(), limitsStale:true, limits:[{percent:96}]}), 'grok', now)
    compare(stale.meterAt, null)
    compare(stale.meterAge, 'age unknown')
  }

  function test_fold_keeps_shared_stats_partner_visible() {
    var now = Date.parse('2026-12-09T12:00:00Z')
    var reset = '2026-12-10T02:29:33Z'
    function record(data) { return Agents.parse(JSON.stringify(data), data.id, now) }
    var owner = record({id:'cursor', name:'Cursor', limitsFetchedAt:now-2000, limits:[{label:'Weekly',percent:30,resetsAt:reset}]})
    var reporter = record({id:'grokbot', name:'Grok Bot', limitsFetchedAt:now, limits:[{label:'Weekly',percent:30,resetsAt:reset}]})
    var consumer = record({id:'grokconsumer', name:'Grok Consumer', todayPrompts:1, sharedStatsWith:'Cursor'})
    view.rows = Agents.visible([owner, reporter, consumer], false)
    compare(agentCards().length, 2)
    var shared = agentCard('Grok Consumer'), partner = agentCard('Grok Build')
    verify(partner !== null)
    compare(partner.limits.length, 1)
    compare(findChild(partner, 'agents-meter-reports').text, 'Same meter also reported by Grok Bot (30%)')
    verify(shared !== null)
    compare(findChild(shared, 'agents-shared-stats').text, 'Local stats shared with Grok Build')
    tryVerify(function() { return view.checkLayout() === 0 })
  }

  function test_meter_age_and_live_provider_label() {
    var now = Date.parse('2026-12-09T12:00:00Z')
    var data = {id:'grok', name:'Grok', updatedAt:new Date(now).toISOString(), limitsStale:true,
      limitsFetchedAt:now-3.3*86400000, limits:[{label:'Weekly',percent:96,resetsAt:'2026-12-10T02:29:33Z'}]}
    view.rows = [Agents.parse(JSON.stringify(data), 'grok', now)]
    var card = findChild(view, 'agents-cards-repeater').itemAt(0)
    compare(findChild(card, 'agents-meter-age').text, 'Last reading 3 d ago on this machine')
    compare(findChild(card, 'agents-limit-percent').text, 'Critical · ≈96% · old')
    compare(findChild(card, 'agents-limit-meter').opacity, 0.4)
    compare(findChild(card, 'agents-limit-meter').fill, view.mutedInk)
    compare(findChild(card, 'agents-limit-meter').critical, false)
    verify(!findChild(card, 'agents-limit-forecast').visible)
    data.limitsStale = false
    data.limitsFetchedAt = 0
    view.rows = [Agents.parse(JSON.stringify(data), 'grok', now)]
    compare(findChild(card, 'agents-meter-age').text, 'Last reading on this machine: age unknown')
    compare(findChild(card, 'agents-limit-percent').text, 'Critical · ≈96% · old')
    compare(findChild(card, 'agents-limit-meter').fill, view.mutedInk)
    compare(findChild(card, 'agents-limit-meter').critical, false)
    verify(!findChild(card, 'agents-limit-forecast').visible)
    data.meterSource = 'Phone'
    data.limitsFetchedAt = now - 3.3 * 86400000
    view.rows = [Agents.parse(JSON.stringify(data), 'grok', now)]
    compare(findChild(card, 'agents-meter-age').text, 'Last reading 3 d ago on Phone')
    data.limitsFetchedAt = 0
    view.rows = [Agents.parse(JSON.stringify(data), 'grok', now)]
    compare(findChild(card, 'agents-meter-age').text, 'Last reading on Phone: age unknown')
    data.limits[0].percent = 80
    view.rows = [Agents.parse(JSON.stringify(data), 'grok', now)]
    compare(findChild(card, 'agents-limit-percent').text, 'Warning · ≈80% · old')
    compare(findChild(card, 'agents-limit-meter').fill, view.mutedInk)
    compare(findChild(card, 'agents-limit-meter').critical, false)
    data.limitsFetchedAt = now
    view.rows = [Agents.parse(JSON.stringify(data), 'grok', now)]
    compare(findChild(card, 'agents-limit-percent').text, 'Warning · 80%')
    compare(findChild(card, 'agents-limit-meter').fill, view.warning)
    compare(findChild(card, 'agents-limit-meter').critical, false)
    data.limits[0].percent = 96
    view.rows = [Agents.parse(JSON.stringify(data), 'grok', now)]
    compare(findChild(card, 'agents-limit-percent').text, 'Critical · 96%')
    compare(findChild(card, 'agents-limit-meter').fill, view.critical)
    compare(findChild(card, 'agents-limit-meter').critical, true)
    data.limits[0].resetsAt = '2026-12-09T11:00:00Z'
    view.rows = [Agents.parse(JSON.stringify(data), 'grok', now)]
    compare(findChild(card, 'agents-limit-percent').text, '—')
    compare(findChild(card, 'agents-limit-reset').text, 'window ended')
    view.fleetLiveAgents = LiveAgents.summarize([{host:'local',local:true,receivedMs:now,live:{supported:true,sessions:[{provider:'cursor-agent'}]}}], [], now)
    compare(findChild(view, 'agents-live-host-providers').text.replace(/\u00a0/g, ' '), 'Grok Build 1')
    view.toggleHost('local')
    var session = findChild(view, 'agents-live-session')
    verify(session.text.indexOf('Grok Build · Grok Build (no account)') === 0)
    tryVerify(function() { return view.checkLayout() === 0 })
  }

}
