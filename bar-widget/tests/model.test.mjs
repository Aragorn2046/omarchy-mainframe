import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import nodeFs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const Model = require("../Model.js");
const probe = fileURLToPath(new URL("../probe.sh", import.meta.url));

function runProbe(...args) {
  return execFileSync("bash", [probe, "sample", ...args], { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
}

test("probe accepts only safe regular proc and sys files and caps output", () => {
  const dump = Model.parseFileDump(runProbe(
    "--file", "/proc/meminfo",
    "--file", "/proc/net/dev",
    "--file", "/proc/self/mounts",
    "--file", "/proc/kallsyms",
    "--file", "/etc/passwd",
    "--file", "proc/meminfo",
    "--file", "/proc/../etc/passwd",
    "--file", "/proc/self/root/etc/passwd",
    "--file", "/proc/self/fd",
    "--file", "/proc/meminfo fake",
    "--file", "/proc/meminfo\nF /injected ZmFrZQ=="
  ));
  assert.ok(dump.files["/proc/meminfo"].startsWith("MemTotal:"));
  assert.ok(dump.files["/proc/net/dev"].includes("Inter-"));
  assert.ok(dump.files["/proc/self/mounts"]);
  assert.deepEqual(Object.keys(dump.files).sort(), ["/proc/kallsyms", "/proc/meminfo", "/proc/net/dev", "/proc/self/mounts"]);
  const symbols = nodeFs.readFileSync("/proc/kallsyms", "latin1").slice(0, 65536);
  assert.equal(dump.files["/proc/kallsyms"], symbols.slice(0, symbols.lastIndexOf("\n") + 1));
  assert.ok(Math.abs(dump.times["/proc/meminfo"] - Date.now()) < 5000);
  const hardware = nodeFs.readdirSync("/sys/class/net").filter((name) => nodeFs.existsSync(`/sys/class/net/${name}/device`));
  assert.deepEqual(dump.hardware.sort(), hardware.sort());
});

test("probe drops a cut last line and keeps a file of exactly the limit", async (t) => {
  // A process chooses its own /proc/<pid>/cmdline; bash leaves out the NUL bytes.
  const script = "echo; read -r";
  const base = "bash-c" + script + "bash";
  async function read(text) {
    const child = spawn("bash", ["-c", script, "bash", text]);
    t.after(() => child.kill());
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const file = `/proc/${child.pid}/cmdline`;
    return Model.parseFileDump(runProbe("--file", file)).files[file];
  }
  const room = 65536 - base.length;
  assert.equal(await read("x".repeat(room)), base + "x".repeat(room));
  assert.equal(await read("x".repeat(room + 1)), "");
  assert.equal(await read("one\ntwo\n" + "x".repeat(room)), base + "one\ntwo\n");
  assert.equal(await read("x".repeat(room - 1) + "\ncut"), base + "x".repeat(room - 1) + "\n");
});

test("probe applies each runtime status only to its own GPU paths", async (t) => {
  // A process can set its own /proc/<pid>/comm: a real proc file with chosen text.
  async function status(name) {
    const child = spawn("bash", ["-c", 'printf %s "$1" >/proc/$$/comm; echo; read -r', "bash", name]);
    t.after(() => child.kill());
    await new Promise((resolve) => child.stdout.once("data", resolve));
    return `/proc/${child.pid}/comm`;
  }
  const suspended = await status("suspended");
  const active = await status("active");
  const output = runProbe(
    "--gated", "/proc/cpuinfo",
    "--rt", suspended, "--gated", "/proc/stat",
    "--rt", active, "--gated", "/proc/meminfo",
    "--rt", "/etc/passwd", "--gated", "/proc/uptime",
    "--rt", "/proc/nonexistent-mainframe-status", "--gated", "/proc/loadavg",
    "--rt", suspended, "--gated", "/proc/version"
  );
  assert.deepEqual(Object.keys(Model.parseFileDump(output).files).sort(),
    [active, suspended, "/proc/loadavg", "/proc/meminfo"].sort());
});

test("neither probe mode starts a helper process", () => {
  // An empty PATH makes every external command fail; the output must not change shape.
  const run = (...args) => Model.parseFileDump(execFileSync("/bin/bash", [probe, ...args], { encoding: "utf8", env: { PATH: "/nonexistent" } }));
  assert.ok(run("sample", "--file", "/proc/stat").files["/proc/stat"].startsWith("cpu "));
  const found = run("discover");
  const source = nodeFs.readFileSync("/proc/self/mounts", "utf8").split("\n").find((line) => line.split(" ")[1] === "/")?.split(" ")[0] ?? "";
  assert.equal(found.root, source);
  assert.ok(Object.keys(found.files).every((file) => file.startsWith("/sys/")), "no mount table leaves the probe");
  assert.doesNotMatch(nodeFs.readFileSync(probe, "utf8").replace(/^\s*#.*$/gm, ""), /\$\((?!\()|`|[^|]\|[^|)]*$|&\s*$/m, "no substitution, pipe or background job");
});

test("full window check accepts only the mainframe folder of this installation", (t) => {
  const tmp = nodeFs.mkdtempSync(path.join(os.tmpdir(), "mf-click-"));
  t.after(() => nodeFs.rmSync(tmp, { recursive: true, force: true }));
  const own = path.join(tmp, "plugin", "mainframe");
  const other = path.join(tmp, "other", "mainframe");
  const config = path.join(tmp, ".config", "quickshell");
  for (const dir of [own, other, config]) nodeFs.mkdirSync(dir, { recursive: true });
  for (const dir of [own, other]) nodeFs.writeFileSync(path.join(dir, "shell.qml"), "// ShellId mainframe\n");
  const link = path.join(config, "mainframe");
  const installed = () => {
    const [command, ...args] = Model.fullWindowCheck(own, tmp, "");
    try { execFileSync(command, args); return true; } catch { return false; }
  };
  assert.equal(installed(), false, "nothing installed");
  nodeFs.symlinkSync(own, link);
  assert.equal(installed(), true, "linked by install.sh");
  nodeFs.unlinkSync(link);
  nodeFs.symlinkSync(other, link);
  assert.equal(installed(), false, "link to another checkout");
  nodeFs.unlinkSync(link);
  nodeFs.cpSync(own, link, { recursive: true });
  assert.equal(installed(), false, "unrelated configuration of that name");
  assert.equal(Model.fullWindowCheck(own, "/home/x", "/cfg")[1], "/cfg/quickshell/mainframe");
  assert.deepEqual(Model.fullWindowCheck(own, "", ""), []);
});

function cpuLine(label, user, nice, system, idle, iowait, irq, softirq, steal, guest, guestNice) {
  return [
    label, user, nice, system, idle, iowait || 0, irq || 0, softirq || 0, steal || 0, guest || 0, guestNice || 0
  ].join(" ");
}

function fs(map) {
  return function(path) {
    if (Object.prototype.hasOwnProperty.call(map, path)) return map[path];
    return "";
  };
}

test("parseNumber and empty inputs do not throw", () => {
  assert.equal(Model.parseNumber(" 12 "), 12);
  assert.equal(Model.parseNumber(""), null);
  assert.equal(Model.parseNumber("nope"), null);
  assert.equal(Model.parseNumber(null), null);
  assert.equal(Model.parseProcStat(""), null);
  assert.equal(Model.parseProcStat(null), null);
  assert.equal(Model.parseProcStat("intr 1 2 3\n"), null);
  assert.deepEqual(Model.parseMeminfo(""), { total: null, used: null, available: null, percent: null });
  assert.deepEqual(Model.parseNetDev(""), []);
  assert.deepEqual(Model.parseDiskstats(""), []);
  assert.equal(Model.parseDriver(""), "");
  assert.equal(Model.milliToC(""), null);
  assert.equal(Model.milliToC("nope"), null);
  assert.equal(Model.selectPackageTemp([]), null);
  assert.equal(Model.selectPackageTemp(null), null);
});

test("cpu percent ignores guest jiffies already counted in user", () => {
  const prev = { user: 0, nice: 0, system: 0, idle: 100, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0, guestNice: 0 };
  const next = { user: 50, nice: 0, system: 0, idle: 150, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 50, guestNice: 0 };
  assert.equal(Model.cpuPercent(prev, next), 50);
  assert.equal(Model.sumTicks(next), 200);
});

test("cpu iowait counts as idle", () => {
  const prev = { user: 0, nice: 0, system: 0, idle: 0, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0, guestNice: 0 };
  const next = { user: 0, nice: 0, system: 0, idle: 0, iowait: 100, irq: 0, softirq: 0, steal: 0, guest: 0, guestNice: 0 };
  assert.equal(Model.cpuPercent(prev, next), 0);
});

test("cpu counter reset is unknown and a zero delta is 0", () => {
  const prev = { user: 80, nice: 0, system: 20, idle: 50, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0, guestNice: 0 };
  const reset = { user: 5, nice: 0, system: 0, idle: 10, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0, guestNice: 0 };
  assert.equal(Model.cpuPercent(prev, reset), null);
  const idleReset = { user: 200, nice: 0, system: 20, idle: 10, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0, guestNice: 0 };
  assert.equal(Model.cpuPercent(prev, idleReset), null);
  assert.equal(Model.cpuPercent(prev, prev), 0);
  assert.equal(Model.cpuPercent(null, prev), null);
});

test("per-core deltas keep holes and skip a missing baseline", () => {
  const textA = [
    cpuLine("cpu", 10, 0, 0, 90, 0, 0, 0, 0, 0, 0),
    cpuLine("cpu0", 0, 0, 0, 100),
    cpuLine("cpu2", 10, 0, 0, 90)
  ].join("\n");
  const textB = [
    cpuLine("cpu", 60, 0, 0, 140, 0, 0, 0, 0, 0, 0),
    cpuLine("cpu0", 50, 0, 0, 150),
    cpuLine("cpu2", 10, 0, 0, 190)
  ].join("\n");
  const a = Model.parseProcStat(textA);
  const b = Model.parseProcStat(textB);
  assert.equal(a.coreCount, 3);
  assert.equal(a.cores[1], null);
  const deltas = Model.cpuDeltas(a, b);
  assert.equal(deltas.total, 50);
  assert.equal(deltas.cores[0], 50);
  assert.equal(deltas.cores[1], null);
  assert.equal(deltas.cores[2], 0);
});

test("meminfo used percent and a missing available field", () => {
  const parsed = Model.parseMeminfo("MemTotal:       1000000 kB\nMemAvailable:    250000 kB\n");
  assert.equal(parsed.total, 1000000 * 1024);
  assert.equal(parsed.used, 750000 * 1024);
  assert.equal(parsed.percent, 75);
  const missing = Model.parseMeminfo("MemTotal: 1000 kB\n");
  assert.equal(missing.total, 1000 * 1024);
  assert.equal(missing.used, null);
  assert.equal(missing.percent, null);
});

test("network rates count only hardware interfaces and treat a reset as zero", () => {
  const hardware = ["wlo1"];
  const header = "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n";
  const prev = Model.parseNetDev(header + "    lo: 100 0 0 0 0 0 0 0 50 0 0 0 0 0 0 0\n  wlo1: 1000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0\nbr0: 9000 0 0 0 0 0 0 0 9000 0 0 0 0 0 0 0\n", hardware);
  const next = Model.parseNetDev(header + "    lo: 99999 0 0 0 0 0 0 0 99999 0 0 0 0 0 0 0\n  wlo1: 3000 0 0 0 0 0 0 0 4000 0 0 0 0 0 0 0\nbr0: 99999 0 0 0 0 0 0 0 99999 0 0 0 0 0 0 0\n", hardware);
  assert.deepEqual(Model.netRates(prev, next, 1000), { rxBps: 2000, txBps: 2000 });
  const reset = Model.parseNetDev(header + "  wlo1: 100 0 0 0 0 0 0 0 3000 0 0 0 0 0 0 0\n", hardware);
  assert.deepEqual(Model.netRates(prev, reset, 1000), { rxBps: 0, txBps: 1000 });
  assert.deepEqual(Model.netRates(prev, next, 199), { rxBps: null, txBps: null });
  assert.deepEqual(Model.netRates(null, next, 1000), { rxBps: null, txBps: null });
  const onlyLo = Model.parseNetDev(header + "lo: 1 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0\n", hardware);
  assert.deepEqual(Model.netRates(onlyLo, onlyLo, 1000), { rxBps: null, txBps: null });
});

test("disk rates convert sectors and a reset contributes zero", () => {
  const prev = Model.parseDiskstats(" 253 0 dm-0 1 0 100 0 1 0 50 0 0 0 0\n");
  const next = Model.parseDiskstats(" 253 0 dm-0 2 0 300 0 2 0 80 0 0 0 0\n");
  assert.equal(prev[0].sectorsRead, 100);
  assert.equal(prev[0].sectorsWritten, 50);
  assert.deepEqual(Model.diskRates(prev, next, 1000, "dm-0"), { readBps: 200 * 512, writeBps: 30 * 512 });
  const reset = Model.parseDiskstats(" 253 0 dm-0 0 0 10 0 0 0 10 0 0 0 0\n");
  assert.deepEqual(Model.diskRates(prev, reset, 1000, "dm-0"), { readBps: 0, writeBps: 0 });
  assert.deepEqual(Model.diskRates(prev, next, 1000, "sda"), { readBps: null, writeBps: null });
  assert.deepEqual(Model.diskRates(prev, next, 100, "dm-0"), { readBps: null, writeBps: null });
  assert.deepEqual(Model.diskRates(null, next, 1000, "dm-0"), { readBps: null, writeBps: null });
});

test("diskstats names", () => {
  assert.equal(Model.diskstatsName("/dev/mapper/omarchy_root", { omarchy_root: "dm-0" }), "dm-0");
  assert.equal(Model.diskstatsName("/dev/mapper/omarchy_root", {}), "");
  assert.equal(Model.diskstatsName("/dev/dm-0", {}), "dm-0");
  assert.equal(Model.diskstatsName("/dev/nvme0n1p2", {}), "nvme0n1p2");
  assert.equal(Model.diskstatsName("/dev/disk/by-uuid/abc", {}), "");
  assert.equal(Model.diskstatsName("tmpfs", {}), "");
  assert.equal(Model.diskstatsName("/dev/mapper/name x", { "name x": "dm-2" }), "dm-2");
  assert.equal(Model.unescapeMount("/dev/mapper/name\\040x"), "/dev/mapper/name x");
  assert.equal(Model.unescapeMount("/dev/mapper/foo\\134bar"), "/dev/mapper/foo\\bar");
});

test("btrfs and statvfs percents", () => {
  assert.equal(Model.btrfsPercent(1000, "100000", "20000", "1000"), 100 * 121000 / 512000);
  assert.equal(Model.btrfsPercent("1000\n", "512000", "0", "0"), 100);
  for (const missing of ["", "invalid", null, undefined]) {
    assert.equal(Model.btrfsPercent(1000, missing, "1", "1"), null);
    assert.equal(Model.btrfsPercent(1000, "1", missing, "1"), null);
    assert.equal(Model.btrfsPercent(1000, "1", "1", missing), null);
  }
  assert.equal(Model.btrfsPercent(1000, "1", "-1", "1"), null);
  assert.equal(Model.btrfsPercent(0, "1", "1", "1"), null);
  assert.equal(Model.btrfsPercent(1000, "", "", ""), null);
  assert.equal(Model.btrfsPercent(10, "999999", "0", "0"), 100);
  assert.equal(Model.statvfsPercent(1000, 250, 4096), 75);
  assert.equal(Model.statvfsPercent("1000", "250", "4096"), 75);
  assert.equal(Model.statvfsPercent(1000, 5000, 4096), 0);
  assert.equal(Model.statvfsPercent(0, 0, 4096), null);
  assert.equal(Model.statvfsPercent(null, 1, 1), null);
});

test("package temperature priority", () => {
  const readings = [
    { driver: "k10temp", label: "Tctl", celsius: 70 },
    { driver: "coretemp", label: "Package id  0", celsius: 62 },
    { driver: "x86_pkg_temp", label: "", celsius: 55 }
  ];
  assert.equal(Model.selectPackageTemp(readings), 62);
  assert.equal(Model.selectPackageTemp([
    { driver: "k10temp", label: "Tdie", celsius: 80 },
    { driver: "k10temp", label: "Tctl", celsius: 70 },
    { driver: "x86_pkg_temp", label: "", celsius: 55 }
  ]), 70);
  assert.equal(Model.selectPackageTemp([
    { driver: "coretemp", label: "Package id 1", celsius: 90 },
    { driver: "k10temp", label: "Tdie", celsius: 80 },
    { driver: "x86_pkg_temp", label: "pkg", celsius: 55 }
  ]), 55);
  assert.equal(Model.selectPackageTemp([
    { driver: "zenpower", label: "Tctl", celsius: 40 }
  ]), null);
  assert.equal(Model.packageTempMatch("coretemp", "PACKAGE ID 0"), true);
  assert.equal(Model.packageTempMatch("k10temp", "Tctl"), true);
  assert.equal(Model.packageTempMatch("k10temp", "Tdie"), false);
  assert.equal(Model.milliToC("62000"), 62);
  assert.equal(Model.milliToC(" 61000 \n"), 61);
});

test("driver parse and gpu idle delta", () => {
  assert.equal(Model.parseDriver("PCI_SLOT_NAME=0000:00:02.0\nDRIVER=xe\n"), "xe");
  assert.equal(Model.parseDriver("driver=xe\n"), "");
  assert.equal(Model.gpuBusyFromIdle(1000, 1500, 1000), 50);
  assert.equal(Model.gpuBusyFromIdle(1500, 1000, 1000), null);
  assert.equal(Model.gpuBusyFromIdle(null, 1000, 1000), null);
  assert.equal(Model.gpuBusyFromIdle(0, 1000, 0), null);
  assert.equal(Model.gpuBusyFromIdle(0, 5000, 1000), 0);
});

test("discoverPaths handles a missing tree and a real layout", () => {
  const empty = Model.discoverPaths(fs({}), ["not-a-uuid"]);
  assert.equal(empty.tempPath, "");
  assert.equal(empty.gpu, null);
  assert.equal(empty.batteryCapacityPath, "");
  assert.equal(empty.batteryStatusPath, "");
  assert.equal(empty.diskName, "");
  assert.equal(empty.btrfs, null);

  const throwing = Model.discoverPaths(function() { throw new Error("denied"); }, []);
  assert.equal(throwing.gpu, null);
  assert.equal(throwing.tempPath, "");

  const uuid = "9e534f03-4978-4aff-94c6-1090b31ed604";
  const map = {
    "/sys/class/hwmon/hwmon1/name": "k10temp\n",
    "/sys/class/hwmon/hwmon1/temp1_label": "Tctl\n",
    "/sys/class/hwmon/hwmon1/temp1_input": "70000\n",
    "/sys/class/hwmon/hwmon4/name": "coretemp\n",
    "/sys/class/hwmon/hwmon4/temp1_label": "Package id 0\n",
    "/sys/class/hwmon/hwmon4/temp1_input": "62000\n",
    "/sys/class/drm/card0/device/uevent": "DRIVER=xe\n",
    "/sys/class/drm/card0/device/boot_vga": "1\n",
    "/sys/class/drm/card0/device/tile0/gt0/gtidle/idle_residency_ms": "10\n",
    "/sys/class/drm/card0/device/tile0/gt0/gtidle/name": "gt0\n",
    "/sys/class/drm/card0/device/tile0/gt1/gtidle/idle_residency_ms": "12\n",
    "/sys/class/drm/card0/device/tile0/gt1/gtidle/name": "gt1-rc\n",
    "/sys/class/drm/card1/device/uevent": "DRIVER=nvidia\n",
    "/sys/class/drm/card2/device/uevent": "DRIVER=i915\n",
    "/sys/class/drm/card2/device/boot_vga": "0\n",
    "/sys/class/drm/card2/gt/gt0/rc6_residency_ms": "40\n",
    "/sys/class/power_supply/BAT1/capacity": "\n",
    "/sys/class/power_supply/BAT1/status": "Charging\n",
    "/sys/class/block/dm-0/dm/name": "omarchy_root\n",
    ["/sys/fs/btrfs/" + uuid + "/devices/dm-0/size"]: "1000\n"
  };
  const found = Model.discoverPaths(fs(map), ["bogus", uuid], "/dev/mapper/omarchy_root");
  assert.equal(found.tempPath, "/sys/class/hwmon/hwmon4/temp1_input");
  assert.equal(found.gpu.kind, "xe");
  assert.equal(found.gpu.card, 0);
  assert.equal(found.gpu.idlePath, "/sys/class/drm/card0/device/tile0/gt1/gtidle/idle_residency_ms");
  assert.equal(found.gpu.deferIdle, false);
  assert.equal(found.batteryCapacityPath, "/sys/class/power_supply/BAT1/capacity");
  assert.equal(found.diskName, "dm-0");
  assert.equal(found.btrfs.uuid, uuid);
  assert.equal(found.btrfs.dataPath, "/sys/fs/btrfs/" + uuid + "/allocation/data/disk_used");

  const xeOnly = Model.discoverPaths(fs({
    "/sys/class/drm/card0/device/uevent": "DRIVER=xe\n",
    "/sys/class/drm/card0/device/boot_vga": "1\n",
    "/sys/class/drm/card0/device/tile0/gt0/gtidle/idle_residency_ms": "10\n",
    "/sys/class/drm/card0/device/tile0/gt0/gtidle/name": "gt0\n",
    "/sys/class/drm/card0/device/tile0/gt1/gtidle/idle_residency_ms": "12\n",
    "/sys/class/drm/card0/device/tile0/gt1/gtidle/name": "gt1-rc\n"
  }), []);
  assert.equal(xeOnly.gpu.idlePath, "/sys/class/drm/card0/device/tile0/gt1/gtidle/idle_residency_ms");

  const partition = Model.discoverPaths(fs({}), [], "/dev/nvme0n1p2");
  assert.equal(partition.diskName, "nvme0n1p2");
  assert.equal(partition.btrfs, null);

  const byUuid = Model.discoverPaths(fs({}), [uuid], "/dev/disk/by-uuid/abc");
  assert.equal(byUuid.diskName, "");
  assert.equal(Model.looksLikeUuid(uuid), true);
  assert.equal(Model.looksLikeUuid("bogus"), false);
  assert.equal(Model.matchBtrfs([uuid], "", fs(map)), null);
});

test("assemble missing files, gpu states, battery, and counter resets", () => {
  const first = Model.assemble({}, null, 1000);
  assert.equal(first.view.cpuPercent, null);
  assert.equal(first.view.gpuState, "na");
  assert.equal(first.view.battery, null);
  assert.equal(first.view.memUsed, null);
  assert.equal(first.view.netRx, null);
  assert.equal(first.view.diskPercent, null);

  const statA = cpuLine("cpu", 0, 0, 0, 100, 0, 0, 0, 0, 0, 0) + "\n" + cpuLine("cpu0", 0, 0, 0, 100) + "\n";
  const statB = cpuLine("cpu", 50, 0, 0, 150, 0, 0, 0, 0, 50, 0) + "\n" + cpuLine("cpu0", 50, 0, 0, 150) + "\n";
  const baseline = Model.assemble({
    stat: statA,
    meminfo: "MemTotal: 1000 kB\nMemAvailable: 250 kB\n",
    netHardware: ["wlo1"],
    netdev: "wlo1: 1000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0\nlo: 9 0 0 0 0 0 0 0 9 0 0 0 0 0 0 0\n",
    diskstats: "253 0 dm-0 0 0 100 0 0 0 50 0\n",
    diskName: "dm-0",
    tempMilli: "62000",
    gpuKind: "xe",
    gpuIdle: "1000",
    batteryPresent: true,
    batteryCapacity: "0",
    batteryStatus: "Discharging",
    diskSize: "1000",
    btrfsData: "51200",
    btrfsMeta: "0",
    btrfsSystem: "0"
  }, null, 0);
  assert.equal(baseline.view.cpuPercent, null);
  assert.equal(baseline.view.gpuState, "pending");
  assert.equal(baseline.view.tempC, 62);
  assert.equal(baseline.view.battery.percent, 0);
  assert.equal(baseline.view.battery.status, "Discharging");
  assert.equal(baseline.view.netRx, null);
  assert.equal(baseline.view.diskPercent, 10);

  const second = Model.assemble({
    stat: statB,
    meminfo: "MemTotal: 1000 kB\nMemAvailable: 250 kB\n",
    netHardware: ["wlo1"],
    netdev: "wlo1: 3000 0 0 0 0 0 0 0 4000 0 0 0 0 0 0 0\nlo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0\n",
    diskstats: "253 0 dm-0 0 0 300 0 0 0 80 0\n",
    diskName: "dm-0",
    tempMilli: "63000",
    gpuKind: "xe",
    gpuIdle: "1500",
    batteryPresent: true,
    batteryCapacity: "150",
    batteryStatus: "Full",
    diskSize: "1000",
    btrfsData: "51200",
    btrfsMeta: "0",
    btrfsSystem: "0"
  }, baseline.prev, 1000);
  assert.equal(second.view.cpuPercent, 50);
  assert.equal(second.view.cores[0], 50);
  assert.equal(second.view.gpuState, "value");
  assert.equal(second.view.gpuPercent, 50);
  assert.equal(second.view.netRx, 2000);
  assert.equal(second.view.netTx, 2000);
  assert.equal(second.view.diskRead, 200 * 512);
  assert.equal(second.view.diskWrite, 30 * 512);
  assert.equal(second.view.battery.percent, 100);

  const reset = Model.assemble({
    stat: cpuLine("cpu", 1, 0, 0, 1) + "\n",
    gpuKind: "xe",
    gpuIdle: "10",
    netHardware: ["wlo1"],
    netdev: "wlo1: 10 0 0 0 0 0 0 0 10 0 0 0 0 0 0 0\n",
    diskstats: "253 0 dm-0 0 0 1 0 0 0 1 0\n",
    diskName: "dm-0"
  }, second.prev, 2000);
  assert.equal(reset.view.cpuPercent, null);
  assert.equal(reset.view.gpuState, "missing");
  assert.equal(reset.view.netRx, 0);
  assert.equal(reset.view.diskRead, 0);

  const amd = Model.assemble({ gpuKind: "amdgpu", gpuBusy: "37" }, null, 5);
  assert.equal(amd.view.gpuState, "value");
  assert.equal(amd.view.gpuPercent, 37);
  const amdMissing = Model.assemble({ gpuKind: "amdgpu", gpuBusy: "" }, null, 5);
  assert.equal(amdMissing.view.gpuState, "missing");
  const noGpu = Model.assemble({ gpuKind: "" }, null, 5);
  assert.equal(noGpu.view.gpuState, "na");

  const unreadableBattery = Model.assemble({
    batteryPresent: true,
    batteryCapacity: "",
    batteryStatus: ""
  }, null, 5);
  assert.deepEqual(unreadableBattery.view.battery, { percent: null, status: "" });
  assert.equal(Model.assemble({ batteryPresent: false }, null, 5).view.battery, null);
});

test("cpu-only sampling and dropping rate baselines", () => {
  const seeded = Model.assemble({
    stat: cpuLine("cpu", 0, 0, 0, 100) + "\n",
    meminfo: "MemTotal: 2048 kB\nMemAvailable: 1024 kB\n",
    gpuKind: "xe",
    gpuIdle: "1000",
    netHardware: ["wlo1"],
    netdev: "wlo1: 1000 0 0 0 0 0 0 0 1000 0 0 0 0 0 0 0\n",
    diskstats: "8 0 sda 0 0 10 0 0 0 10 0\n",
    diskName: "sda"
  }, null, 0);
  const rated = Model.assemble({
    stat: cpuLine("cpu", 25, 0, 0, 175) + "\n",
    meminfo: "MemTotal: 2048 kB\nMemAvailable: 1024 kB\n",
    gpuKind: "xe",
    gpuIdle: "1500",
    netHardware: ["wlo1"],
    netdev: "wlo1: 3048 0 0 0 0 0 0 0 2024 0 0 0 0 0 0 0\n",
    diskstats: "8 0 sda 0 0 20 0 0 0 10 0\n",
    diskName: "sda"
  }, seeded.prev, 1000);
  assert.equal(rated.view.gpuState, "value");
  assert.ok(rated.view.netRx > 0);

  const kept = Model.dropRateBaseline(rated.prev);
  assert.equal(kept.view.cpuPercent, rated.view.cpuPercent);
  assert.equal(kept.cpu, null);
  assert.equal(kept.cpuAt, null);
  assert.equal(kept.net, null);
  assert.equal(kept.disk, null);
  assert.equal(kept.gpuIdle, null);
  assert.equal(kept.view.netRx, null);
  assert.equal(kept.view.diskRead, null);
  assert.equal(kept.view.gpuState, "pending");
  assert.equal(kept.view.memTotal, rated.view.memTotal);
  assert.equal(Model.dropRateBaseline(null), null);

  const cpuOnly = Model.assemble({
    stat: cpuLine("cpu", 50, 0, 0, 250) + "\n",
    cpuOnly: true,
    meminfo: "MemTotal: 1 kB\nMemAvailable: 0 kB\n"
  }, kept, 3000);
  assert.equal(cpuOnly.view.memTotal, rated.view.memTotal);
  assert.equal(cpuOnly.view.netRx, null);
  assert.ok(cpuOnly.view.cpuPercent > 0);
  assert.equal(cpuOnly.prev.net, null);

  const broken = Model.assemble({ stat: "", cpuOnly: true }, kept, 4000);
  assert.deepEqual(broken.view, kept.view);
  assert.equal(broken.prev, kept);

  const fullMiss = Model.assemble({ stat: "" }, rated.prev, rated.prev.cpuAt + 1000);
  assert.equal(fullMiss.view.cpuPercent, rated.view.cpuPercent);
});

test("cpu-only sample does not move net, disk, or gpu baselines", () => {
  const statA = cpuLine("cpu", 0, 0, 0, 100) + "\n";
  const statB = cpuLine("cpu", 50, 0, 0, 150) + "\n";
  const statC = cpuLine("cpu", 80, 0, 0, 270) + "\n";
  const first = Model.assemble({
    stat: statA,
    netHardware: ["wlo1"],
    netdev: "wlo1: 1000 0 0 0 0 0 0 0 1000 0 0 0 0 0 0 0\n",
    diskstats: "8 0 sda 0 0 100 0 0 0 40 0\n",
    diskName: "sda",
    gpuKind: "xe",
    gpuIdle: "1000"
  }, null, 0);
  const second = Model.assemble({
    stat: statB,
    netHardware: ["wlo1"],
    netdev: "wlo1: 5000 0 0 0 0 0 0 0 3000 0 0 0 0 0 0 0\n",
    diskstats: "8 0 sda 0 0 300 0 0 0 50 0\n",
    diskName: "sda",
    gpuKind: "xe",
    gpuIdle: "1500"
  }, first.prev, 1000);
  assert.equal(second.prev.cpuAt, 1000);
  assert.equal(second.prev.netAt, 1000);
  assert.equal(second.prev.diskAt, 1000);
  assert.equal(second.prev.gpuAt, 1000);
  assert.equal(second.view.netRx, 4000);
  assert.equal(second.view.gpuPercent, 50);

  const poisonedNet = "wlo1: 999999 0 0 0 0 0 0 0 999999 0 0 0 0 0 0 0\n";
  const poisonedDisk = "8 0 sda 0 0 999999 0 0 0 999999 0\n";
  const cpuOnly = Model.assemble({
    stat: statC,
    cpuOnly: true,
    netHardware: ["wlo1"],
    netdev: poisonedNet,
    diskstats: poisonedDisk,
    diskName: "sda",
    gpuKind: "xe",
    gpuIdle: "999999"
  }, second.prev, 4000);
  assert.equal(cpuOnly.prev.cpuAt, 4000);
  assert.ok(cpuOnly.view.cpuPercent > 0);
  assert.equal(cpuOnly.prev.netAt, 1000);
  assert.equal(cpuOnly.prev.diskAt, 1000);
  assert.equal(cpuOnly.prev.gpuAt, 1000);
  assert.equal(cpuOnly.prev.gpuIdle, 1500);
  assert.equal(cpuOnly.prev.net[0].rxBytes, 5000);
  assert.equal(cpuOnly.prev.disk[0].sectorsRead, 300);
  assert.equal(cpuOnly.view.netRx, second.view.netRx);
  assert.equal(cpuOnly.view.diskRead, second.view.diskRead);
  assert.equal(cpuOnly.view.gpuPercent, second.view.gpuPercent);

  // 100ms after the cpu-only tick CPU keeps its baseline and last figure.
  // Net, disk, and GPU still measure from t=1000.
  const full = Model.assemble({
    stat: statC,
    netHardware: ["wlo1"],
    netdev: "wlo1: 8100 0 0 0 0 0 0 0 3000 0 0 0 0 0 0 0\n",
    diskstats: "8 0 sda 0 0 610 0 0 0 50 0\n",
    diskName: "sda",
    gpuKind: "xe",
    gpuIdle: "1810"
  }, cpuOnly.prev, 4100);
  assert.equal(full.view.cpuPercent, cpuOnly.view.cpuPercent);
  assert.equal(full.prev.cpuAt, 4000);
  assert.equal(full.view.netRx, 1000);
  assert.equal(full.view.diskRead, 51200);
  assert.equal(full.view.gpuState, "value");
  assert.equal(full.view.gpuPercent, 90);
  assert.equal(full.prev.netAt, 4100);
  assert.equal(full.prev.gpuIdle, 1810);
});

test("df usage is preferred and btrfs remains the fallback", () => {
  assert.equal(Model.parseDfUsage(""), null);
  assert.equal(Model.parseDfUsage("1B-blocks Used\n"), null);
  assert.equal(Model.parseDfUsage("   1B-blocks         Used\n1000 250\n"), 25);
  assert.equal(Model.parseDfUsage("0 1\n"), null);
  assert.equal(Model.parseDfUsage("100 150\n"), 100);
  assert.equal(Model.parseDfUsage("100 -1\n"), null);
  assert.equal(Model.dfCacheFresh(0, 29999), true);
  assert.equal(Model.dfCacheFresh(0, 30000), false);
  assert.equal(Model.dfCacheFresh(null, 10), false);
  assert.equal(Model.dfCacheFresh(20, 10), false);
  assert.equal(Model.DF_CACHE_MS, 30000);

  const mixed = Model.assemble({
    dfText: "1B-blocks Used\n1000 250\n",
    diskSize: "1000",
    btrfsData: "512000",
    btrfsMeta: "0",
    btrfsSystem: "0"
  }, null, 0);
  assert.equal(mixed.view.diskPercent, 25);

  const fallback = Model.assemble({
    dfText: "",
    diskSize: "1000",
    btrfsData: "51200",
    btrfsMeta: "0",
    btrfsSystem: "0"
  }, null, 0);
  assert.equal(fallback.view.diskPercent, 10);
});

test("boot gpu wins and a suspended gpu skips residency", () => {
  const boot = Model.discoverPaths(fs({
    "/sys/class/drm/card0/device/uevent": "DRIVER=i915\n",
    "/sys/class/drm/card0/device/boot_vga": "0\n",
    "/sys/class/drm/card0/gt/gt0/rc6_residency_ms": "40\n",
    "/sys/class/drm/card1/device/uevent": "DRIVER=xe\n",
    "/sys/class/drm/card1/device/boot_vga": "1\n",
    "/sys/class/drm/card1/device/tile0/gt0/gtidle/idle_residency_ms": "10\n",
    "/sys/class/drm/card1/device/tile0/gt0/gtidle/name": "gt0-rc\n"
  }), []);
  assert.equal(boot.gpu.kind, "xe");
  assert.equal(boot.gpu.card, 1);
  assert.equal(boot.gpu.idlePath, "/sys/class/drm/card1/device/tile0/gt0/gtidle/idle_residency_ms");

  const i915 = Model.discoverPaths(fs({
    "/sys/class/drm/card2/device/uevent": "DRIVER=i915\n",
    "/sys/class/drm/card2/device/boot_vga": "1\n",
    "/sys/class/drm/card2/gt/gt0/rc6_residency_ms": "40\n"
  }), []);
  assert.equal(i915.gpu.kind, "i915");
  assert.equal(i915.gpu.idlePath, "/sys/class/drm/card2/gt/gt0/rc6_residency_ms");

  let residencyReads = 0;
  const suspended = Model.discoverPaths(function(path) {
    if (path.indexOf("residency") !== -1 || path.indexOf("gtidle") !== -1 || path.indexOf("gpu_busy_percent") !== -1) {
      residencyReads += 1;
    }
    const map = {
      "/sys/class/drm/card0/device/uevent": "DRIVER=xe\n",
      "/sys/class/drm/card0/device/boot_vga": "1\n",
      "/sys/class/drm/card0/device/power/runtime_status": "suspended\n",
      "/sys/class/drm/card0/device/tile0/gt0/gtidle/idle_residency_ms": "10\n",
      "/sys/class/drm/card0/device/tile0/gt0/gtidle/name": "gt0-rc\n"
    };
    return Object.prototype.hasOwnProperty.call(map, path) ? map[path] : "";
  }, []);
  assert.equal(residencyReads, 0);
  assert.equal(suspended.gpu.kind, "xe");
  assert.equal(suspended.gpu.card, 0);
  assert.equal(suspended.gpu.idlePath, "");
  assert.equal(suspended.gpu.deferIdle, true);
  assert.equal(Model.gpuSkipsResidency("suspended"), true);
  assert.equal(Model.gpuSkipsResidency("suspending"), true);
  assert.equal(Model.gpuSkipsResidency("active"), false);
  assert.equal(Model.gpuSkipsResidency(""), false);
  assert.equal(Model.gpuSkipsResidency("unsupported"), false);
  assert.equal(Model.gpuSkipsResidency("resuming"), false);
  assert.equal(Model.gpuSkipsResidency("other"), false);

  const idleView = Model.assemble({
    gpuKind: "xe",
    gpuRuntime: "suspended\n",
    gpuIdle: "99999"
  }, null, 1000);
  assert.equal(idleView.view.gpuState, "value");
  assert.equal(idleView.view.gpuPercent, 0);
  assert.equal(idleView.prev.gpuIdle, null);

  const active = Model.discoverPaths(fs({
    "/sys/class/drm/card0/device/uevent": "DRIVER=xe\n",
    "/sys/class/drm/card0/device/boot_vga": "1\n",
    "/sys/class/drm/card0/device/power/runtime_status": "active\n",
    "/sys/class/drm/card0/device/tile0/gt0/gtidle/idle_residency_ms": "10\n",
    "/sys/class/drm/card0/device/tile0/gt0/gtidle/name": "gt0-rc\n"
  }), []);
  assert.equal(active.gpu.deferIdle, false);
  assert.equal(active.gpu.idlePath, "/sys/class/drm/card0/device/tile0/gt0/gtidle/idle_residency_ms");

  const plan = Model.samplePlan(suspended, false);
  assert.equal(plan.runtime, "/sys/class/drm/card0/device/power/runtime_status");
  assert.ok(plan.gated.indexOf("/sys/class/drm/card0/device/tile0/gt0/gtidle/idle_residency_ms") >= 0);
  assert.equal(plan.files.indexOf("/sys/class/drm/card0/device/tile0/gt0/gtidle/idle_residency_ms"), -1);
  assert.ok(plan.files.indexOf("/proc/stat") >= 0);

  const fresh = Model.samplePlan({
    tempPath: "",
    gpu: active.gpu,
    batteryCapacityPath: "",
    batteryStatusPath: "",
    diskName: "dm-0",
    diskSizePath: "/sys/class/block/dm-0/size",
    btrfs: {
      dataPath: "/data",
      dataFallback: "/data-fb",
      metaPath: "/meta",
      metaFallback: "/meta-fb",
      systemPath: "/sys",
      systemFallback: "/sys-fb"
    }
  }, true);
  assert.equal(fresh.files.indexOf("/data"), -1);
  assert.equal(fresh.gated.length, 1);
  assert.equal(fresh.gated[0], active.gpu.idlePath);
});

test("rates use the time beside each counter and keep a baseline that is too fresh", () => {
  const sample = (rx, sectors, idle, at) => ({
    netHardware: ["wlo1"],
    netdev: `wlo1: ${rx} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`, netAt: at,
    diskstats: `8 0 sda 0 0 ${sectors} 0 0 0 0 0\n`, diskAt: at, diskName: "sda",
    gpuKind: "xe", gpuIdle: String(idle), gpuAt: at
  });
  const first = Model.assemble(sample(0, 0, 0, 1000), null, 1900);
  const soon = Model.assemble(sample(50, 5, 50, 1100), first.prev, 1950);
  assert.equal(soon.prev.netAt, 1000);
  assert.equal(soon.view.gpuState, "pending");
  const second = Model.assemble(sample(2000, 2000, 1000, 3000), soon.prev, 3900);
  assert.equal(second.view.netRx, 1000);
  assert.equal(second.view.diskRead, 1000 * 512);
  assert.equal(second.view.gpuPercent, 50);
  const setBack = Model.assemble(sample(3000, 3000, 1500, 500), second.prev, 600);
  assert.equal(setBack.view.netRx, null);
  assert.equal(setBack.prev.netAt, 500);
});

test("a missing GPU reading keeps the counter and its time together", () => {
  const read = (idle, at, prev) => Model.assemble({ gpuKind: "xe", gpuIdle: idle }, prev, at);
  const first = read("1000", 1000, null);
  const missing = read("", 3000, first.prev);
  assert.equal(missing.view.gpuState, "missing");
  assert.equal(read("3000", 5000, missing.prev).view.gpuPercent, 50);
});

test("discovery runs again only when a known path is gone", () => {
  const rt = "/sys/class/drm/card0/device/power/runtime_status";
  const found = { tempPath: "/t", batteryCapacityPath: "/c", batteryStatusPath: "/s", gpu: { kind: "xe", card: 0, idlePath: "/i", busyPath: "" } };
  const gone = (files, age = 60000) => Model.pathGone(found, { files }, age);
  assert.equal(gone({ "/t": "", "/s": "", "/i": "", [rt]: "" }), false);
  assert.equal(gone({ "/s": "", "/i": "" }), true);
  assert.equal(gone({ "/s": "", "/i": "" }, 1000), false);
  assert.equal(gone({ "/t": "", "/i": "" }), true);
  assert.equal(gone({ "/t": "", "/s": "" }), true);
  assert.equal(gone({ "/t": "", "/s": "", [rt]: "suspended\n" }), false);
  assert.equal(Model.pathGone(null, { files: {} }, 60000), false);
  assert.deepEqual([1, 2, 3, 9].map(Model.backoffMs), [4000, 8000, 16000, 60000]);
});

test("file dump keeps the latest batch and restores bytes", () => {
  const dump = Model.parseFileDump("MARK 1\nF 1 /old stale\nMARK 1\nNET wlo1\nROOT /dev/a\\040b\nDIR 9e53-1\n" +
    "F 2500 /proc/stat cpu  1\\n a\\\\nb\\n\nF 3 /empty \n");
  assert.deepEqual(dump, {
    files: { "/proc/stat": "cpu  1\n a\\nb\n", "/empty": "" },
    times: { "/proc/stat": 2.5, "/empty": 0.003 },
    uuids: ["9e53-1"], hardware: ["wlo1"], root: "/dev/a\\040b"
  });
  assert.deepEqual(Model.parseFileDump("").files, {});
});

test("a device name with the batch mark keeps the records before it", () => {
  const name = "/sys/class/block/dm-0/dm/name";
  const dump = Model.parseFileDump(`MARK 1\nROOT /dev/dm-0\nF 1 /proc/stat cpu 1\nF 2 ${name} BENCHMARK drive\nF 3 /proc/meminfo x\n`);
  assert.equal(dump.root, "/dev/dm-0");
  assert.deepEqual(dump.files, { "/proc/stat": "cpu 1", [name]: "BENCHMARK drive", "/proc/meminfo": "x" });
});

test("formatters", () => {
  assert.equal(Model.formatPercent(null), Model.DASH);
  assert.equal(Model.formatPercent(0), "0%");
  assert.equal(Model.formatPercent(12.5), "13%");
  assert.equal(Model.formatTemp(61.4), "61\u00b0");
  assert.equal(Model.formatTemp(null), Model.DASH);
  assert.equal(Model.formatBytes(0), "0 B");
  assert.equal(Model.formatBytes(1536), "1.5 KB");
  assert.equal(Model.formatBytes(10240), "10 KB");
  assert.equal(Model.formatBytes(1024), "1.0 KB");
  assert.equal(Model.formatBytes(-1), Model.DASH);
  assert.equal(Model.formatRate(0), "0 B/s");
  assert.equal(Model.formatRate(null), Model.DASH);
  assert.equal(Model.formatPair(null, 10), Model.DASH);
  assert.equal(Model.formatPair(0, 1024), "0 B / 1.0 KB");
  assert.equal(Model.gpuText("na", null), "n/a");
  assert.equal(Model.gpuText("pending", null), Model.DASH);
  assert.equal(Model.gpuText("value", 12.2), "12%");
  assert.equal(Model.gpuText("value", null), Model.DASH);
  assert.equal(Model.batteryText(null), "");
  assert.equal(Model.batteryText({ percent: 100, status: "Full" }), "100%  Full");
  assert.equal(Model.batteryText({ percent: null, status: "" }), Model.DASH);
  assert.equal(Model.batteryText({ percent: null, status: "Full" }), "Full");
  assert.equal(Model.batteryText({ percent: 0, status: "" }), "0%");
});
