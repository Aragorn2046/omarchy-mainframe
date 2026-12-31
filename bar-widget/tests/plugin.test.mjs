import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const widgetDir = path.resolve(testsDir, "..");
const repoRoot = path.resolve(widgetDir, "..");
const VALID_SECTIONS = new Set(["left", "center", "right"]);

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, "manifest.json"), "utf8"));
}

function listFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

test("manifest id matches moduleName in BarWidget.qml and Panel.qml", () => {
  const manifest = readManifest();
  assert.equal(typeof manifest.id, "string");
  assert.ok(manifest.id.length > 0);
  for (const file of ["BarWidget.qml", "Panel.qml"]) {
    const source = fs.readFileSync(path.join(widgetDir, file), "utf8");
    const matches = [...source.matchAll(/\bmoduleName\s*:\s*"([^"]+)"/g)];
    assert.equal(matches.length, 1, `${file} should declare moduleName once`);
    assert.equal(matches[0][1], manifest.id, `${file} moduleName should match manifest id`);
  }
});

test("manifest entry points exist and defaultSection is valid", () => {
  const manifest = readManifest();
  assert.ok(manifest.entryPoints && typeof manifest.entryPoints === "object");
  assert.equal(typeof manifest.entryPoints.barWidget, "string");
  assert.ok(manifest.entryPoints.barWidget.length > 0);
  for (const [key, relPath] of Object.entries(manifest.entryPoints)) {
    assert.equal(typeof relPath, "string", `entryPoints.${key} must be a string`);
    const resolved = path.resolve(repoRoot, relPath);
    assert.ok(resolved.startsWith(repoRoot + path.sep), `entryPoints.${key} must stay inside the repo`);
    assert.ok(fs.existsSync(resolved) && fs.statSync(resolved).isFile(), `entryPoints.${key} must exist: ${relPath}`);
  }
  assert.ok(
    VALID_SECTIONS.has(manifest.barWidget?.defaultSection),
    `invalid defaultSection: ${manifest.barWidget?.defaultSection}`
  );
});

test("no file in bar-widget/ contains the legacy plugin id", () => {
  const legacyId = ["mainframe", "bar"].join(".");
  const hits = [];
  for (const file of listFiles(widgetDir)) {
    if (fs.readFileSync(file, "utf8").includes(legacyId)) {
      hits.push(path.relative(repoRoot, file));
    }
  }
  assert.deepEqual(hits, [], `unexpected ${legacyId} references: ${hits.join(", ")}`);
});

test("BarWidget.qml passes cpu percentage via labelText without slotSize override", () => {
  const source = fs.readFileSync(path.join(widgetDir, "BarWidget.qml"), "utf8");
  const buttonMatch = source.match(/Ui\.BarIconButton\s*\{([\s\S]*?)\n  \}/);
  assert.ok(buttonMatch, "BarWidget.qml should declare Ui.BarIconButton");
  const body = buttonMatch[1];
  assert.match(body, /\btext\s*:\s*"\\uf4bc"/);
  assert.match(body, /\blabelText\s*:\s*root\.showCpu\s*&&\s*!root\.vertical\s*\?\s*root\.cpuText\s*:\s*""/);
  assert.doesNotMatch(source, /\bslotSize\s*:/);
});

test("Panel.qml renders Network and Disk rates in equal columns sized for 1023 MB/s", () => {
  const source = fs.readFileSync(path.join(widgetDir, "Panel.qml"), "utf8");
  assert.ok(source.includes('text: "Write 1023 MB/s"'));
  assert.ok(source.includes('text: "100%"'));
  assert.ok(source.includes("Style.space(340)"));
  assert.match(source, /firstValue\s*:\s*"Down "\s*\+\s*Model\.formatRate\(root\.view\.netRx\)/);
  assert.match(source, /secondValue\s*:\s*"Up "\s*\+\s*Model\.formatRate\(root\.view\.netTx\)/);
  assert.match(source, /firstValue\s*:\s*"Read "\s*\+\s*Model\.formatRate\(root\.view\.diskRead\)/);
  assert.match(source, /secondValue\s*:\s*"Write "\s*\+\s*Model\.formatRate\(root\.view\.diskWrite\)/);
  assert.match(source, /extraValue\s*:\s*Model\.formatPercent\(root\.view\.diskPercent\)/);
  const equalCols = source.match(/\bwidth\s*:\s*pairLine\.colWidth\b/g) || [];
  assert.equal(equalCols.length, 2);
});
