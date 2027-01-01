// Remote machine tabs. hosts.json is validated here so a bad alias never
// reaches ssh. The fleet tracks selected, overview, and lingering collectors.

var SSH_ALIAS = /^[A-Za-z0-9._@-]{1,64}$/;
var LINGER_MS = 60000;
var RETRY_MS = 30000;
var PENDING_RETRY_MS = 120000;
var SLOW_MS = 5000;
var UNREACHABLE_FAILURES = 3;
var UNREACHABLE_MS = 180000;
var VIA_AWAY_MS = 30000;
var SHARED_FIRST_LINE_MS = 30000;
var SHARED_SILENCE_MS = 20000;
var SHARED_HEALTHY_MS = 60000;
var SHARED_PAUSE_MS = 600000;
var SHARED_MAX_PAUSE_MS = 14400000;
var SHARED_DIRECT_CONFIRM_MS = 60000;
var USER = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
var IDENTITY = /^(~\/|\/)[A-Za-z0-9._\/@+-]{1,255}$/;
var CONNECTION_KEYS = ["os", "pending", "user", "port", "identity"];

function isArray(value) {
  return Object.prototype.toString.call(value) === "[object Array]";
}

function hostsPath(xdg, home) {
  var base = String(xdg || "").replace(/^\s+|\s+$/g, "");
  if (!base) base = String(home || "") + "/.config";
  if (base.charAt(base.length - 1) === "/") base = base.slice(0, -1);
  return base + "/mainframe/hosts.json";
}

function validName(name) {
  if (typeof name !== "string") return false;
  if (name.length < 1 || name.length > 24) return false;
  var i;
  for (i = 0; i < name.length; i++) {
    var code = name.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

function validAlias(alias) {
  if (typeof alias !== "string" || !SSH_ALIAS.test(alias) || /[\r\n\u2028\u2029]/.test(alias)) return false;
  // ssh parses a leading "-" as an option ("-oProxyCommand", "-F", "-J").
  // The same applies to either side of user@host.
  var parts = alias.split("@");
  var i;
  for (i = 0; i < parts.length; i++) {
    if (parts[i].charAt(0) === "-") return false;
  }
  return true;
}

// Exact argv. The alias is one element after "--". null means "do not start".
function validOptions(host) {
  if (Object.prototype.hasOwnProperty.call(host, "os") && host.os !== "windows") return false;
  if (Object.prototype.hasOwnProperty.call(host, "pending") && typeof host.pending !== "boolean") return false;
  if (Object.prototype.hasOwnProperty.call(host, "share") && (host.os !== "windows" || typeof host.share !== "boolean")) return false;
  if (Object.prototype.hasOwnProperty.call(host, "via") && (host.os !== "windows" || host.share === true || !validAlias(host.via))) return false;
  if (Object.prototype.hasOwnProperty.call(host, "user") && (typeof host.user !== "string" || !USER.test(host.user) || /[\r\n\u2028\u2029]/.test(host.user))) return false;
  if (Object.prototype.hasOwnProperty.call(host, "port") && (typeof host.port !== "number" || !isFinite(host.port) || Math.floor(host.port) !== host.port || host.port < 1 || host.port > 65535)) return false;
  if (Object.prototype.hasOwnProperty.call(host, "identity") && (typeof host.identity !== "string" || !IDENTITY.test(host.identity) || /[\r\n\u2028\u2029]/.test(host.identity) || host.identity.split("/").indexOf("..") >= 0)) return false;
  if (Object.prototype.hasOwnProperty.call(host, "agentCap") && (typeof host.agentCap !== "number" || Math.floor(host.agentCap) !== host.agentCap || host.agentCap < 0 || host.agentCap > 999)) return false;
  if (Object.prototype.hasOwnProperty.call(host, "agentAccounts")) {
    var map = host.agentAccounts;
    if (!map || typeof map !== "object" || isArray(map) || Object.keys(map).length > 32) return false;
    if (Object.keys(map).some(function(key) { return !/^(~\/|\/)/.test(key) || key.length > 200 || key.indexOf("\0") >= 0 || typeof map[key] !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(map[key]) || /[\r\n\u2028\u2029]/.test(map[key]); })) return false;
  }
  return true;
}

function sshArgv(alias, options) {
  if (alias && typeof alias === "object") { options = alias; alias = options.ssh; }
  options = options || {};
  if (!validAlias(alias)) return null;
  if (!validOptions(options)) return null;
  var argv = [
    "ssh",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=2"
  ];
  if (options.port !== undefined) argv.push("-p", String(options.port));
  if (options.user !== undefined) argv.push("-l", options.user);
  if (options.identity !== undefined) argv.push("-i", options.identity, "-o", "IdentitiesOnly=yes");
  argv.push("--", alias);
  return argv.concat(options.os === "windows" ? ["mainframe", "stream"] : ["exec", "python3", "-u", "-", "--remote"]);
}

// Puts that ssh in its own process group, then execs it. No shell.
function sshCommand(alias, options) {
  var argv = sshArgv(alias, options);
  return argv ? processGroupCommand(argv) : null;
}

function processGroupCommand(argv) {
  return [
    "python3", "-c",
    "import os,sys; os.setpgid(0,0); os.execvp(sys.argv[1], sys.argv[1:])"
  ].concat(argv);
}

function validVia(host) {
  return !!host && host.os === undefined && host.pending !== true && host.via === undefined;
}

function streamCommand(job, collectorPath) {
  var host = job.host;
  if (!host || job.ssh !== host.ssh || !validAlias(job.ssh) || !validOptions(host)) return null;
  if (job.via) {
    if (job.via.ssh !== host.via || !validVia(job.via)) return null;
    var argv = sshArgv(job.via);
    if (!argv) return null;
    return processGroupCommand(argv.slice(0, -1).concat(["--shared", job.ssh]));
  }
  if (job.shared && host.share === true)
    return processGroupCommand(["python3", "-u", collectorPath, "--shared", job.ssh]);
  return sshCommand(job.ssh, host);
}

// Keep checking the original process group after its leader has exited.
// A nonzero exit means cleanup was not confirmed and the slot stays reserved.
function groupCleanupCommand(pid, hard) {
  return ["python3", "-c", [
    "import errno,os,signal,sys,time",
    "pid=int(sys.argv[1]); hard=sys.argv[2]=='1'",
    "def send(sig):",
    " try: os.killpg(pid,sig); return True",
    " except ProcessLookupError: return False",
    "if hard: send(signal.SIGKILL)",
    "else: send(signal.SIGTERM)",
    "time.sleep(0.5)",
    "while send(signal.SIGKILL): time.sleep(0.1)"
  ].join("\n"), String(pid), hard ? "1" : "0"];
}

function parseHosts(text, missing) {
  if (missing || text == null || String(text).replace(/^\s+|\s+$/g, "") === "") {
    return { ok: false, hosts: [], hint: true };
  }
  var data = null;
  try {
    data = JSON.parse(String(text));
  } catch (err) {
    return { ok: false, hosts: [], hint: true };
  }
  if (!data || typeof data !== "object" || !isArray(data.hosts)) {
    return { ok: false, hosts: [], hint: true };
  }
  var hosts = [];
  var seen = Object.create(null);
  var rawAliases = Object.create(null);
  var dropped = 0;
  var i;
  for (i = 0; i < data.hosts.length; i++) {
    var item = data.hosts[i];
    if (!item || typeof item !== "object") {
      dropped += 1;
      continue;
    }
    var name = typeof item.name === "string" ? item.name : "";
    var ssh = typeof item.ssh === "string" ? item.ssh : "";
    if (validAlias(ssh)) rawAliases[ssh] = true;
    if (!validName(name) || !validAlias(ssh) || !validOptions(item) || seen[ssh]) {
      dropped += 1;
      continue;
    }
    var host = { name: name, ssh: ssh };
    CONNECTION_KEYS.concat(["agentCap", "agentAccounts", "share", "via"]).forEach(function(key) {
      if (Object.prototype.hasOwnProperty.call(item, key)) host[key] = item[key];
    });
    seen[ssh] = host;
    hosts.push(host);
  }
  var warnings = dropped ? ["Skipped " + dropped + " invalid host " + (dropped === 1 ? "entry" : "entries")] : [];
  hosts.forEach(function(host) {
    if (host.via && !validVia(seen[host.via]))
      warnings.push(host.name + ": via host " + host.via + " unavailable. Using direct SSH.");
  });
  var hint = hosts.length === 0 && dropped > 0;
  return { ok: true, hosts: hosts, rawAliases: rawAliases, hint: hint, warning: warnings.join(" ") };
}

function sanitizeError(line) {
  var text = String(line || "");
  var out = "";
  var i;
  for (i = 0; i < text.length; i++) {
    var code = text.charCodeAt(i);
    if (code < 32 || code === 127) out += " ";
    else out += text.charAt(i);
  }
  out = out.replace(/[ \t]+/g, " ").replace(/^\s+|\s+$/g, "");
  if (out.length > 200) out = out.slice(0, 200);
  return out;
}

function sampleWsl(sample) {
  if (!sample || typeof sample !== "object") return false;
  if (sample.os === "windows") return false;
  if (sample.wsl === true) return true;
  var kernel = String(sample.kernel || "").toLowerCase();
  return kernel.indexOf("microsoft") >= 0 || kernel.indexOf("wsl") >= 0;
}

function createFleet(localName) {
  return {
    localName: localName ? String(localName) : "",
    localWsl: false,
    hosts: [],
    selected: 0,
    overview: false,
    activeSelected: true,
    localOs: "",
    activated: Object.create(null),
    sessions: Object.create(null),
    hint: true
  };
}

function setLocal(fleet, name, wsl) {
  if (!fleet) return;
  if (name) fleet.localName = String(name);
  fleet.localWsl = wsl === true;
}

function selectedHost(fleet) {
  if (!fleet || !(fleet.selected > 0)) return null;
  var host = fleet.hosts[fleet.selected - 1];
  return host || null;
}

function ensureSession(fleet, host) {
  var sessions = fleet.sessions || {};
  fleet.sessions = sessions;
  var found = sessions[host.ssh];
  if (!found) {
    found = {
      name: host.name,
      ssh: host.ssh,
      phase: "idle",
      error: "",
      lastError: "",
      failures: 0,
      lastGood: 0,
      refused: false,
      since: 0,
      lingerUntil: 0,
      retryAt: 0,
      samples: 0,
      wsl: false,
      os: "",
      activated: !!(fleet.activated && fleet.activated[host.ssh]),
      generation: 0
    };
    sessions[host.ssh] = found;
  }
  found.name = host.name;
  found.pending = host.pending === true;
  if (fleet.activated && fleet.activated[host.ssh]) found.activated = true;
  return found;
}

function isPending(host, session) { return !!(host && host.pending === true && !(session && session.activated)); }

function setActivated(fleet, records) {
  fleet.activated = Object.create(null);
  if (records && typeof records === "object" && !isArray(records)) Object.keys(records).forEach(function(key) {
    var record = records[key];
    if (record && (record.os === "linux" || record.os === "windows") && typeof record.at === "number" && isFinite(record.at) && record.at > 0) fleet.activated[key] = record;
  });
  (fleet.hosts || []).forEach(function(host) {
    var session = ensureSession(fleet, host), record = fleet.activated[host.ssh];
    session.activated = !!(record && record.os === (host.os || "linux"));
  });
}

function hostsSame(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  var i;
  for (i = 0; i < a.length; i++) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  }
  return true;
}

function stopSession(session) {
  session.phase = "idle";
  session.lingerUntil = 0;
  session.retryAt = 0;
  session.since = 0;
  if (session.shared) session.shared.attempt = null;
}

function applyConfig(fleet, parsed, now) {
  var next = (parsed && parsed.hosts) ? parsed.hosts : [];
  fleet.hint = !!(parsed && parsed.hint);
  var selectedSsh = "";
  if (fleet.selected > 0 && fleet.hosts && fleet.hosts[fleet.selected - 1]) {
    selectedSsh = fleet.hosts[fleet.selected - 1].ssh;
  }
  if (hostsSame(fleet.hosts, next)) return fleet;
  var keep = Object.create(null);
  var oldHosts = Object.create(null);
  (fleet.hosts || []).forEach(function(host) { oldHosts[host.ssh] = host; });
  var i;
  for (i = 0; i < next.length; i++) {
    keep[next[i].ssh] = true;
    var before = oldHosts[next[i].ssh];
    var existing = fleet.sessions && fleet.sessions[next[i].ssh];
    var connectionChanged = before && CONNECTION_KEYS.some(function(key) { return before[key] !== next[i][key]; });
    var routeChanged = before && (before.via !== next[i].via || (before.share === true) !== (next[i].share === true));
    var oldHub = before && before.via && oldHosts[before.via];
    var newHub = next[i].via && next.find(function(host) { return host.ssh === next[i].via; });
    var hubChanged = !!oldHub !== !!newHub || (oldHub && newHub
      && CONNECTION_KEYS.some(function(key) { return oldHub[key] !== newHub[key]; }));
    var restartVia = hubChanged && existing && existing.shared && existing.shared.route === "shared";
    if (existing && routeChanged) delete existing.shared;
    else if (existing && existing.shared && hubChanged) existing.shared = newSharedState(existing.shared.route);
    if (existing && (connectionChanged || routeChanged || restartVia)) {
      var wasRunning = ["connecting", "connected", "lingering"].indexOf(existing.phase) >= 0;
      var lingerUntil = existing.phase === "lingering" ? existing.lingerUntil : 0;
      stopSession(existing);
      existing.failures = 0; existing.refused = false;
      if (connectionChanged) {
        existing.samples = 0; existing.wsl = false; existing.os = "";
        existing.lastGood = 0;
        delete existing.agentsSupported;
      }
      if (wasRunning) {
        beginConnect(existing, now || 0);
        if (lingerUntil && !fleet.overview && !(fleet.activeSelected !== false && selectedSsh === next[i].ssh)) {
          existing.phase = "lingering"; existing.lingerUntil = lingerUntil;
        }
      }
    }
    var record = fleet.activated[next[i].ssh];
    if (record && record.os !== (next[i].os || "linux")) delete fleet.activated[next[i].ssh];
    if (existing && before && (before.os || "linux") !== (next[i].os || "linux")) existing.activated = false;
  }
  var ssh;
  var sessions = fleet.sessions || {};
  for (ssh in sessions) {
    if (!Object.prototype.hasOwnProperty.call(sessions, ssh)) continue;
    if (!keep[ssh]) {
      stopSession(sessions[ssh]);
      sessions[ssh].activated = false; sessions[ssh].samples = 0;
      sessions[ssh].wsl = false; sessions[ssh].os = ""; sessions[ssh].error = "";
      sessions[ssh].lastError = ""; sessions[ssh].failures = 0;
      sessions[ssh].lastGood = 0; sessions[ssh].refused = false;
      delete sessions[ssh].shared;
    }
  }
  Object.keys(fleet.activated || {}).forEach(function(alias) { if (!keep[alias]) delete fleet.activated[alias]; });
  fleet.hosts = [];
  for (i = 0; i < next.length; i++) {
    fleet.hosts.push(Object.assign({}, next[i]));
    ensureSession(fleet, next[i]);
  }
  // Selection follows the ssh alias. An index would point at a different
  // machine after a reorder or a removal.
  var found = 0;
  if (selectedSsh) {
    for (i = 0; i < fleet.hosts.length; i++) {
      if (fleet.hosts[i].ssh === selectedSsh) found = i + 1;
    }
  }
  fleet.selected = found;
  if (fleet.overview) setOverview(fleet, true, now || 0);
  if (found > 0 && fleet.activeSelected !== false) {
    var session = fleet.sessions[selectedSsh];
    if (session && session.phase === "idle") beginConnect(session, now || 0);
  }
  return fleet;
}

function beginConnect(session, now) {
  session.generation += 1;
  session.phase = "connecting";
  session.since = now;
  session.lingerUntil = 0;
  session.retryAt = 0;
  session.error = "";
  if (session.shared) session.shared.attempt = null;
}

function selectIndex(fleet, index, now) {
  var count = fleet.hosts ? fleet.hosts.length : 0;
  var next = Number(index);
  if (!isFinite(next) || next < 0) next = 0;
  if (next > count) next = count;
  next = Math.floor(next);
  if (next === fleet.selected) return fleet;
  var prev = fleet.selected;
  var prevSsh = null;
  if (prev > 0 && fleet.hosts[prev - 1]) {
    prevSsh = fleet.hosts[prev - 1].ssh;
    var prevSession = fleet.sessions[prevSsh];
    if (prevSession && (prevSession.phase === "connecting" || prevSession.phase === "connected" || prevSession.phase === "lingering")) {
      if (isPending(fleet.hosts[prev - 1], prevSession) && !fleet.overview) stopSession(prevSession);
      else { prevSession.phase = "lingering"; prevSession.lingerUntil = now + LINGER_MS; }
    }
  }
  // The host we just left lingers. The one we are opening stays up.
  // Any older linger stops, so only two collectors run.
  var nextSsh = null;
  if (next > 0 && fleet.hosts[next - 1]) nextSsh = fleet.hosts[next - 1].ssh;
  var i;
  for (i = 0; i < count; i++) {
    var other = fleet.sessions[fleet.hosts[i].ssh];
    if (!other || other.phase !== "lingering" || fleet.overviewLinger) continue;
    if (fleet.hosts[i].ssh === prevSsh || fleet.hosts[i].ssh === nextSsh) continue;
    stopSession(other);
  }
  fleet.selected = next;
  if (next > 0) {
    var host = fleet.hosts[next - 1];
    var session = ensureSession(fleet, host);
    if (session.phase === "lingering" || session.phase === "connected") {
      session.phase = session.samples > 0 ? "connected" : "connecting";
      session.lingerUntil = 0;
      session.retryAt = 0;
    } else if (session.phase !== "connecting" && !(isPending(host, session) && session.retryAt && now < session.retryAt)) {
      beginConnect(session, now);
    }
  }
  return fleet;
}

function cycle(fleet, direction, now) {
  var count = (fleet.hosts ? fleet.hosts.length : 0) + 1;
  if (count < 1) count = 1;
  var step = direction < 0 ? -1 : 1;
  var next = fleet.selected + step;
  if (next < 0) next = count - 1;
  if (next >= count) next = 0;
  return selectIndex(fleet, next, now);
}

// A clock that moves back takes every last reading back by the same step, so
// the known age stays and a dead machine never looks younger.
function followClock(fleet, now) {
  var step = (fleet.clock || 0) - now;
  fleet.clock = now;
  if (!(step > 0)) return;
  Object.keys(fleet.sessions || {}).forEach(function(ssh) {
    var session = fleet.sessions[ssh];
    if (session.lastGood) session.lastGood -= step;
    var shared = session.shared;
    if (shared) {
      if (shared.awaySince !== null) shared.awaySince -= step;
      if (shared.connectedSince !== null) shared.connectedSince -= step;
      if (shared.retryAt !== null) shared.retryAt -= step;
      if (shared.failedRetry) shared.failedRetry.at -= step;
      if (shared.attempt) Object.keys(shared.attempt).forEach(function(key) {
        if (shared.attempt[key] !== null) shared.attempt[key] -= step;
      });
    }
  });
}

function sharedRoute(state, now, ended) {
  var next = Object.assign({}, state);
  var attempt = state.attempt;
  var healthy = attempt && attempt.firstReading !== null
    && attempt.lastReading - attempt.firstReading >= SHARED_HEALTHY_MS;
  if (healthy) {
    next.failures = 0;
    next.pause = SHARED_PAUSE_MS;
    next.retryAt = null;
    next.failedRetry = null;
  }
  if (state.hubInvalid || (state.awaySince !== null && now - state.awaySince >= VIA_AWAY_MS)) {
    next.hubFallback = true;
  } else if (state.connectedSince !== null && now - state.connectedSince >= SHARED_HEALTHY_MS) {
    next.hubFallback = false;
  }
  var silent = attempt && (attempt.firstReading === null
    ? now - attempt.startedAt >= SHARED_FIRST_LINE_MS
    : now - attempt.lastReading >= SHARED_SILENCE_MS);
  var failed = state.route === "shared" && attempt && (silent || (!healthy && (ended || next.hubFallback)));
  if (failed) {
    next.attempt = null;
    next.failures += 1;
    next.failedRetry = next.failures > 2 ? { at: now, previousPause: state.pause } : null;
    next.pause = SHARED_PAUSE_MS;
    if (next.failures >= 2) next.retryAt = now + next.pause;
  }
  if (next.hubFallback || (next.retryAt !== null && now < next.retryAt)) next.route = "direct";
  else if (state.awaySince === null) next.route = "shared";

  return { state: next, failed: !!failed };
}

function newSharedState(route) {
  return { route: route, connectedSince: null, awaySince: null, hubGeneration: null, hubFallback: false,
    failures: 0, retryAt: null, pause: SHARED_PAUSE_MS, attempt: null, failedRetry: null };
}

function updateShared(fleet, host, session, selected, now, ended) {
  if ((!host.via && host.share !== true) || (!session.shared && session.phase === "idle")) return "";
  var hubHost = host.via && fleet.hosts.find(function(item) { return item.ssh === host.via; });
  var hub = host.via && fleet.sessions[host.via];
  var state = session.shared || newSharedState("waiting");
  state.hubInvalid = !!host.via && !validVia(hubHost);
  if (state.hubInvalid || !hub || hub.phase === "idle") {
    state.connectedSince = null;
    state.awaySince = null;
  } else if ((hub.phase === "connected" || hub.phase === "lingering") && hub.lastGood && !reachState(hub, now)) {
    if (state.connectedSince === null || state.hubGeneration !== hub.generation) state.connectedSince = now;
    state.awaySince = null;
    state.hubGeneration = hub.generation;
  } else {
    state.connectedSince = null;
    if (state.awaySince === null) state.awaySince = now;
  }
  var result = sharedRoute(state, now, ended);
  session.shared = result.state;
  var lingerUntil = session.phase === "lingering" ? session.lingerUntil : 0;
  if (state.route !== "waiting" && state.route !== result.state.route && (selected || lingerUntil)) {
    session.failures = 0;
    session.refused = false;
    beginConnect(session, now);
    if (lingerUntil) {
      session.phase = "lingering";
      session.lingerUntil = lingerUntil;
    }
    return "switched";
  }
  return result.failed ? "failed" : "";
}

function noteSharedStart(fleet, ssh, generation, now) {
  followClock(fleet, now);
  var session = fleet.sessions[ssh];
  if (!session || session.generation !== generation || !session.shared || session.shared.route !== "shared") return;
  session.shared.attempt = { startedAt: now, firstReading: null, lastReading: null };
}

function tick(fleet, now) {
  followClock(fleet, now);
  var hosts = fleet.hosts || [];
  var i;
  for (i = 0; i < hosts.length; i++) {
    var session = fleet.sessions[hosts[i].ssh];
    if (!session) continue;
    // A clock that moved back leaves these in the future, which delays the retry.
    if (session.since > now) session.since = now;
    if (session.retryAt > now + (isPending(hosts[i], session) ? PENDING_RETRY_MS : RETRY_MS)) session.retryAt = now;
    var selected = fleet.overview || (fleet.activeSelected !== false && fleet.selected === i + 1);
    if (session.phase === "lingering" && session.lingerUntil && now >= session.lingerUntil) {
      stopSession(session);
      continue;
    }
    if (updateShared(fleet, hosts[i], session, selected, now, false) === "failed") {
      recordExit(session, selected, 1, "shared reader is silent", now);
    }
    if (selected && (session.phase === "unreachable" || session.phase === "error") && session.retryAt && now >= session.retryAt) {
      beginConnect(session, now);
    }
  }
  if (fleet.overviewLinger && !fleet.overview) {
    var lingering = false;
    for (i = 0; i < hosts.length; i++) if (fleet.sessions[hosts[i].ssh] && fleet.sessions[hosts[i].ssh].phase === "lingering") lingering = true;
    if (!lingering) fleet.overviewLinger = false;
  }
  return fleet;
}

function classifyFailure(samples, code, line) {
  var text = String(line || "").toLowerCase();
  if (text.indexOf("command not found") >= 0 || text.indexOf("no such file") >= 0) return "error";
  if (text.indexOf("host key verification") >= 0) return "error";
  if (text.indexOf("permission denied") >= 0) return "error";
  if (samples > 0 && Number(code) === 0) return "error";
  return "unreachable";
}

function noteStderr(fleet, ssh, line) {
  var session = fleet.sessions && fleet.sessions[ssh];
  if (!session) return fleet;
  var clean = sanitizeError(line);
  if (clean) session.error = clean;
  return fleet;
}

function parseSampleLine(line) {
  try {
    var sample = JSON.parse(line);
    return sample && typeof sample === "object" && !isArray(sample) ? sample : null;
  } catch (err) { return null; }
}

function noteSample(fleet, ssh, generation, sample, now) {
  followClock(fleet, now);
  var session = fleet.sessions && fleet.sessions[ssh];
  if (!session) return false;
  if (Number(generation) !== Number(session.generation)) return false;
  if (session.phase !== "connecting" && session.phase !== "connected" && session.phase !== "lingering") return false;
  if (session.pending && !session.activated) {
    if (!sample || typeof sample !== "object" || isArray(sample) || typeof sample.t_ms !== "number" || !isFinite(sample.t_ms)) return false;
    var cpu = sample && sample.cpu, mem = sample && sample.mem, ticks = cpu && cpu.total;
    var validCpu = cpu && cpu.na !== true && ticks && ticks.na !== true &&
        [ticks.user, ticks.system, ticks.idle].every(function(value) { return typeof value === "number" && isFinite(value) && value >= 0 && Math.floor(value) === value; });
    var validMem = mem && mem.na !== true && typeof mem.total === "number" && isFinite(mem.total) && mem.total > 0;
    if (!validCpu && !validMem) return false;
    session.activated = true;
    var host = (fleet.hosts || []).find(function(item) { return item.ssh === ssh; });
    fleet.activated[ssh] = {os: host && host.os || "linux", at: now};
  }
  session.samples += 1;
  session.wsl = sampleWsl(sample);
  session.os = sample.os === "darwin" ? "macOS" : (sample.os === "windows" ? "Windows" : "");
  session.error = "";
  session.failures = 0;
  session.lastGood = now;
  session.refused = false;
  session.lastError = "";
  var shared = session.shared;
  var attempt = shared && shared.attempt;
  if (attempt) {
    if (attempt.firstReading === null) attempt.firstReading = now;
    attempt.lastReading = now;
  } else if (shared && shared.route === "direct" && shared.failedRetry) {
    var failedRetry = shared.failedRetry;
    if (now - failedRetry.at <= SHARED_DIRECT_CONFIRM_MS) {
      shared.pause = Math.min(failedRetry.previousPause * 2, SHARED_MAX_PAUSE_MS);
      shared.retryAt = failedRetry.at + shared.pause;
    }
    shared.failedRetry = null;
  }
  if (session.phase === "lingering") {
    // Still the background collector. The dot stays "connected".
    return true;
  }
  session.phase = "connected";
  session.since = now;
  return true;
}

function noteExit(fleet, ssh, generation, code, line, now) {
  followClock(fleet, now);
  var session = fleet.sessions && fleet.sessions[ssh];
  if (!session) return fleet;
  var host = (fleet.hosts || []).find(function(item) { return item.ssh === ssh; });
  if (!host) return fleet;
  if (Number(generation) !== Number(session.generation)) return fleet;
  var selected = fleet.overview || (fleet.activeSelected !== false && selectedHost(fleet) === host);
  if (updateShared(fleet, host, session, selected, now, true) !== "switched")
    recordExit(session, selected, code, line, now);
  return fleet;
}

function recordExit(session, selected, code, line, now) {
  if (session.shared) session.shared.attempt = null;
  var clean = sanitizeError(line);
  if (!clean) clean = session.error || "";
  session.failures = (session.failures || 0) + 1;
  if (clean) session.lastError = clean;
  var failure = classifyFailure(session.samples, code, clean);
  // After a good reading only ssh itself turning us away is an error at once.
  // ssh exits with 255. Any other end, the same words from a remote program
  // included, is one missed round.
  session.refused = Number(code) === 255 && /host key verification|permission denied/i.test(clean);
  if (!selected) {
    stopSession(session);
    session.error = clean;
    if (session.pending && !session.activated) { session.phase = "unreachable"; session.retryAt = now + PENDING_RETRY_MS; session.since = now; }
    return;
  }
  session.phase = failure;
  session.error = clean;
  session.lingerUntil = 0;
  session.retryAt = now + (session.pending && !session.activated ? PENDING_RETRY_MS : RETRY_MS);
  session.since = now;
}

// How a host that answered before looks now. "" means a fresh reading, or no
// reading since the start. The phase drives retries, this drives the display.
function reachState(session, now) {
  if (!session || !session.lastGood || session.phase === "idle" || (session.pending && !session.activated)) return "";
  if (session.refused) return "error";
  var age = now - session.lastGood;
  if (session.failures >= UNREACHABLE_FAILURES && age >= UNREACHABLE_MS) return "unreachable";
  if (session.failures > 0) return "delayed";
  if (age <= SLOW_MS) return "";
  return session.phase === "connecting" && now - session.since < SLOW_MS ? "connecting" : "delayed";
}

function seenText(session, now) {
  var minutes = Math.floor((now - session.lastGood) / 60000);
  return "last seen " + (minutes < 1 ? "under 1" : minutes) + " min ago";
}

function reachText(session, now) {
  var words = { delayed: "Slow answer", unreachable: "Unreachable", error: "Error", connecting: "Connecting" };
  var state = reachState(session, now);
  return state ? words[state] + " · " + seenText(session, now) : "";
}

// Session copies for the fleet cards, with the display state added.
function reachSessions(fleet, now) {
  var out = Object.create(null);
  Object.keys(fleet && fleet.sessions || {}).forEach(function(ssh) {
    var session = fleet.sessions[ssh];
    out[ssh] = Object.assign({}, session, { reach: reachState(session, now), reachText: reachText(session, now) });
  });
  return out;
}

function statusOf(session, now) {
  if (!session) return "";
  if (session.pending && !session.activated) return "pending";
  var reach = now ? reachState(session, now) : "";
  if (reach && reach !== "connecting") return reach;
  if (session.phase === "lingering") {
    return session.samples > 0 ? "connected" : "connecting";
  }
  if (session.phase === "connecting" && now && now - session.since >= 5000) return "connecting (slow link)";
  if (session.phase === "idle") return "";
  return session.phase;
}

function tabModel(fleet, now) {
  var tabs = [{
    name: fleet.localName || "this machine",
    remote: false,
    status: "connected",
    wsl: fleet.localWsl === true,
    os: fleet.localOs || "",
    ssh: ""
  }];
  var hosts = fleet.hosts || [];
  var i;
  for (i = 0; i < hosts.length; i++) {
    var session = fleet.sessions[hosts[i].ssh];
    tabs.push({
      name: hosts[i].name,
      remote: true,
      status: statusOf(session, now || Date.now()),
      wsl: hosts[i].os !== "windows" && !!(session && session.wsl),
      os: hosts[i].os === "windows" ? "Windows" : (session ? session.os : ""),
      ssh: hosts[i].ssh
    });
  }
  return tabs;
}

function desired(fleet) {
  var out = [];
  var hosts = fleet.hosts || [];
  var i;
  for (i = 0; i < hosts.length; i++) {
    var session = fleet.sessions[hosts[i].ssh];
    if (!session) continue;
    if (session.phase === "connecting" || session.phase === "connected" || session.phase === "lingering") {
      var job = {
        ssh: hosts[i].ssh,
        name: hosts[i].name,
        generation: session.generation,
        host: hosts[i]
      };
      if (job.host.via || job.host.share === true) {
        var state = session.shared;
        if (!state || state.route === "waiting") continue;
        job.shared = state.route === "shared";
        if (job.shared && job.host.via) {
          job.via = hosts.find(function(host) { return host.ssh === job.host.via; });
          job.defer = state.awaySince !== null;
        }
      }
      out.push(job);
    }
  }
  if (fleet.overview || fleet.overviewLinger) return out;
  if (out.length <= 2) return out;
  // Active first, then the linger with the latest deadline. Never more than two.
  var active = null;
  var linger = null;
  var host = selectedHost(fleet);
  for (i = 0; i < out.length; i++) {
    var session = fleet.sessions[out[i].ssh];
    if (host && out[i].ssh === host.ssh) active = out[i];
    else if (!linger || session.lingerUntil > fleet.sessions[linger.ssh].lingerUntil) linger = out[i];
  }
  var kept = [];
  if (active) kept.push(active);
  if (linger) kept.push(linger);
  return kept;
}

function setOverview(fleet, active, now) {
  var was = fleet.overview;
  fleet.overview = active;
  var hosts = fleet.hosts || [];
  var i;
  if (active) {
    fleet.overviewLinger = false;
    for (i = 0; i < hosts.length; i++) {
      var session = ensureSession(fleet, hosts[i]);
      if (session.phase === "idle") beginConnect(session, now);
      else if (session.phase === "lingering") { session.phase = session.samples ? "connected" : "connecting"; session.lingerUntil = 0; }
    }
  } else if (was) {
    fleet.overviewLinger = true;
    for (i = 0; i < hosts.length; i++) {
      var s = fleet.sessions[hosts[i].ssh];
      if (s && (s.phase === "connecting" || s.phase === "connected")) {
        if (isPending(hosts[i], s)) stopSession(s);
        else { s.phase = "lingering"; s.lingerUntil = now + LINGER_MS; }
      }
    }
  }
  return fleet;
}

function pendingDetail(session) {
  return session && session.failures >= 3 && session.lastError ? "last try: " + session.lastError : "Mainframe will show it as soon as it answers over SSH.";
}

function overviewRows(fleet, localView, buckets, activationErrors, now) {
  now = now || Date.now();
  var tabs = tabModel(fleet, now);
  return tabs.map(function(tab, i) {
    var bucket = tab.ssh && buckets ? buckets[tab.ssh] : null;
    var session = tab.ssh && fleet.sessions ? fleet.sessions[tab.ssh] : null;
    var reach = reachText(session, now);
    return { name: tab.name, status: tab.status, reachText: reach, statusText: reach ? reach : activationErrors && activationErrors[tab.ssh] === true ? "could not save activation" : "", detail: pendingDetail(session), badge: tab.wsl ? "WSL" : (tab.os || ""), pending: tab.status === "pending",
      index: i, view: i === 0 ? localView : (bucket ? bucket.view : null) };
  });
}

function reachMessage(fleet, now) {
  var host = selectedHost(fleet);
  if (!host) return { title: "", detail: "" };
  var session = fleet.sessions[host.ssh];
  if (!session) return { title: "", detail: "" };
  if (isPending(host, session)) return { title: session.name + " is not set up yet", detail: pendingDetail(session) };
  now = now || Date.now();
  var state = reachState(session, now);
  var detail = session.error || "";
  if (state) detail = [detail || session.lastError, seenText(session, now)].filter(Boolean).join(" · ");
  else state = session.phase;
  if (state === "unreachable") return { title: "Can't reach " + session.name, detail: detail };
  if (state === "error") return { title: "Problem on " + session.name, detail: detail };
  return { title: "", detail: "" };
}

function connectingName(fleet) {
  var host = selectedHost(fleet);
  if (!host) return "";
  var session = fleet.sessions[host.ssh];
  if (isPending(host, session)) return "";
  if (!session || session.phase !== "connecting") return "";
  return session.name || "";
}

// r on a remote tab drops the current ssh and starts a new generation.
function restartSelected(fleet, now) {
  var host = selectedHost(fleet);
  if (!host) return fleet;
  var session = ensureSession(fleet, host);
  beginConnect(session, now);
  return fleet;
}

var api = {
  setOverview: setOverview,
  overviewRows: overviewRows,
  LINGER_MS: LINGER_MS,
  RETRY_MS: RETRY_MS,
  PENDING_RETRY_MS: PENDING_RETRY_MS,
  hostsPath: hostsPath,
  validName: validName,
  validAlias: validAlias,
  validOptions: validOptions,
  isPending: isPending,
  setActivated: setActivated,
  sshArgv: sshArgv,
  sshCommand: sshCommand,
  streamCommand: streamCommand,
  sharedRoute: sharedRoute,
  noteSharedStart: noteSharedStart,
  groupCleanupCommand: groupCleanupCommand,
  parseHosts: parseHosts,
  sanitizeError: sanitizeError,
  sampleWsl: sampleWsl,
  createFleet: createFleet,
  setLocal: setLocal,
  applyConfig: applyConfig,
  selectIndex: selectIndex,
  cycle: cycle,
  tick: tick,
  noteSample: noteSample,
  parseSampleLine: parseSampleLine,
  noteExit: noteExit,
  noteStderr: noteStderr,
  classifyFailure: classifyFailure,
  tabModel: tabModel,
  desired: desired,
  reachMessage: reachMessage,
  connectingName: connectingName,
  statusOf: statusOf,
  reachState: reachState,
  reachText: reachText,
  seenText: seenText,
  reachSessions: reachSessions,
  selectedHost: selectedHost,
  restartSelected: restartSelected
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = api;
}
