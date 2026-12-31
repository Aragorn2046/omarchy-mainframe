var DASH = "\u2014";
var MIN_ELAPSED_MS = 200;
var DF_CACHE_MS = 30000;
var REDISCOVER_MS = 30000;
var MAX_BACKOFF_MS = 60000;
var HWMON_SCAN = 32;
var TEMP_SCAN = 40;
var CARD_SCAN = 8;
var TILE_SCAN = 4;
var GT_SCAN = 4;
var DM_SCAN = 32;
var BAT_SCAN = 4;

function isFiniteNumber(value) {
  return typeof value === "number" && isFinite(value);
}

// The link that install.sh makes must lead to the mainframe folder beside this
// widget. Any other configuration of that name belongs to somebody else.
function fullWindowCheck(ownDir, home, configHome) {
  var base = configHome || (home ? home + "/.config" : "");
  if (!base || !ownDir) return [];
  return ["/usr/bin/test", base + "/quickshell/mainframe", "-ef", ownDir];
}

function backoffMs(failures) {
  return Math.min(MAX_BACKOFF_MS, 2000 * Math.pow(2, failures));
}

function parseNumber(text) {
  if (text == null) return null;
  var s = String(text).replace(/^\s+|\s+$/g, "");
  if (!s) return null;
  var n = Number(s);
  return isFinite(n) ? n : null;
}

function safeRead(read, path) {
  try {
    if (typeof read !== "function") return "";
    var value = read(path);
    if (value == null) return "";
    return String(value);
  } catch (e) {
    return "";
  }
}

function emptyView() {
  return {
    cpuPercent: null,
    cores: [],
    tempC: null,
    memUsed: null,
    memTotal: null,
    memPercent: null,
    gpuPercent: null,
    gpuState: "pending",
    netRx: null,
    netTx: null,
    diskRead: null,
    diskWrite: null,
    diskPercent: null,
    battery: null
  };
}

function emptyDiscovery() {
  return {
    tempPath: "",
    gpu: null,
    batteryCapacityPath: "",
    batteryStatusPath: "",
    diskName: "",
    diskSizePath: "",
    btrfs: null
  };
}

function cloneView(view) {
  var src = view || emptyView();
  var cores = [];
  var list = src.cores || [];
  var i;
  for (i = 0; i < list.length; i++) cores.push(list[i]);
  return {
    cpuPercent: src.cpuPercent == null ? null : src.cpuPercent,
    cores: cores,
    tempC: src.tempC == null ? null : src.tempC,
    memUsed: src.memUsed == null ? null : src.memUsed,
    memTotal: src.memTotal == null ? null : src.memTotal,
    memPercent: src.memPercent == null ? null : src.memPercent,
    gpuPercent: src.gpuPercent == null ? null : src.gpuPercent,
    gpuState: src.gpuState || "pending",
    netRx: src.netRx == null ? null : src.netRx,
    netTx: src.netTx == null ? null : src.netTx,
    diskRead: src.diskRead == null ? null : src.diskRead,
    diskWrite: src.diskWrite == null ? null : src.diskWrite,
    diskPercent: src.diskPercent == null ? null : src.diskPercent,
    battery: src.battery ? { percent: src.battery.percent, status: src.battery.status || "" } : null
  };
}

// Each family keeps its own baseline and timestamp. A cpu-only sample must
// not move the net, disk, or gpu clocks: those rates are wall time between
// their own samples, not time since the last cpu read.
function ageMs(at, now) {
  if (at == null) return 0;
  var elapsed = now - Number(at);
  if (!isFinite(elapsed) || elapsed < 0) return 0;
  return elapsed;
}

function rateReady(at, now) {
  return at != null && ageMs(at, now) >= MIN_ELAPSED_MS;
}

// Too close to the baseline for a rate: keep the baseline and the last figure.
// A clock that was set back is not "too soon", it needs a new baseline.
function tooSoon(at, now) {
  return at != null && now >= at && now - at < MIN_ELAPSED_MS;
}

function clonePrev(prev, view) {
  var src = prev || {};
  return {
    cpuAt: src.cpuAt == null ? null : src.cpuAt,
    cpu: src.cpu || null,
    netAt: src.netAt == null ? null : src.netAt,
    net: src.net || null,
    diskAt: src.diskAt == null ? null : src.diskAt,
    disk: src.disk || null,
    gpuAt: src.gpuAt == null ? null : src.gpuAt,
    gpuIdle: src.gpuIdle == null ? null : src.gpuIdle,
    view: cloneView(view || src.view)
  };
}

function dropRateBaseline(prev) {
  if (!prev) return null;
  var view = cloneView(prev.view);
  view.netRx = null;
  view.netTx = null;
  view.diskRead = null;
  view.diskWrite = null;
  view.gpuPercent = null;
  if (view.gpuState === "value") view.gpuState = "pending";
  return {
    cpuAt: null,
    cpu: null,
    netAt: null,
    net: null,
    diskAt: null,
    disk: null,
    gpuAt: null,
    gpuIdle: null,
    view: view
  };
}

function zeroCpu() {
  return {
    user: 0, nice: 0, system: 0, idle: 0, iowait: 0,
    irq: 0, softirq: 0, steal: 0, guest: 0, guestNice: 0
  };
}

function parseCpuFields(parts) {
  var nums = [];
  var i;
  for (i = 1; i < parts.length; i++) {
    var n = Number(parts[i]);
    nums.push(isFinite(n) ? n : 0);
  }
  while (nums.length < 10) nums.push(0);
  return {
    user: nums[0],
    nice: nums[1],
    system: nums[2],
    idle: nums[3],
    iowait: nums[4],
    irq: nums[5],
    softirq: nums[6],
    steal: nums[7],
    guest: nums[8],
    guestNice: nums[9]
  };
}

function parseProcStat(text) {
  if (text == null || String(text).replace(/^\s+|\s+$/g, "") === "") return null;
  var lines = String(text).split("\n");
  var total = null;
  var cores = [];
  var i;
  for (i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (!line || line.indexOf("cpu") !== 0) continue;
    var parts = line.replace(/^\s+|\s+$/g, "").split(/\s+/);
    var label = parts[0];
    if (label === "cpu") {
      total = parseCpuFields(parts);
      continue;
    }
    var match = /^cpu(\d+)$/.exec(label);
    if (!match) continue;
    cores[Number(match[1])] = parseCpuFields(parts);
  }
  if (!total) return null;
  for (i = 0; i < cores.length; i++) {
    if (!cores[i]) cores[i] = null;
  }
  return { total: total, cores: cores, coreCount: cores.length };
}

// Guest jiffies in /proc/stat are already inside user/nice.
function sumTicks(sample) {
  if (!sample) return 0;
  return sample.user + sample.nice + sample.system + sample.idle +
    sample.iowait + sample.irq + sample.softirq + sample.steal;
}

function cpuPercent(prev, next) {
  if (!prev || !next) return null;
  var dt = sumTicks(next) - sumTicks(prev);
  if (dt < 0) return null;
  if (dt === 0) return 0;
  var di = (next.idle + next.iowait) - (prev.idle + prev.iowait);
  if (di < 0) return null;
  var busy = dt - di;
  if (busy < 0) busy = 0;
  var pct = 100 * busy / dt;
  if (pct < 0) pct = 0;
  if (pct > 100) pct = 100;
  return pct;
}

function cpuDeltas(prev, next) {
  var cores = [];
  var nextCores = next && next.cores ? next.cores : [];
  var prevCores = prev && prev.cores ? prev.cores : [];
  var i;
  for (i = 0; i < nextCores.length; i++) {
    if (!nextCores[i] || !prevCores[i]) cores.push(null);
    else cores.push(cpuPercent(prevCores[i], nextCores[i]));
  }
  return {
    total: cpuPercent(prev && prev.total, next && next.total),
    cores: cores
  };
}

function parseMeminfo(text) {
  var raw = {};
  var lines = String(text || "").split("\n");
  var i;
  for (i = 0; i < lines.length; i++) {
    var match = /^([A-Za-z0-9_()]+):\s+(\d+)/.exec(lines[i]);
    if (match) raw[match[1]] = Number(match[2]);
  }
  function bytes(key) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) return null;
    return raw[key] * 1024;
  }
  var total = bytes("MemTotal");
  var available = bytes("MemAvailable");
  var used = null;
  var percent = null;
  if (total != null && available != null) {
    used = total - available;
    if (used < 0) used = 0;
    if (total > 0) percent = 100 * used / total;
  }
  return { total: total, used: used, available: available, percent: percent };
}

// Only hardware interfaces count: a bridge, bond, VLAN or VPN carries traffic
// that its hardware interface already counted.
function parseNetDev(text, hardware) {
  var lines = String(text || "").split("\n");
  var ifaces = [];
  var i;
  for (i = 0; i < lines.length; i++) {
    var match = /^\s*([^:]+):\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    var name = match[1].replace(/^\s+|\s+$/g, "");
    if ((hardware || []).indexOf(name) < 0) continue;
    var nums = match[2].replace(/^\s+|\s+$/g, "").split(/\s+/);
    if (nums.length < 9) continue;
    var rx = Number(nums[0]);
    var tx = Number(nums[8]);
    if (!isFinite(rx) || !isFinite(tx)) continue;
    ifaces.push({ name: name, rxBytes: rx, txBytes: tx });
  }
  return ifaces;
}

function indexByName(list) {
  var map = {};
  var items = list || [];
  var i;
  for (i = 0; i < items.length; i++) map[items[i].name] = items[i];
  return map;
}

function netRates(prev, next, elapsedMs) {
  var none = { rxBps: null, txBps: null };
  if (!prev || !next || !(elapsedMs >= MIN_ELAPSED_MS)) return none;
  var prevMap = indexByName(prev);
  var rx = 0;
  var tx = 0;
  var paired = false;
  var items = next || [];
  var i;
  for (i = 0; i < items.length; i++) {
    var iface = items[i];
    var before = prevMap[iface.name];
    if (!before) continue;
    paired = true;
    var dr = iface.rxBytes - before.rxBytes;
    var dw = iface.txBytes - before.txBytes;
    if (dr < 0) dr = 0;
    if (dw < 0) dw = 0;
    rx += dr;
    tx += dw;
  }
  if (!paired) return none;
  return {
    rxBps: rx * 1000 / elapsedMs,
    txBps: tx * 1000 / elapsedMs
  };
}

function parseDiskstats(text) {
  var lines = String(text || "").split("\n");
  var devs = [];
  var i;
  for (i = 0; i < lines.length; i++) {
    var parts = lines[i].replace(/^\s+|\s+$/g, "").split(/\s+/);
    if (parts.length < 10 || !parts[2]) continue;
    var sectorsRead = Number(parts[5]);
    var sectorsWritten = Number(parts[9]);
    if (!isFinite(sectorsRead) || !isFinite(sectorsWritten)) continue;
    devs.push({
      name: parts[2],
      sectorsRead: sectorsRead,
      sectorsWritten: sectorsWritten
    });
  }
  return devs;
}

function findDev(list, name) {
  if (!name) return null;
  var items = list || [];
  var i;
  for (i = 0; i < items.length; i++) {
    if (items[i].name === name) return items[i];
  }
  return null;
}

function diskRates(prev, next, elapsedMs, deviceName) {
  var none = { readBps: null, writeBps: null };
  if (!deviceName || !prev || !next || !(elapsedMs >= MIN_ELAPSED_MS)) return none;
  var before = findDev(prev, deviceName);
  var after = findDev(next, deviceName);
  if (!before || !after) return none;
  var dr = after.sectorsRead - before.sectorsRead;
  var dw = after.sectorsWritten - before.sectorsWritten;
  if (dr < 0) dr = 0;
  if (dw < 0) dw = 0;
  var scale = 512 * 1000 / elapsedMs;
  return { readBps: dr * scale, writeBps: dw * scale };
}

function unescapeMount(text) {
  return String(text || "")
    .replace(/\\040/g, " ")
    .replace(/\\011/g, "\t")
    .replace(/\\012/g, "\n")
    .replace(/\\134/g, "\\");
}

function diskstatsName(source, dmMap) {
  var src = String(source || "");
  if (src.indexOf("/dev/") !== 0) return "";
  var base = src.split("/").pop();
  if (!base) return "";
  if (src.indexOf("/dev/mapper/") === 0) {
    if (dmMap && dmMap[base]) return dmMap[base];
    return "";
  }
  if (src.indexOf("/dev/disk/") === 0) return "";
  return base;
}

function normLabel(text) {
  return String(text || "").replace(/^\s+|\s+$/g, "").replace(/\s+/g, " ").toLowerCase();
}

function packageTempMatch(driver, label) {
  var name = String(driver || "").toLowerCase();
  var text = normLabel(label);
  if (name === "coretemp") return text === "package id 0";
  if (name === "k10temp") return text === "tctl";
  return false;
}

function selectPackageTemp(readings) {
  var list = readings || [];
  var i;
  var order = [
    function(r) { return String(r.driver || "").toLowerCase() === "coretemp" && normLabel(r.label) === "package id 0"; },
    function(r) { return String(r.driver || "").toLowerCase() === "k10temp" && normLabel(r.label) === "tctl"; },
    function(r) { return String(r.driver || "").toLowerCase() === "x86_pkg_temp"; }
  ];
  var pass;
  for (pass = 0; pass < order.length; pass++) {
    for (i = 0; i < list.length; i++) {
      var reading = list[i];
      if (!reading || reading.celsius == null || !isFiniteNumber(Number(reading.celsius))) continue;
      if (order[pass](reading)) return Number(reading.celsius);
    }
  }
  return null;
}

function milliToC(text) {
  var n = parseNumber(text);
  if (n == null) return null;
  return n / 1000;
}

function parseDriver(uevent) {
  var lines = String(uevent || "").split("\n");
  var i;
  for (i = 0; i < lines.length; i++) {
    if (lines[i].indexOf("DRIVER=") === 0) return lines[i].slice(7).replace(/^\s+|\s+$/g, "");
  }
  return "";
}

function gpuBusyFromIdle(prevIdle, nextIdle, elapsedMs) {
  if (prevIdle == null || nextIdle == null) return null;
  var prev = Number(prevIdle);
  var next = Number(nextIdle);
  if (!isFinite(prev) || !isFinite(next)) return null;
  var dt = Number(elapsedMs);
  if (!(dt > 0)) return null;
  var di = next - prev;
  if (di < 0) return null;
  var idleFrac = di / dt;
  if (idleFrac < 0) idleFrac = 0;
  if (idleFrac > 1) idleFrac = 1;
  return 100 * (1 - idleFrac);
}

function clampPercent(value) {
  var n = Number(value);
  if (!isFinite(n)) return null;
  if (n < 0) n = 0;
  if (n > 100) n = 100;
  return n;
}

function looksLikeUuid(name) {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(name || ""));
}

function btrfsPercent(deviceSectors, dataText, metaText, systemText) {
  var sectors = parseNumber(deviceSectors);
  if (sectors == null || sectors <= 0) return null;
  var parts = [dataText, metaText, systemText];
  var used = 0;
  var i;
  for (i = 0; i < parts.length; i++) {
    var n = parseNumber(parts[i]);
    if (n == null || n < 0) return null;
    used += n;
  }
  var total = sectors * 512;
  if (!(total > 0)) return null;
  var pct = 100 * used / total;
  if (pct < 0) pct = 0;
  if (pct > 100) pct = 100;
  return pct;
}

// df -B1 --output=size,used /
function parseDfUsage(text) {
  var lines = String(text || "").split("\n");
  var i;
  for (i = 0; i < lines.length; i++) {
    var parts = lines[i].replace(/^\s+|\s+$/g, "").split(/\s+/);
    if (parts.length < 2) continue;
    var size = Number(parts[0]);
    var used = Number(parts[1]);
    if (!isFinite(size) || !isFinite(used)) continue;
    if (size <= 0 || used < 0) return null;
    var pct = 100 * used / size;
    if (pct < 0) pct = 0;
    if (pct > 100) pct = 100;
    return pct;
  }
  return null;
}

function dfCacheFresh(cachedAt, nowMs) {
  if (cachedAt == null || nowMs == null) return false;
  var at = Number(cachedAt);
  var now = Number(nowMs);
  if (!isFinite(at) || !isFinite(now)) return false;
  var age = now - at;
  if (age < 0) return false;
  return age < DF_CACHE_MS;
}

function unescapeText(text) {
  return String(text).replace(/\\([\\n])/g, function(all, c) { return c === "n" ? "\n" : c; });
}

// The record format is described in probe.sh. Times are in milliseconds.
function parseFileDump(text) {
  var dump = { files: {}, times: {}, uuids: [], hardware: [], root: "" };
  var src = String(text || "");
  var lines = src.split("\n");
  lines = lines.slice(Math.max(0, lines.lastIndexOf("MARK 1")));
  var i;
  for (i = 0; i < lines.length; i++) {
    var line = lines[i];
    var sp = line.indexOf(" ");
    var kind = line.slice(0, sp);
    var rest = line.slice(sp + 1);
    if (kind === "DIR") dump.uuids.push(rest);
    else if (kind === "NET") dump.hardware.push(rest);
    else if (kind === "ROOT") dump.root = rest;
    else if (kind === "F") {
      var match = /^(\d+) (\S+) (.*)$/.exec(rest);
      if (!match) continue;
      dump.files[match[2]] = unescapeText(match[3]);
      dump.times[match[2]] = Number(match[1]) / 1000;
    }
  }
  return dump;
}

function statvfsPercent(blocks, bfree, frsize) {
  var count = parseNumber(blocks);
  var free = parseNumber(bfree);
  var size = parseNumber(frsize);
  if (count == null || free == null || size == null) return null;
  if (count <= 0 || size <= 0) return null;
  var usedBlocks = count - free;
  if (usedBlocks < 0) usedBlocks = 0;
  var pct = 100 * usedBlocks / count;
  if (pct < 0) pct = 0;
  if (pct > 100) pct = 100;
  return pct;
}

function findTempPath(read) {
  var found = [];
  var i;
  var t;
  for (i = 0; i < HWMON_SCAN; i++) {
    var driver = safeRead(read, "/sys/class/hwmon/hwmon" + i + "/name").replace(/^\s+|\s+$/g, "").toLowerCase();
    if (driver === "coretemp" || driver === "k10temp" || driver === "x86_pkg_temp") {
      found.push({ driver: driver, index: i });
    }
  }
  var pass;
  var order = ["coretemp", "k10temp", "x86_pkg_temp"];
  for (pass = 0; pass < order.length; pass++) {
    for (i = 0; i < found.length; i++) {
      if (found[i].driver !== order[pass]) continue;
      var base = "/sys/class/hwmon/hwmon" + found[i].index;
      if (found[i].driver === "x86_pkg_temp") {
        for (t = 1; t <= 8; t++) {
          var inputPath = base + "/temp" + t + "_input";
          if (parseNumber(safeRead(read, inputPath)) != null) return inputPath;
        }
        continue;
      }
      var limit = found[i].driver === "coretemp" ? TEMP_SCAN : 16;
      for (t = 1; t <= limit; t++) {
        var label = safeRead(read, base + "/temp" + t + "_label");
        if (!packageTempMatch(found[i].driver, label)) continue;
        var path = base + "/temp" + t + "_input";
        if (parseNumber(safeRead(read, path)) != null) return path;
      }
    }
  }
  return "";
}

function runtimePath(card) {
  return "/sys/class/drm/card" + card + "/device/power/runtime_status";
}

function amdBusyPath(card) {
  return "/sys/class/drm/card" + card + "/device/gpu_busy_percent";
}

// A residency read wakes a powered-down device.
function gpuSkipsResidency(status) {
  var text = String(status || "").replace(/^\s+|\s+$/g, "").toLowerCase();
  return text === "suspended" || text === "suspending";
}

function idleCandidatePaths(kind, card) {
  var paths = [];
  var tile;
  var gt;
  if (kind === "xe") {
    for (tile = 0; tile < TILE_SCAN; tile++) {
      for (gt = 0; gt < GT_SCAN; gt++) {
        var base = "/sys/class/drm/card" + card + "/device/tile" + tile + "/gt" + gt + "/gtidle";
        paths.push(base + "/idle_residency_ms");
        paths.push(base + "/name");
      }
    }
    return paths;
  }
  if (kind === "i915") {
    for (gt = 0; gt < GT_SCAN; gt++) {
      paths.push("/sys/class/drm/card" + card + "/gt/gt" + gt + "/rc6_residency_ms");
      paths.push("/sys/class/drm/card" + card + "/device/gt/gt" + gt + "/rc6_residency_ms");
      paths.push("/sys/class/drm/card" + card + "/gt/gt" + gt + "/gtidle/idle_residency_ms");
      paths.push("/sys/class/drm/card" + card + "/device/gt/gt" + gt + "/gtidle/idle_residency_ms");
    }
  }
  return paths;
}

function xeIdle(card, read) {
  var paths = idleCandidatePaths("xe", card);
  var best = null;
  var i;
  for (i = 0; i < paths.length; i += 2) {
    var idlePath = paths[i];
    if (parseNumber(safeRead(read, idlePath)) == null) continue;
    var name = safeRead(read, paths[i + 1]).replace(/^\s+|\s+$/g, "");
    var cand = { path: idlePath, name: name };
    if (name.length >= 3 && name.slice(name.length - 3) === "-rc") return cand;
    if (!best) best = cand;
  }
  return best;
}

function i915Idle(card, read) {
  var paths = idleCandidatePaths("i915", card);
  var i;
  for (i = 0; i < paths.length; i++) {
    if (parseNumber(safeRead(read, paths[i])) != null) return paths[i];
  }
  return "";
}

function amdBusy(card, read) {
  var path = amdBusyPath(card);
  if (safeRead(read, path).replace(/^\s+|\s+$/g, "") === "") return "";
  return path;
}

function resolveGpuIdle(gpu, read) {
  var none = { text: "", path: "" };
  if (!gpu) return none;
  if (gpu.idlePath) return { text: safeRead(read, gpu.idlePath), path: gpu.idlePath };
  if (gpu.kind === "xe") {
    var xe = xeIdle(gpu.card, read);
    if (!xe) return none;
    return { text: safeRead(read, xe.path), path: xe.path };
  }
  if (gpu.kind === "i915") {
    var path = i915Idle(gpu.card, read);
    if (!path) return none;
    return { text: safeRead(read, path), path: path };
  }
  return none;
}

function discoverGpu(read) {
  var candidates = [];
  var card;
  for (card = 0; card < CARD_SCAN; card++) {
    var driver = parseDriver(safeRead(read, "/sys/class/drm/card" + card + "/device/uevent")).toLowerCase();
    if (!driver) continue;
    var status = safeRead(read, runtimePath(card)).replace(/^\s+|\s+$/g, "").toLowerCase();
    var boot = safeRead(read, "/sys/class/drm/card" + card + "/device/boot_vga").replace(/^\s+|\s+$/g, "");
    var discrete = boot !== "1";
    var idlePath = "";
    var busyPath = "";
    var kind = "";
    var deferIdle = false;
    if (gpuSkipsResidency(status) && (driver === "xe" || driver === "i915" || driver === "amdgpu")) {
      candidates.push({
        kind: driver,
        card: card,
        idlePath: "",
        busyPath: driver === "amdgpu" ? amdBusyPath(card) : "",
        deferIdle: driver !== "amdgpu",
        discrete: discrete
      });
      continue;
    }
    if (driver === "xe") {
      var xe = xeIdle(card, read);
      if (xe) {
        kind = "xe";
        idlePath = xe.path;
      }
    } else if (driver === "i915") {
      idlePath = i915Idle(card, read);
      if (idlePath) kind = "i915";
    } else if (driver === "amdgpu") {
      busyPath = amdBusy(card, read);
      if (busyPath) kind = "amdgpu";
    }
    if (!kind) continue;
    candidates.push({
      kind: kind,
      card: card,
      idlePath: idlePath,
      busyPath: busyPath,
      deferIdle: deferIdle,
      discrete: discrete
    });
  }
  if (!candidates.length) return null;
  // boot_vga=1 is the GPU the machine posted with. Prefer it over a
  // discrete card that happens to have a lower index.
  candidates.sort(function(a, b) {
    if (a.discrete !== b.discrete) return a.discrete ? 1 : -1;
    return a.card - b.card;
  });
  return {
    kind: candidates[0].kind,
    card: candidates[0].card,
    idlePath: candidates[0].idlePath,
    busyPath: candidates[0].busyPath,
    deferIdle: candidates[0].deferIdle === true
  };
}

function samplePlan(discovered, hasDf) {
  var found = discovered || emptyDiscovery();
  var files = ["/proc/stat", "/proc/meminfo", "/proc/net/dev", "/proc/diskstats"];
  var gated = [];
  var runtime = "";
  if (found.tempPath) files.push(found.tempPath);
  if (found.batteryCapacityPath) files.push(found.batteryCapacityPath);
  if (found.batteryStatusPath) files.push(found.batteryStatusPath);
  if (!hasDf && found.btrfs) {
    if (found.diskSizePath) files.push(found.diskSizePath);
    files.push(found.btrfs.dataPath);
    files.push(found.btrfs.dataFallback);
    files.push(found.btrfs.metaPath);
    files.push(found.btrfs.metaFallback);
    files.push(found.btrfs.systemPath);
    files.push(found.btrfs.systemFallback);
  }
  var gpu = found.gpu;
  if (gpu && gpu.kind) {
    runtime = runtimePath(gpu.card);
    if (gpu.kind === "amdgpu") {
      if (gpu.busyPath) gated.push(gpu.busyPath);
    } else if (gpu.kind === "xe" || gpu.kind === "i915") {
      if (gpu.idlePath) gated.push(gpu.idlePath);
      else gated = gated.concat(idleCandidatePaths(gpu.kind, gpu.card));
    }
  }
  return { files: files, gated: gated, runtime: runtime };
}

// A path absent from a sample no longer exists: the probe reports a file that
// it cannot read as empty. The wait stops a rescan on every sample when the
// scan itself keeps finding a path that does not last.
function pathGone(found, dump, ageMs) {
  if (!found || !(ageMs >= REDISCOVER_MS)) return false;
  function gone(path) {
    return !!path && !Object.prototype.hasOwnProperty.call(dump.files, path);
  }
  if (gone(found.tempPath)) return true;
  if (gone(found.batteryCapacityPath) && gone(found.batteryStatusPath)) return true;
  var gpu = found.gpu;
  return !!gpu && !gpuSkipsResidency(dump.files[runtimePath(gpu.card)]) &&
    (gone(gpu.idlePath) || gone(gpu.busyPath));
}

function discoverBattery(read) {
  var i;
  for (i = 0; i < BAT_SCAN; i++) {
    var capPath = "/sys/class/power_supply/BAT" + i + "/capacity";
    var statusPath = "/sys/class/power_supply/BAT" + i + "/status";
    var cap = safeRead(read, capPath);
    var status = safeRead(read, statusPath);
    if (parseNumber(cap) == null && status.replace(/^\s+|\s+$/g, "") === "") continue;
    return { capacityPath: capPath, statusPath: statusPath };
  }
  return { capacityPath: "", statusPath: "" };
}

function discoverDisk(read, root) {
  var source = unescapeMount(root);
  var dmMap = {};
  if (source.indexOf("/dev/mapper/") === 0) {
    var i;
    for (i = 0; i < DM_SCAN; i++) {
      var name = safeRead(read, "/sys/class/block/dm-" + i + "/dm/name").replace(/^\s+|\s+$/g, "");
      if (name) dmMap[name] = "dm-" + i;
    }
  }
  var diskName = diskstatsName(source, dmMap);
  return {
    diskName: diskName,
    diskSizePath: diskName ? "/sys/class/block/" + diskName + "/size" : ""
  };
}

function matchBtrfs(uuids, diskName, read) {
  if (!diskName) return null;
  var list = uuids || [];
  var i;
  for (i = 0; i < list.length; i++) {
    var uuid = String(list[i] || "");
    if (!looksLikeUuid(uuid)) continue;
    var probe = "/sys/fs/btrfs/" + uuid + "/devices/" + diskName + "/size";
    if (safeRead(read, probe).replace(/^\s+|\s+$/g, "") === "") continue;
    var base = "/sys/fs/btrfs/" + uuid + "/allocation/";
    return {
      uuid: uuid,
      dataPath: base + "data/disk_used",
      metaPath: base + "metadata/disk_used",
      systemPath: base + "system/disk_used",
      dataFallback: base + "data/bytes_used",
      metaFallback: base + "metadata/bytes_used",
      systemFallback: base + "system/bytes_used"
    };
  }
  return null;
}

function discoverPaths(read, uuids, root) {
  try {
    var disk = discoverDisk(read, root);
    var battery = discoverBattery(read);
    return {
      tempPath: findTempPath(read),
      gpu: discoverGpu(read),
      batteryCapacityPath: battery.capacityPath,
      batteryStatusPath: battery.statusPath,
      diskName: disk.diskName,
      diskSizePath: disk.diskSizePath,
      btrfs: matchBtrfs(uuids, disk.diskName, read)
    };
  } catch (e) {
    return emptyDiscovery();
  }
}

function nullCores(cpu) {
  var cores = [];
  var list = cpu && cpu.cores ? cpu.cores : [];
  var i;
  for (i = 0; i < list.length; i++) cores.push(null);
  return cores;
}

function assemble(input, prev, nowMs) {
  try {
    return assembleInner(input || {}, prev || null, nowMs);
  } catch (e) {
    return { view: prev && prev.view ? cloneView(prev.view) : emptyView(), prev: prev || null };
  }
}

function assembleInner(input, prev, nowMs) {
  var now = Number(nowMs);
  if (!isFinite(now)) now = 0;
  var previousView = prev && prev.view ? cloneView(prev.view) : emptyView();
  var cpuReady = !!(prev && prev.cpu && rateReady(prev.cpuAt, now));
  var cpuKeep = !!(prev && prev.cpu && tooSoon(prev.cpuAt, now));

  var cpu = parseProcStat(input.stat);
  var cpuPercentTotal = null;
  var cores = [];
  if (input.cpuOnly && !cpu) {
    return { view: previousView, prev: prev };
  }
  if (cpuReady && cpu) {
    var deltas = cpuDeltas(prev.cpu, cpu);
    cpuPercentTotal = deltas.total;
    cores = deltas.cores;
  } else if (!cpuReady && prev && prev.view && input.cpuOnly) {
    cpuPercentTotal = previousView.cpuPercent;
    cores = previousView.cores;
  } else if (!cpu || cpuKeep) {
    cpuPercentTotal = previousView.cpuPercent;
    cores = previousView.cores;
  } else {
    cpuPercentTotal = null;
    cores = nullCores(cpu);
  }

  if (input.cpuOnly) {
    var cpuView = cloneView(previousView);
    cpuView.cpuPercent = cpuPercentTotal;
    cpuView.cores = cores;
    var kept = clonePrev(prev, cpuView);
    if (cpu) {
      kept.cpu = cpu;
      kept.cpuAt = now;
    }
    kept.view = cpuView;
    return { view: cpuView, prev: kept };
  }

  var mem = parseMeminfo(input.meminfo);
  var tempC = milliToC(input.tempMilli);
  var netAt = input.netAt || now;
  var diskAt = input.diskAt || now;
  var gpuAt = input.gpuAt || now;
  var netKeep = !!(prev && tooSoon(prev.netAt, netAt));
  var diskKeep = !!(prev && tooSoon(prev.diskAt, diskAt));
  var netRx = null;
  var netTx = null;
  var diskRead = null;
  var diskWrite = null;
  var parsedNet = parseNetDev(input.netdev, input.netHardware);
  var parsedDisk = parseDiskstats(input.diskstats);
  if (netKeep) {
    netRx = previousView.netRx;
    netTx = previousView.netTx;
  } else if (prev) {
    var rates = netRates(prev.net, parsedNet, ageMs(prev.netAt, netAt));
    netRx = rates.rxBps;
    netTx = rates.txBps;
  }
  if (diskKeep) {
    diskRead = previousView.diskRead;
    diskWrite = previousView.diskWrite;
  } else if (prev) {
    var diskRate = diskRates(prev.disk, parsedDisk, ageMs(prev.diskAt, diskAt), input.diskName || "");
    diskRead = diskRate.readBps;
    diskWrite = diskRate.writeBps;
  }

  var gpuPercent = null;
  var gpuState = "pending";
  var kind = String(input.gpuKind || "");
  var idleNow = parseNumber(input.gpuIdle);
  var storedIdle = null;
  var storedIdleAt = null;
  var runtime = String(input.gpuRuntime || "").replace(/^\s+|\s+$/g, "").toLowerCase();
  if (!kind) {
    gpuState = input.gpuPending ? "pending" : "na";
  } else if (gpuSkipsResidency(runtime)) {
    gpuState = "value";
    gpuPercent = 0;
  } else if (kind === "amdgpu") {
    var busy = parseNumber(input.gpuBusy);
    if (busy == null) gpuState = "missing";
    else {
      gpuState = "value";
      gpuPercent = clampPercent(busy);
    }
  } else if (prev && prev.gpuIdle != null && (idleNow == null || tooSoon(prev.gpuAt, gpuAt))) {
    storedIdle = prev.gpuIdle;
    storedIdleAt = prev.gpuAt;
    gpuState = idleNow == null ? "missing" : previousView.gpuState;
    gpuPercent = idleNow == null ? null : previousView.gpuPercent;
  } else if (idleNow == null) {
    gpuState = "missing";
  } else {
    storedIdle = idleNow;
    storedIdleAt = gpuAt;
    if (prev && prev.gpuIdle != null && rateReady(prev.gpuAt, gpuAt)) {
      gpuPercent = gpuBusyFromIdle(prev.gpuIdle, idleNow, ageMs(prev.gpuAt, gpuAt));
      gpuState = gpuPercent == null ? "missing" : "value";
    }
  }

  var battery = null;
  if (input.batteryPresent) {
    var cap = parseNumber(input.batteryCapacity);
    var status = String(input.batteryStatus || "").replace(/^\s+|\s+$/g, "");
    battery = {
      percent: cap == null ? null : clampPercent(cap),
      status: status
    };
  }

  var diskPercent = parseDfUsage(input.dfText);
  if (diskPercent == null) {
    diskPercent = btrfsPercent(input.diskSize, input.btrfsData, input.btrfsMeta, input.btrfsSystem);
  }

  var view = {
    cpuPercent: cpuPercentTotal,
    cores: cores,
    tempC: tempC,
    memUsed: mem.used,
    memTotal: mem.total,
    memPercent: mem.percent,
    gpuPercent: gpuPercent,
    gpuState: gpuState,
    netRx: netRx,
    netTx: netTx,
    diskRead: diskRead,
    diskWrite: diskWrite,
    diskPercent: diskPercent,
    battery: battery
  };

  return {
    view: view,
    prev: {
      cpuAt: cpuKeep ? prev.cpuAt : now,
      cpu: cpuKeep ? prev.cpu : cpu,
      netAt: netKeep ? prev.netAt : netAt,
      net: netKeep ? prev.net : parsedNet,
      diskAt: diskKeep ? prev.diskAt : diskAt,
      disk: diskKeep ? prev.disk : parsedDisk,
      gpuAt: storedIdleAt,
      gpuIdle: storedIdle,
      view: view
    }
  };
}

function formatPercent(value) {
  if (value == null || !isFinite(Number(value))) return DASH;
  return Math.round(Number(value)) + "%";
}

function formatTemp(celsius) {
  if (celsius == null || !isFinite(Number(celsius))) return DASH;
  return Math.round(Number(celsius)) + "\u00b0";
}

function formatScaled(bytes, suffix) {
  if (bytes == null || !isFinite(Number(bytes)) || Number(bytes) < 0) return DASH;
  var n = Number(bytes);
  var units = ["B", "KB", "MB", "GB", "TB"];
  var i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  var body;
  if (i === 0) body = String(Math.round(n));
  else if (n >= 10) body = String(Math.round(n));
  else body = n.toFixed(1);
  return body + " " + units[i] + suffix;
}

function formatBytes(bytes) {
  return formatScaled(bytes, "");
}

function formatRate(bps) {
  var text = formatScaled(bps, "/s");
  return text;
}

function formatPair(used, total) {
  if (used == null || total == null) return DASH;
  return formatBytes(used) + " / " + formatBytes(total);
}

function gpuText(state, percent) {
  if (state === "na") return "n/a";
  if (state === "value") return formatPercent(percent);
  return DASH;
}

function batteryText(battery) {
  if (!battery) return "";
  var pct = formatPercent(battery.percent);
  var status = battery.status ? String(battery.status) : "";
  if (!status) return pct;
  if (pct === DASH) return status;
  return pct + "  " + status;
}

if (typeof module !== "undefined") {
  module.exports = {
    DASH: DASH,
    MIN_ELAPSED_MS: MIN_ELAPSED_MS,
    DF_CACHE_MS: DF_CACHE_MS,
    fullWindowCheck: fullWindowCheck,
    backoffMs: backoffMs,
    pathGone: pathGone,
    isFiniteNumber: isFiniteNumber,
    safeRead: safeRead,
    emptyView: emptyView,
    emptyDiscovery: emptyDiscovery,
    cloneView: cloneView,
    ageMs: ageMs,
    rateReady: rateReady,
    clonePrev: clonePrev,
    dropRateBaseline: dropRateBaseline,
    zeroCpu: zeroCpu,
    parseCpuFields: parseCpuFields,
    parseNumber: parseNumber,
    parseProcStat: parseProcStat,
    sumTicks: sumTicks,
    cpuPercent: cpuPercent,
    cpuDeltas: cpuDeltas,
    parseMeminfo: parseMeminfo,
    parseNetDev: parseNetDev,
    indexByName: indexByName,
    netRates: netRates,
    parseDiskstats: parseDiskstats,
    findDev: findDev,
    diskRates: diskRates,
    unescapeMount: unescapeMount,
    diskstatsName: diskstatsName,
    packageTempMatch: packageTempMatch,
    normLabel: normLabel,
    selectPackageTemp: selectPackageTemp,
    milliToC: milliToC,
    parseDriver: parseDriver,
    gpuBusyFromIdle: gpuBusyFromIdle,
    clampPercent: clampPercent,
    looksLikeUuid: looksLikeUuid,
    btrfsPercent: btrfsPercent,
    statvfsPercent: statvfsPercent,
    findTempPath: findTempPath,
    parseDfUsage: parseDfUsage,
    dfCacheFresh: dfCacheFresh,
    parseFileDump: parseFileDump,
    gpuSkipsResidency: gpuSkipsResidency,
    runtimePath: runtimePath,
    amdBusyPath: amdBusyPath,
    idleCandidatePaths: idleCandidatePaths,
    xeIdle: xeIdle,
    i915Idle: i915Idle,
    amdBusy: amdBusy,
    resolveGpuIdle: resolveGpuIdle,
    discoverGpu: discoverGpu,
    samplePlan: samplePlan,
    discoverBattery: discoverBattery,
    discoverDisk: discoverDisk,
    discoverPaths: discoverPaths,
    matchBtrfs: matchBtrfs,
    assemble: assemble,
    assembleInner: assembleInner,
    nullCores: nullCores,
    formatPercent: formatPercent,
    formatTemp: formatTemp,
    formatScaled: formatScaled,
    formatBytes: formatBytes,
    formatRate: formatRate,
    formatPair: formatPair,
    gpuText: gpuText,
    batteryText: batteryText
  };
}
