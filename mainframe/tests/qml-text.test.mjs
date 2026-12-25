import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { createRequire } from "node:module";
const Navigation = createRequire(import.meta.url)("../lib/navigation.js");

// Requiring plain text on every Text also covers future changes to literals.
// Ignore quoted strings and comments, then track braces so a nested object's
// textFormat cannot accidentally satisfy its parent.
function missingPlainText(source) {
  const masked = source.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    match => match.replace(/[^\n]/g, " "));
  const tokens = /\bText\s*\{|\btextFormat\s*:\s*Text\.PlainText\b|[{}]/g;
  const stack = [], missing = [];
  for (const match of masked.matchAll(tokens)) {
    const token = match[0];
    if (/^Text\s*\{/.test(token)) stack.push({ text: true, plain: false, at: match.index });
    else if (token === "{") stack.push({ text: false });
    else if (token === "}") {
      const object = stack.pop();
      if (object?.text && !object.plain) missing.push(source.slice(0, object.at).split("\n").length);
    } else if (stack.at(-1)?.text) stack.at(-1).plain = true;
  }
  return missing;
}

function qmlFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? qmlFiles(path) : entry.name.endsWith(".qml") ? [path] : [];
  });
}

test("QML Text lint catches missing and nested text formats", () => {
  assert.deepEqual(missingPlainText('Text { text: host.name }'), [1]);
  assert.deepEqual(missingPlainText('Text { Text { textFormat: Text.PlainText } }'), [1]);
  assert.deepEqual(missingPlainText('Text { text: "}"; textFormat: Text.PlainText }'), []);
});

test("all QML Text objects render as plain text", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const problems = qmlFiles(root).flatMap(path =>
    missingPlainText(readFileSync(path, "utf8")).map(line => `${path}:${line}`));
  assert.deepEqual(problems, []);
});

function inlineComponents(source) {
  return [...source.matchAll(/(?:^|[;{}])\s*component\s+([A-Z]\w*)\s*:/gm)].map(match => match[1]);
}

test("application QML adds no inline components that an open window cannot reload", () => {
  assert.deepEqual(inlineComponents('Item {\n  component One: Item {}\n  Item {} component Two : Item {}\n}\nItem { component Three: Item {} }'), ["One", "Two", "Three"]);
  assert.deepEqual(inlineComponents('// component One: Item {}\nLoader { sourceComponent: Item {} }\nproperty Component component: null'), []);

  const known = []; // Entries look like "AgentsView.qml: PageButton".
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const added = qmlFiles(root).map(path => relative(root, path)).filter(name => !name.startsWith("tests/"))
    .flatMap(name => inlineComponents(readFileSync(join(root, name), "utf8")).map(component => `${name}: ${component}`))
    .filter(entry => !known.includes(entry));
  assert.deepEqual(added, [], `New inline component: ${added.join(", ")}. An open window cannot hot-reload a new inline ` +
    'component in a file it already loaded: Quickshell reports "X is not a type" and keeps the old version. ' +
    "Move each component to its own file, such as mainframe/PageButton.qml.");
});

test("every Shortcut releases its key grab before Qt quits", () => {
  function inspect(source) {
    const ignored = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
    const blank = text => text.replace(/[^\n]/g, " ");
    const masked = source.replace(ignored, blank);
    // Keep strings in guard values so non-empty strings cannot look empty.
    const withoutComments = source.replace(ignored, text => text.startsWith("/") ? blank(text) : text);
    const tokens = /\b(?:Shortcut|ShellRoot|Connections)\s*\{|\bfunction\s+onAboutToQuit\s*\(\s*\)\s*\{|\bproperty\s+bool\s+appExiting\s*:\s*false\b|\btarget\s*:\s*Qt\.application\b|\bshell\.appExiting\s*=\s*true\b|\bsequences?\s*:|[{}]/g;
    const stack = [], problems = [];
    const lineAt = index => source.slice(0, index).split("\n").length;
    let exitProperty = false, quitConnection = false, rootLine = 1;
    for (const match of masked.matchAll(tokens)) {
      const token = match[0], parent = stack.at(-1);
      if (/^Shortcut\s*\{/.test(token)) {
        stack.push({kind:"shortcut", at:match.index, hasSequence:false});
      } else if (/^ShellRoot\s*\{/.test(token)) {
        if (stack.length === 0) rootLine = lineAt(match.index);
        stack.push({kind:"root", topLevel:stack.length === 0});
      } else if (/^Connections\s*\{/.test(token)) {
        stack.push({kind:"connections", directRoot:parent?.kind === "root" && parent.topLevel, target:false, setsExit:false});
      } else if (/^function\s+onAboutToQuit/.test(token)) {
        stack.push({kind:"quitHandler", connection:parent?.kind === "connections" ? parent : null});
      } else if (token === "{") {
        stack.push({kind:"other"});
      } else if (token === "}") {
        const object = stack.pop();
        if (object?.kind === "shortcut" && !object.hasSequence) problems.push({line:lineAt(object.at), reason:"missing sequence or sequences"});
        if (object?.kind === "connections" && object.directRoot && object.target && object.setsExit) quitConnection = true;
      } else if (/^property\s+bool/.test(token)) {
        if (parent?.kind === "root" && parent.topLevel) exitProperty = true;
      } else if (/^target\s*:/.test(token)) {
        if (parent?.kind === "connections") parent.target = true;
      } else if (/^shell\.appExiting/.test(token)) {
        if (parent?.kind === "quitHandler" && parent.connection) parent.connection.setsExit = true;
      } else if (parent?.kind === "shortcut") {
        parent.hasSequence = true;
        const value = withoutComments.slice(match.index + token.length);
        const guard = /^sequences\b/.test(token)
          ? /^\s*shell\.appExiting\s*\?\s*\[\s*\]\s*:/
          : /^\s*shell\.appExiting\s*\?\s*""\s*:/;
        if (!guard.test(value)) problems.push({line:lineAt(match.index), reason:"missing quit guard"});
      }
    }
    return {problems, exitProperty, quitConnection, rootLine};
  }

  assert.deepEqual(inspect('Shortcut { sequence: shell.appExiting ? "" : "A" }').problems, []);
  assert.equal(inspect('Shortcut { sequence: shell.appExiting ? "A" : "" }').problems.length, 1);
  assert.deepEqual(inspect('Shortcut { sequences: shell.appExiting ? /* release */ [] : ["A"] }').problems, []);
  assert.equal(inspect('Shortcut { sequences: shell.appExiting ? ["A"] : ["A"] }').problems.length, 1);
  assert.equal(inspect('Shortcut { Item { sequences: shell.appExiting ? [] : ["A"] } }').problems.length, 1);
  assert.equal(inspect('Shortcut { text: "sequences: shell.appExiting ? [] : []" /* sequences: shell.appExiting ? [] : [] */ }').problems.length, 1);
  assert.equal(inspect('ShellRoot { Connections { target: Qt.application; function onAboutToQuit() { shell.appExiting = true } } }').quitConnection, true);
  assert.equal(inspect('ShellRoot { Connections { target: Qt.application } Connections { function onAboutToQuit() { shell.appExiting = true } } }').quitConnection, false);
  assert.equal(inspect('ShellRoot { Item { Connections { target: Qt.application; function onAboutToQuit() { shell.appExiting = true } } } }').quitConnection, false);

  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = qmlFiles(root).map(path => ({path, ...inspect(readFileSync(path, "utf8"))}));
  const problems = files.flatMap(file => file.problems.map(problem => `${file.path}:${problem.line}: ${problem.reason}`));
  assert.deepEqual(problems, []);
  const shell = files.find(file => file.path === join(root, "shell.qml"));
  const shellLocation = `${join(root, "shell.qml")}:${shell?.rootLine ?? 1}`;
  assert.ok(shell?.exitProperty, `${shellLocation}: missing root appExiting property`);
  assert.ok(shell?.quitConnection, `${shellLocation}: missing Qt.application aboutToQuit connection`);
});

test("CPU card binds the temperature chart, colours and optional peak without changing card dimensions", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const source = readFileSync(join(root, "shell.qml"), "utf8");
  const cpu = source.slice(source.indexOf('objectName: "card-cpu"'), source.indexOf('id: coreArea'));
  assert.match(cpu, /Layout\.preferredHeight:\s*180/);
  assert.match(cpu, /Layout\.minimumHeight:\s*48/);
  assert.match(cpu, /samplesB:\s*shell\.cpuView\s*\?\s*shell\.cpuView\.tempHistory/);
  assert.match(cpu, /labelA:\s*"CPU"/);
  assert.match(cpu, /labelB:\s*"temp"/);
  assert.match(cpu, /unitB:\s*"°C"/);
  assert.match(cpu, /strokeColorB:\s*shell\.themeCyan/);
  assert.match(cpu, /yMin:\s*0[\s\S]*yMax:\s*100/);
  assert.match(cpu, /CpuHeader\s*\{[\s\S]*?cpuView:\s*shell\.cpuView/);
  assert.match(cpu, /hotColor:\s*shell\.sensorColor/);
  assert.match(cpu, /warmColor:\s*Metrics\.qtColor\(shell\.themeColors\.yellow/);
  assert.match(cpu, /Layout\.preferredHeight:\s*steady\s*\?\s*16\s*:\s*36/);
  assert.equal((source.match(/unitB:\s*"°C"/g) || []).length, 1);
});

test("agent rows retain their alphabetical order", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const source = readFileSync(join(root, "shell.qml"), "utf8");
  const assignment = source.split('\n').find(line => line.includes('shell.agentRows = Agents.'));
  const shell = {settingsData:{settings:{showUnavailable:false}}};
  const Agents = {visible:(rows, show) => rows.filter(row => show || !row.unavailable), sorted:rows => rows.slice().sort((a, b) => a.name.localeCompare(b.name))};
  runInNewContext(assignment, {shell, Agents, rows:[{name:'Z'}, {name:'Hidden', unavailable:true}, {name:'A'}]});
  assert.deepEqual(shell.agentRows.map(row => row.name), ['A', 'Z']);
});

test("overview changes wait for settings and validate the first loaded view", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const source = readFileSync(join(root, "shell.qml"), "utf8");
  const setter = source.match(/function setOverviewView\(value\) \{[\s\S]*?\n  \}/)[0];
  const writes = [];
  const state = {overviewView:"systems", settingsLoaded:false, settingsData:{settings:{showUnavailable:false}},
    agentsVisible:false, Navigation, saveConfig:(...args) => writes.push(args)};
  runInNewContext(`${setter}; setOverviewView("storage")`, state);
  assert.equal(state.overviewView, "systems");
  assert.deepEqual(writes, []);
  state.settingsLoaded = true;
  state.settingsData.settings.showUnavailable = true;
  runInNewContext(`${setter}; setOverviewView("storage")`, state);
  assert.equal(JSON.stringify(writes), '[["settings",{"overviewView":"systems","showUnavailable":true}]]');
  const firstLoad = source.split('\n').find(line => line.includes('if (!shell.settingsLoaded) { shell.settingsLoaded = true;'));
  for (const [saved, expected] of [["systems", "systems"], ["storage", "systems"], ["agents", "agents"], ["invalid", "systems"]]) {
    const shell = {settingsLoaded:false, smokeMode:false, overviewView:"agents", agentsVisible:false};
    runInNewContext(firstLoad, {shell, Navigation, data:{settings:{overviewView:saved}}});
    assert.equal(shell.overviewView, expected);
    assert.equal(shell.settingsLoaded, true);
  }
});


test("slow connection refresh reaches five seconds without fleet updates", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const source = readFileSync(join(root, "shell.qml"), "utf8");
  const fn = source.match(/function refreshConnectingSlow\(\) \{[\s\S]*?\n  \}/)[0];
  const timer = source.match(/Timer \{\s*interval: 1000\s*repeat: true\s*running: !!shell.connectingTo\s*onTriggered: shell.refreshConnectingSlow\(\)/);
  assert.ok(timer);
  let now = 4999;
  const state = {fleet:{sessions:{remote:{since:0}}}, connectingTo:'remote', connectingSlow:false,
    Hosts:{selectedHost:() => ({ssh:'remote'})}, Date:{now:() => now}};
  runInNewContext(fn + '; refreshConnectingSlow()', state);
  assert.equal(state.connectingSlow, false);
  now = 5000;
  runInNewContext(fn + '; refreshConnectingSlow()', state);
  assert.equal(state.connectingSlow, true);
  state.connectingTo = '';
  runInNewContext(fn + '; refreshConnectingSlow()', state);
  assert.equal(state.connectingSlow, false);
});

test('settings display and save normalize legacy overview without modifying the loaded value', () => {
  const overlay = readFileSync(new URL('../SettingsOverlay.qml', import.meta.url), 'utf8');
  assert.match(overlay, /model: \['systems','agents'\]/);
  assert.match(overlay, /model\.indexOf\(Navigation\.view\(root\.config\.settings\.overviewView\)\)/);
  const shellSource = readFileSync(new URL('../shell.qml', import.meta.url), 'utf8');
  const handler = shellSource.split('\n').find(line => line.includes('onSave: function(kind, value)'));
  assert.match(handler, /Navigation\.view\(value\.overviewView\)/);
  const expression = handler.trim().slice('onSave: '.length);
  const saved = [];
  const shell = {overviewView:'agents', saveConfig:(kind, value) => saved.push({kind, value:{...value}})};
  const callback = runInNewContext('(' + expression + ')', {shell, Navigation});
  callback('settings', {overviewView:'storage'});
  assert.equal(shell.overviewView, 'systems');
  assert.equal(saved[0].value.overviewView, 'systems');
  callback('settings', {overviewView:''});
  assert.equal(saved[1].value.overviewView, 'systems');
});
