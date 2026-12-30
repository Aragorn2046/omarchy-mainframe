import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { scrollTarget, keyHelp } = require('../lib/navigation.js');
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('scroll targets move by line, page or endpoint and clamp to content', () => {
  const targets = {'line-down': 248, 'line-up': 152, 'page-down': 352, 'page-up': 48, top: 0, bottom: 800};
  for (const [kind, expected] of Object.entries(targets)) {
    assert.equal(scrollTarget(200, 1000, 200, kind), expected, kind);
    assert.ok(scrollTarget(-1000, 1000, 200, kind) >= 0, kind);
    assert.ok(scrollTarget(2000, 1000, 200, kind) <= 800, kind);
    assert.equal(scrollTarget(100, 100, 200, kind), 0, kind);
  }
  assert.equal(scrollTarget(0, 1000, 200, 'line-up'), 0);
  assert.equal(scrollTarget(800, 1000, 200, 'line-down'), 800);
  assert.equal(scrollTarget(0, 1000, 200, 'page-up'), 0);
  assert.equal(scrollTarget(800, 1000, 200, 'page-down'), 800);
  assert.equal(scrollTarget(100, 1000, 40, 'page-down'), 120);
  assert.equal(scrollTarget(100, 1000, 40, 'line-down'), 120);
  assert.equal(scrollTarget(100, 1000, 40, 'line-up'), 80);
  assert.equal(scrollTarget(100, 1000, 60, 'page-down'), 130);
});

test('README Keys table matches the help data', () => {
  const table = read('../../README.md').split('## Keys\n')[1].split('\n## ')[0];
  for (const {keys, action} of keyHelp) {
    const row = table.split('\n').find(line => line.includes('`' + keys[0] + '`'));
    assert.ok(row, keys[0]);
    for (const key of keys) assert.ok(row.includes('`' + key + '`'), key);
    assert.ok(row.includes(action), action);
  }
});

// Count nested braces while ignoring strings and comments in QML/JavaScript.
function shortcutBlocks(source) {
  const blocks = [];
  const startPattern = /\bShortcut\s*\{/g;
  let match;
  while ((match = startPattern.exec(source))) {
    const start = startPattern.lastIndex;
    let depth = 1, quote = '', lineComment = false, blockComment = false;
    let i = start;
    for (; i < source.length && depth; i++) {
      const c = source[i], next = source[i + 1];
      if (lineComment) { if (c === '\n') lineComment = false; continue; }
      if (blockComment) { if (c === '*' && next === '/') { blockComment = false; i++; } continue; }
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
      if (c === '"' || c === "'" || c === '`') quote = c;
      else if (c === '/' && next === '/') { lineComment = true; i++; }
      else if (c === '/' && next === '*') { blockComment = true; i++; }
      else if (c === '{') depth++;
      else if (c === '}') depth--;
    }
    assert.equal(depth, 0, 'unclosed Shortcut');
    blocks.push(source.slice(start, i - 1));
    startPattern.lastIndex = i;
  }
  return blocks;
}

function sequences(block) {
  const list = block.match(/sequences:\s*(?:shell\.appExiting\s*\?\s*\[\]\s*:\s*)?\[([^\]]*)\]/);
  assert.ok(list, 'Shortcut must declare sequences');
  return [...list[1].matchAll(/"([^"]+)"/g)].map(match => match[1]);
}

test('help keys are bound once and shortcuts respect repeat and focus guards', () => {
  const shortcuts = shortcutBlocks(read('../shell.qml'));
  const scrollKeys = new Set(['Down', 'j', 'Up', 'k', 'PgDown', 'Space', 'PgUp', 'Shift+Space', 'Home', 'g', 'End', 'Shift+G']);
  const closeSettings = new Set(['Escape', 'Ctrl+,']);
  const helpKeys = new Set(['?', 'F1', 'Escape']);
  for (const {keys} of keyHelp) {
    for (const helpKey of keys) {
      const key = helpKey === 'G' ? 'Shift+G' : helpKey;
      const matches = shortcuts.filter(block => sequences(block).includes(key));
      assert.equal(matches.length, 1, key);
    }
  }
  for (const block of shortcuts) {
    const keys = sequences(block);
    const enabled = block.match(/enabled:\s*([^;\n]+)/)?.[1] || '';
    if (keys.length === 1 && closeSettings.has(keys[0])) assert.doesNotMatch(block, /textFieldFocused/, keys.join(', '));
    else assert.match(enabled, /!shell\.textFieldFocused\(\)/, keys.join(', '));
    if (!keys.some(key => closeSettings.has(key))) assert.match(enabled, /!shell\.settingsOpen/, keys.join(', '));
    if (!keys.some(key => scrollKeys.has(key) || helpKeys.has(key))) assert.match(enabled, /!shell\.helpOpen/, keys.join(', '));
    if (!keys.some(key => scrollKeys.has(key))) assert.match(block, /autoRepeat:\s*false/, keys.join(', '));
    else assert.doesNotMatch(block, /autoRepeat:\s*false/, keys.join(', '));
  }
});

function qmlFunction(source, name) {
  const match = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{').exec(source);
  assert.ok(match, name);
  let depth = 1, end = match.index + match[0].length;
  while (depth && end < source.length) {
    if (source[end] === '{') depth++;
    if (source[end] === '}') depth--;
    end++;
  }
  assert.equal(depth, 0, name);
  return source.slice(match.index, end);
}

test('storage selection tracks the first fully visible row and content coordinates', () => {
  const source = read('../StorageView.qml');
  const list = { visible: true, contentY: 0, contentHeight: 250, height: 80, contentItem: {} };
  const rows = [0, 1, 2, 3].map(i => ({
    height: 36,
    mapToItem(item) { assert.equal(item, list.contentItem); return {y: 50 + i * 37}; }
  }));
  const rowRepeater = {itemAt(index) { return rows[index]; }};
  const state = {currentRow: 0, keyboardSelection: false};
  const run = new Function('list', 'rows', 'rowRepeater', 'state', `
    with (state) { ${qmlFunction(source, 'moveRow')}\n${qmlFunction(source, 'selectAfterScroll')}
      return {moveRow, selectAfterScroll}; }
  `)(list, rows, rowRepeater, state);
  run.moveRow(1);
  assert.equal(state.currentRow, 0);
  assert.equal(list.contentY, 6);
  assert.equal(state.keyboardSelection, true);
  run.moveRow(1);
  assert.equal(state.currentRow, 1);
  assert.equal(list.contentY, 43);
  assert.equal(state.keyboardSelection, true);
  list.contentY = 70;
  run.selectAfterScroll('page-down');
  assert.equal(state.currentRow, 1);
  run.selectAfterScroll('bottom');
  assert.equal(state.currentRow, 3);
  run.selectAfterScroll('top');
  assert.equal(state.currentRow, 0);
});

test('storage navigation selects rows and help takes scroll priority', () => {
  const source = read('../shell.qml');
  const list = {visible: true, contentY: 100, contentHeight: 1000, height: 200};
  const help = {visible: true, contentY: 0, contentHeight: 1000, height: 200};
  const systems = {visible: true, flick: {visible: true, contentY: 0, contentHeight: 1000, height: 200}};
  const moved = [], selected = [];
  const storageView = {visible: true, flick: list,
    moveRow(step) { moved.push(step); }, selectAfterScroll(kind) { selected.push(kind); }};
  const state = {helpOpen: false, storageOpen: true};
  const scrollActive = new Function('state', 'storageView', 'helpFlick', 'Navigation', 'systemsView', `
    with (state) { const agentsView = {visible: false};
      ${qmlFunction(source, 'scrollActive')} return scrollActive; }
  `)(state, storageView, help, {scrollTarget}, systems);
  const moveVertical = new Function('state', 'storageView', 'scrollActive', `
    with (state) { ${qmlFunction(source, 'moveVertical')} return moveVertical; }
  `)(state, storageView, scrollActive);
  moveVertical(1);
  moveVertical(-1);
  assert.deepEqual(moved, [1, -1]);
  assert.equal(list.contentY, 100);
  for (const kind of ['page-down', 'page-up', 'top', 'bottom']) scrollActive(kind);
  assert.deepEqual(selected, ['page-down', 'page-up', 'top', 'bottom']);
  assert.equal(list.contentY, 800);
  state.helpOpen = true;
  moveVertical(1);
  assert.equal(help.contentY, 48);
  assert.equal(list.contentY, 800);
  assert.deepEqual(moved, [1, -1]);
  assert.equal(selected.length, 4);
  state.helpOpen = false;
  state.storageOpen = false;
  moveVertical(1);
  assert.equal(systems.flick.contentY, 48);
  assert.deepEqual(moved, [1, -1]);
  assert.equal(selected.length, 4);
});

test('Enter opens the current row only while Storage is open', () => {
  const shortcut = shortcutBlocks(read('../shell.qml')).find(block => sequences(block).includes('Enter'));
  assert.ok(shortcut);
  assert.ok(sequences(shortcut).includes('Return'));
  assert.match(shortcut.match(/enabled:\s*([^;\n]+)/)?.[1] || '', /shell\.storageOpen/);
  const handler = shortcut.match(/onActivated:\s*([^\n]+)/)?.[1];
  assert.ok(handler);
  let opened = 0;
  const run = new Function('shell', 'storageView', handler);
  const storageView = {openCurrentRow() { opened++; }};
  run({storageOpen: false}, storageView);
  assert.equal(opened, 0);
  run({storageOpen: true}, storageView);
  assert.equal(opened, 1);
});

test('storage opens only a highlighted row and resets selection on close', () => {
  const source = read('../StorageView.qml');
  const openCurrentRow = qmlFunction(source, 'openCurrentRow');
  assert.match(openCurrentRow, /keyboardSelection/);
  const state = {keyboardSelection: false, currentRow: 0};
  const list = {visible: true};
  const rows = [{name: 'A'}];
  const opened = [];
  const run = new Function('state', 'list', 'rows', 'root', `
    with (state) { ${openCurrentRow} return openCurrentRow; }
  `)(state, list, rows, {openCategory(name) { opened.push(name); }});
  run();
  state.keyboardSelection = true;
  list.visible = false;
  run();
  list.visible = true;
  rows.pop();
  run();
  rows.push({name: 'A'});
  run();
  assert.deepEqual(opened, ['A']);
  assert.match(qmlFunction(read('../shell.qml'), 'closeStorage'), /storageView\.keyboardSelection\s*=\s*false/);
});

test('Ctrl+Tab does not change tabs while Storage is open', () => {
  const shortcut = shortcutBlocks(read('../shell.qml')).find(block => sequences(block).includes('Ctrl+Tab'));
  const handler = shortcut.match(/onActivated:\s*([^\n]+)/)?.[1];
  assert.match(handler, /!shell\.storageOpen/);
  const calls = [];
  const shell = {storageOpen: true, cycleTab(step) { calls.push(step); }};
  const run = new Function('shell', handler);
  run(shell);
  shell.storageOpen = false;
  run(shell);
  assert.deepEqual(calls, [1]);
});

test('Tab, Shift+Tab and Backtab switch Overview views with warnings visible', () => {
  const source = read('../shell.qml');
  const shortcuts = shortcutBlocks(source);
  const Navigation = require('../lib/navigation.js');
  const warningStrip = {visible:true};
  const shell = {page:'overview', overviewView:'systems', settingsOpen:false, helpOpen:false,
    storageOpen:false, textFieldFocused:() => false, setOverviewView(view) { this.overviewView = view; }};
  shell.cycleOverview = new Function('shell', 'Navigation', `with (shell) {
    ${qmlFunction(source, 'cycleOverview')}
    return cycleOverview;
  }`)(shell, Navigation);
  for (const [key, view] of [['Tab', 'agents'], ['Shift+Tab', 'systems'], ['Backtab', 'agents']]) {
    const shortcut = shortcuts.find(block => sequences(block).includes(key));
    assert.ok(shortcut, key);
    const enabled = new Function('shell', 'warningStrip', 'return ' + shortcut.match(/enabled:\s*([^;\n]+)/)[1]);
    const activate = new Function('shell', 'warningStrip', shortcut.match(/onActivated:\s*([^\n]+)/)[1]);
    assert.equal(enabled(shell, warningStrip), true, key);
    activate(shell, warningStrip);
    assert.equal(shell.overviewView, view, key);
  }
});

for (const [key, name] of [['o', 'arrangeRequested'], ['m', 'toggleModelLists']]) test(key + ' calls ' + name + ' on the Agents page only', () => {
  const shortcut = shortcutBlocks(read('../shell.qml')).find(block => sequences(block).includes(key));
  assert.ok(shortcut);
  const enabled = new Function('shell', 'agentsView', 'return ' + shortcut.match(/enabled:\s*([^;\n]+)/)[1]);
  const textFieldFocused = new Function('shell', 'arrangeOpen', 'windowProbe', 'TextInput', 'TextEdit',
    qmlFunction(read('../shell.qml'), 'textFieldFocused') + ' return textFieldFocused()');
  class Field {}
  const allowed = change => {
    const state = {settingsOpen:false, helpOpen:false, arrangeOpen:false, visible:true, item:null, ...change};
    const probe = {Window:{window:{activeFocusItem:state.item}}};
    return enabled({...state, textFieldFocused:() => textFieldFocused(null, state.arrangeOpen, probe, Field, Field)}, {visible:state.visible});
  };
  assert.equal(allowed({}), true);
  for (const change of [{settingsOpen:true}, {helpOpen:true}, {arrangeOpen:true}, {visible:false}, {item:new Field()}])
    assert.equal(allowed(change), false, JSON.stringify(change));
  let requested = 0;
  new Function('agentsView', shortcut.match(/onActivated:\s*([^\n]+?)\s*$/)[1])({[name]() { requested++; }});
  assert.equal(requested, 1);
  assert.ok(keyHelp.some(row => row.keys.includes(key)));
});

test('help backdrop accepts wheel events', () => {
  const source = read('../shell.qml');
  assert.match(source, /id:\s*helpOverlay[\s\S]*?MouseArea\s*\{\s*anchors\.fill:\s*parent\s*onWheel:\s*\(wheel\)\s*=>\s*wheel\.accepted\s*=\s*true/);
});

test('QML files contain no obsolete detail flick alias', () => {
  function checkDirectory(directory) {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      const path = new URL(encodeURIComponent(entry.name) + (entry.isDirectory() ? '/' : ''), directory);
      if (entry.isDirectory()) checkDirectory(path);
      else if (entry.isFile() && entry.name.endsWith('.qml')) assert.doesNotMatch(readFileSync(path, 'utf8'), /detailFlick/, path.pathname);
    }
  }
  checkDirectory(new URL('../../', import.meta.url));
});

test('storage refresh preserves the selected category or clamps the row', () => {
  const source = read('../StorageView.qml');
  const start = source.indexOf('  onRowsChanged: {');
  assert.notEqual(start, -1);
  const bodyStart = source.indexOf('{', start);
  let depth = 1, end = bodyStart + 1;
  while (depth && end < source.length) {
    if (source[end] === '{') depth++;
    if (source[end] === '}') depth--;
    end++;
  }
  assert.equal(depth, 0);
  const update = new Function('state', `with (state) { ${source.slice(bodyStart + 1, end - 1)} }`);
  const state = {rows: [{name: 'B'}, {name: 'A'}, {name: 'C'}], currentRow: 1, selectedCategory: 'B'};
  update(state);
  assert.equal(state.currentRow, 0);
  assert.equal(state.selectedCategory, 'B');
  state.rows = [{name: 'A'}, {name: 'C'}];
  state.currentRow = 2;
  update(state);
  assert.equal(state.currentRow, 1);
  assert.equal(state.selectedCategory, 'C');
  state.rows = [];
  update(state);
  assert.equal(state.currentRow, 0);
  assert.equal(state.selectedCategory, '');
});

test('legacy overview and Storage routing stay local to Overview', () => {
  const source = read('../shell.qml');
  const nav = require('../lib/navigation.js');
  assert.equal(nav.view('storage'), 'systems');
  assert.equal(nav.key('agents', 'd'), 'systems');
  assert.equal(nav.cycle('systems', 1), 'agents');
  assert.equal(nav.cycle('systems', -1), 'agents');
  assert.equal(nav.cycle('agents', 1), 'systems');
  assert.match(source, /readonly property bool storageLocal:\s*page === "overview" \|\| selectedIndex === 0/);
  assert.match(source, /remote:\s*!shell\.storageLocal/);
  assert.doesNotMatch(source, /\bFleetStorage\s*\{/);
  assert.match(source, /model:\s*\["systems", "agents"\]/);
  assert.match(source, /systemsView\.openStorage\(\)/);
  for (const key of ['s', 'd', 'a', 'Tab', 'Shift+Tab', 'Backtab']) {
    const block = shortcutBlocks(source).find(item => sequences(item).includes(key));
    const enabled = block.match(/enabled:\s*([^;\n]+)/)?.[1] || '';
    const handler = block.match(/onActivated:\s*([^\n]+)/)?.[1] || '';
    assert.doesNotMatch(enabled, /shell\.page|shell\.storageOpen/, key);
    assert.match(handler, /shell\.page === "overview"/, key);
    assert.match(handler, /!shell\.storageOpen/, key);
    const calls = [];
    const shell = {settingsOpen:false, storageOpen:false, page:'machine',
      setOverviewView(value) { calls.push(value); }, cycleOverview(value) { calls.push(value); }};
    const activate = new Function('shell', handler);
    activate(shell);
    shell.page = 'overview'; shell.storageOpen = true;
    activate(shell);
    assert.equal(calls.length, 0, key);
    shell.storageOpen = false;
    activate(shell);
    assert.equal(calls.length, 1, key);
  }
  const scanner = {running:false, command:[]};
  const state = {page:'overview', selectedIndex:2, quitting:false, storageOpen:false, storageError:'', storageProgress:{},
    get storageLocal() { return this.page === 'overview' || this.selectedIndex === 0; }};
  const run = new Function('state', 'storageScanner', 'Quickshell', `with (state) {
    ${qmlFunction(source, 'startStorage')}
    ${qmlFunction(source, 'showStorage')}
    return {startStorage, showStorage};
  }`)(state, scanner, {shellDir:'/fixture'});
  run.showStorage();
  assert.equal(state.storageOpen, true);
  assert.equal(scanner.running, true);
  assert.deepEqual(scanner.command, ['python3', '-u', '/fixture/collect.py', '--storage']);
  scanner.running = false;
  state.page = 'machine';
  run.startStorage(false);
  assert.equal(scanner.running, false);
});

test('Overview Storage keeps navigation and category opening local after a remote tab', () => {
  const shellSource = read('../shell.qml');
  const storageSource = read('../StorageView.qml');
  const localExpression = shellSource.match(/readonly property bool storageLocal:\s*([^\n]+)/)?.[1];
  assert.ok(localExpression);
  const state = {page:'overview', overviewView:'systems', selectedIndex:1, storageOpen:true,
    helpOpen:false, storagePending:true};
  const isLocal = new Function('state', `with (state) { return ${localExpression}; }`);
  assert.equal(isLocal(state), true);
  assert.match(shellSource, /remote:\s*!shell\.storageLocal/);

  const list = {visible:true, contentY:0, contentHeight:200, height:100, contentItem:{}};
  const rows = [{name:'Apps'}, {name:'Documents'}];
  const rowItems = rows.map((_, index) => ({height:36,
    mapToItem(item) { assert.equal(item, list.contentItem); return {y:index * 37}; }}));
  const rowRepeater = {itemAt(index) { return rowItems[index]; }};
  const storageView = {flick:list, currentRow:0, keyboardSelection:true};
  const opener = {running:false, command:[]};
  const handlerBody = shellSource.match(/onOpenCategory:\s*function\(category\)\s*\{([^}]*)\}/)?.[1];
  assert.ok(handlerBody);
  const openCategory = new Function('category', 'storageOpener', 'Quickshell', handlerBody);
  const root = {openCategory(category) { openCategory(category, opener, {shellDir:'/fixture'}); }};
  Object.assign(storageView, new Function('state', 'list', 'rows', 'rowRepeater', 'root', `with (state) {
    ${qmlFunction(storageSource, 'moveRow')}
    ${qmlFunction(storageSource, 'openCurrentRow')}
    return {moveRow, openCurrentRow};
  }`)(storageView, list, rows, rowRepeater, root));

  const systems = {visible:true, flick:{visible:true, contentY:0, contentHeight:500, height:100}};
  const scrollActive = new Function('state', 'storageView', 'systemsView', 'Navigation', `with (state) {
    const helpFlick = {visible:false}, agentsView = {visible:false};
    ${qmlFunction(shellSource, 'scrollActive')} return scrollActive;
  }`)(state, storageView, systems, {scrollTarget});
  const moveVertical = new Function('state', 'storageView', 'scrollActive', `with (state) {
    ${qmlFunction(shellSource, 'moveVertical')} return moveVertical;
  }`)(state, storageView, scrollActive);
  moveVertical(1);
  assert.equal(storageView.currentRow, 1);
  assert.equal(systems.flick.contentY, 0);

  const enter = shortcutBlocks(shellSource).find(block => sequences(block).includes('Enter'));
  const enterBody = enter?.match(/onActivated:\s*([^\n]+)/)?.[1];
  assert.ok(enterBody);
  new Function('shell', 'storageView', enterBody)(state, storageView);
  assert.deepEqual(opener.command, ['python3', '/fixture/collect.py', '--storage-open', 'Documents']);
  assert.equal(opener.running, true);
  opener.running = false;
  root.openCategory('Images');
  assert.deepEqual(opener.command, ['python3', '/fixture/collect.py', '--storage-open', 'Images']);
  assert.equal(opener.running, true);
  root.openCategory('Videos');
  assert.equal(opener.command.at(-1), 'Images');

  let stopped = 0, selectedTab = null;
  const goBack = new Function('state', 'storageView', 'stopStorage', 'selectTab', `with (state) {
    ${qmlFunction(shellSource, 'closeStorage')}
    ${qmlFunction(shellSource, 'goBack')} return goBack;
  }`)(state, storageView, () => stopped++, index => { selectedTab = index; });
  goBack();
  assert.equal(state.storageOpen, false);
  assert.equal(storageView.keyboardSelection, false);
  assert.equal(state.storagePending, false);
  assert.equal(stopped, 1);
  assert.equal(selectedTab, null);
  assert.equal(state.page, 'overview');
  assert.equal(state.overviewView, 'systems');
  assert.equal(state.selectedIndex, 1);
});

test('Overview Storage link belongs to the local machine, independent of row position', () => {
  const source = read('../OverviewView.qml');
  const storage = source.match(/id:\s*storageLink[\s\S]*?visible:\s*([^\n]+)/);
  assert.ok(storage);
  assert.equal(storage[1].trim(), 'card.modelData.index === 0');
  const visible = new Function('card', `return ${storage[1]};`);
  assert.equal(visible({index:0, modelData:{index:7}}), false);
  assert.equal(visible({index:1, modelData:{index:0}}), true);
});
