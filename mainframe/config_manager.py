#!/usr/bin/env python3
"""Validated settings and sequential, isolated account collectors."""
import json
import argparse
import math
import fcntl
import datetime
import hashlib
import os
from pathlib import Path
import re
import selectors
import signal
import stat
import shutil
import subprocess
import sys
import tempfile
import time

CONFIG = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config') / 'mainframe'
CACHE = Path(os.environ.get('XDG_CACHE_HOME') or Path.home() / '.cache') / 'mainframe' / 'agents'
STATE = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local' / 'state') / 'mainframe'
ALIAS = re.compile(r'^[A-Za-z0-9._@-]{1,64}$')
ID = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
CREDIT_CARD_ID = re.compile(r'^[a-z0-9-]{1,64}$')
USER = re.compile(r'^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$')
IDENTITY = re.compile(r'^(~/|/)[A-Za-z0-9._/@+-]{1,255}$')
STATE_LIMIT = 4 * 1024 * 1024
WARNING_STATE = 'warnings.json'
USAGE_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000
USAGE_HISTORY_MAX_AGE_MS = 31 * 24 * 60 * 60 * 1000
USAGE_WRITE_INTERVAL_MS = 5 * 60 * 1000
COLLECT_TIMEOUT = 60
CODEX_COLLECT_TIMEOUT = 120
COLLECT_MAX_BYTES = 2_000_000
UPDATER_TIMEOUT = 120


def name_ok(value):
    return isinstance(value, str) and 1 <= len(value.encode('utf-16-le', 'surrogatepass')) // 2 <= 24 and all(ord(c) >= 32 and ord(c) != 127 for c in value)


def valid_integer(value, minimum, maximum):
    return type(value) in (int, float) and minimum <= value <= maximum and math.isfinite(value) and value == int(value)


def validate_host(item, seen):
    if not isinstance(item, dict) or not name_ok(item.get('name')): raise ValueError('Invalid machine name')
    alias = item.get('ssh')
    if not isinstance(alias, str) or not ALIAS.fullmatch(alias) or any(p.startswith('-') for p in alias.split('@')) or alias in seen: raise ValueError('Invalid or duplicate SSH alias')
    if 'os' in item and item['os'] != 'windows': raise ValueError('Invalid OS')
    if 'pending' in item and type(item['pending']) is not bool: raise ValueError('Invalid pending flag')
    if 'always_on' in item and type(item['always_on']) is not bool: raise ValueError('Invalid always_on flag')
    if 'user' in item and (not isinstance(item['user'], str) or not USER.fullmatch(item['user'])): raise ValueError('Invalid SSH user')
    if 'port' in item and not valid_integer(item['port'], 1, 65535): raise ValueError('Invalid SSH port')
    if 'identity' in item and (not isinstance(item['identity'], str) or not IDENTITY.fullmatch(item['identity']) or '..' in item['identity'].split('/')): raise ValueError('Invalid SSH identity')
    if 'agentCap' in item and not valid_integer(item['agentCap'], 0, 999): raise ValueError('Invalid agent cap')
    if 'agentAccounts' in item:
        mapping = item['agentAccounts']
        if not isinstance(mapping, dict) or len(mapping) > 32 or any(not isinstance(k, str) or not (k.startswith('~/') or k.startswith('/')) or len(k.encode('utf-16-le', 'surrogatepass')) // 2 > 200 or '\x00' in k or not isinstance(v, str) or not ID.fullmatch(v) for k, v in mapping.items()): raise ValueError('Invalid agent accounts')
    seen.add(alias)


def parsed_hosts(data):
    if not isinstance(data, dict) or not isinstance(data.get('hosts'), list): raise ValueError('Expected hosts')
    seen, hosts, raw_hosts, raw_seen = set(), [], [], set()
    dropped = 0
    for item in data['hosts']:
        if isinstance(item, dict):
            alias = item.get('ssh')
            if isinstance(alias, str) and ALIAS.fullmatch(alias) and not any(p.startswith('-') for p in alias.split('@')) and alias not in raw_seen:
                raw_seen.add(alias)
                # Invalid entries preserve state, but cannot establish an OS change.
                raw_hosts.append({'ssh': alias, 'name': item.get('name') if isinstance(item.get('name'), str) else '', 'os': None, 'excluded': True})
        try:
            validate_host(item, seen)
            hosts.append(item)
        except ValueError:
            dropped += 1
    # A valid duplicate wins over an earlier malformed entry with the same alias.
    state_hosts = [{'ssh': host['ssh'], 'name': host['name'], 'os': host.get('os', 'linux'),
                    'pending': host.get('pending') is True} for host in hosts]
    valid_aliases = {host['ssh'] for host in state_hosts}
    state_hosts.extend(host for host in raw_hosts if host['ssh'] not in valid_aliases)
    return {**data, 'hosts': hosts}, state_hosts, dropped


def aliases_in_invalid_json(text):
    """Recover SSH string values only for read-only activation reporting."""
    decoder, aliases, index = json.JSONDecoder(), set(), 0
    while index < len(text):
        if text[index] != '"':
            index += 1
            continue
        try:
            key, end = decoder.raw_decode(text, index)
        except ValueError:
            index += 1
            continue
        index = end
        if key != 'ssh': continue
        while end < len(text) and text[end].isspace(): end += 1
        if end >= len(text) or text[end] != ':': continue
        end += 1
        while end < len(text) and text[end].isspace(): end += 1
        try:
            alias, index = decoder.raw_decode(text, end)
        except ValueError:
            continue
        if isinstance(alias, str) and ALIAS.fullmatch(alias) and not any(part.startswith('-') for part in alias.split('@')):
            aliases.add(alias)
    return [{'ssh': alias, 'name': '', 'os': None} for alias in aliases]


def read_hosts_config():
    path = CONFIG / 'hosts.json'
    text = ''
    try:
        def invalid_constant(_value): raise ValueError('Non-finite host value')
        text = path.read_text()
        data = json.loads(text, parse_constant=invalid_constant)
        parsed, raw_hosts, dropped = parsed_hosts(data)
        warning = f'Skipped {dropped} invalid host {"entry" if dropped == 1 else "entries"}' if dropped else None
        return parsed, None, warning, raw_hosts
    except FileNotFoundError as exc:
        if not os.path.lexists(path): return {'hosts': []}, None, None, []
        return {'hosts': []}, f'{path}: {exc}', None, []
    except (OSError, ValueError, TypeError, RecursionError) as exc:
        return {'hosts': []}, f'{path}: {exc}', None, aliases_in_invalid_json(text)


def valid_arrangement(value):
    def ids(items):
        if not isinstance(items, list): return []
        return list(dict.fromkeys(item for item in items if isinstance(item, str) and 0 < len(item) <= 128
                                  and not re.search(r'[\x00-\x1f\x7f]', item)))[:200]
    value = value if isinstance(value, dict) else {}
    return {key: ids(value.get(key)) for key in ('order', 'hidden', 'expanded')}


def validate(kind, data):
    if not isinstance(data, dict):
        raise ValueError('Expected an object')
    if kind == 'hosts':
        if not isinstance(data.get('hosts'), list): raise ValueError('Expected hosts')
        seen = set()
        for item in data['hosts']: validate_host(item, seen)
    elif kind == 'accounts':
        values = data.get('accounts')
        if not isinstance(values, list): raise ValueError('Expected accounts')
        seen = set()
        for item in values:
            if not isinstance(item, dict) or not name_ok(item.get('name')): raise ValueError('Invalid account name')
            ident, provider = item.get('id'), item.get('provider')
            if not isinstance(ident, str) or not ID.fullmatch(ident) or ident in seen: raise ValueError('Invalid or duplicate account ID')
            seen.add(ident)
            if provider in ('claude', 'codex'):
                if not isinstance(item.get('dir'), str) or not item['dir'].strip() or '\x00' in item['dir']: raise ValueError('Account directory required')
            elif provider == 'command':
                cmd = item.get('command')
                if not isinstance(cmd, list) or not cmd or any(not isinstance(x, str) or not x or '\x00' in x for x in cmd): raise ValueError('Command must be a JSON argument list')
            else: raise ValueError('Unknown provider')
    elif kind == 'prices':
        for provider, section in data.items():
            if provider not in ('claude', 'codex') or not isinstance(section, dict): raise ValueError('Invalid price provider')
            if any(k not in ('source', 'as_of', 'models') for k in section): raise ValueError('Invalid price section')
            if any(k in section and not isinstance(section[k], str) for k in ('source', 'as_of')): raise ValueError('Invalid price metadata')
            models = section.get('models', {})
            if not isinstance(models, dict): raise ValueError('Invalid price models')
            fields = ('input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h') if provider == 'claude' else ('input', 'cached_input', 'output')
            for model, rates in models.items():
                if not isinstance(model, str) or not model or not isinstance(rates, dict) or not rates or any(k not in fields + ('at_least',) for k in rates): raise ValueError('Invalid model price')
                if not isinstance(rates.get('at_least', False), bool): raise ValueError('Invalid price marker')
                if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0 for k, v in rates.items() if k != 'at_least'): raise ValueError('Invalid price rate')
    elif kind == 'settings':
        if 'localAgentCap' in data and (type(data['localAgentCap']) is not int or not 0 <= data['localAgentCap'] <= 999): raise ValueError('Invalid local agent cap')
        if data.get('overviewView', 'systems') not in ('systems', 'storage', 'agents') or not isinstance(data.get('showUnavailable', False), bool): raise ValueError('Invalid display settings')
        if data.get('style', 'classic') not in ('classic', 'cyberpunk'): raise ValueError('Invalid style')
        cyber = data.get('cyber', {})
        if not isinstance(cyber, dict) or any(not isinstance(value, bool) for value in cyber.values()): raise ValueError('Invalid cyber settings')
        if 'apiCreditAccounts' in data:
            mapping = data['apiCreditAccounts'] if isinstance(data['apiCreditAccounts'], dict) else {}
            data = {**data, 'apiCreditAccounts': {pool: ident for pool, ident in mapping.items()
                    if pool in ('claude-1', 'claude-2', 'openai-1') and isinstance(ident, str) and CREDIT_CARD_ID.fullmatch(ident)}}
        if 'agentArrangement' in data:
            data = {**data, 'agentArrangement': valid_arrangement(data['agentArrangement'])}
    else: raise ValueError('Unknown configuration')
    return data


def read_config(kind):
    defaults = {'hosts': {'hosts': []}, 'accounts': {'accounts': []}, 'settings': {'overviewView': 'systems', 'showUnavailable': False}, 'prices': {}}
    path = CONFIG / (kind + '.json')
    if kind == 'hosts':
        parsed, error, _warning, _raw_hosts = read_hosts_config()
        return parsed, error
    try:
        if kind == 'prices':
            if path.is_symlink(): raise ValueError('Price file is a symbolic link')
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | getattr(os, 'O_NOFOLLOW', 0))
            with os.fdopen(fd, 'rb') as source:
                if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                    return defaults[kind], None
                content = source.read(256 * 1024 + 1)
            if len(content) > 256 * 1024: raise ValueError('Price file is too large')
            return validate(kind, json.loads(content)), None
        return validate(kind, json.loads(path.read_text())), None
    except FileNotFoundError as exc:
        if not os.path.lexists(path): return defaults[kind], None
        return defaults[kind], f'{path}: {exc}'
    except (OSError, ValueError, TypeError, RecursionError) as exc:
        return defaults[kind], f'{path}: {exc}'


def read(kind):
    return read_config(kind)[0]


def valid_stamp(value):
    return type(value) in (int, float) and 0 < value < 10 ** 16 and math.isfinite(value)


def read_state_file(filename, field='hosts'):
    try:
        fd = os.open(STATE / filename, os.O_RDONLY | os.O_NONBLOCK | getattr(os, 'O_NOFOLLOW', 0))
        with os.fdopen(fd, 'rb') as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode): return None, {}
            if field == 'memory' and (info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077): return None, {}
            raw = source.read(STATE_LIMIT + 1)
        if len(raw) > STATE_LIMIT: return None, {}
        def invalid_constant(_value): raise ValueError('Non-finite state value')
        def finite_float(value):
            number = float(value)
            if not math.isfinite(number): invalid_constant(value)
            return number
        data = json.loads(raw, parse_constant=invalid_constant, parse_float=finite_float)
        if not isinstance(data, dict) or type(data.get('v')) is not int or data['v'] not in (1, 2) or not isinstance(data.get(field), dict): return None, {}
        return data['v'], data[field]
    except (OSError, ValueError, TypeError, RecursionError):
        return None, {}


def read_state(filename, field='hosts'):
    return read_state_file(filename, field)[1]


def host_os(host):
    return host.get('os', 'linux')


def valid_activations(records, hosts):
    configured = {host['ssh']: host_os(host) for host in hosts}
    return {alias: record for alias, record in records.items()
            if alias in configured and isinstance(record, dict)
            and record.get('os') in ('linux', 'windows') and (configured[alias] is None or record.get('os') == configured[alias]) and valid_stamp(record.get('at'))}


def normalized_cache(records, version, hosts, now, activated=None):
    aliases = {host['ssh']: host for host in hosts}
    activated = activated or {}
    names = {}
    for host in hosts:
        names.setdefault(host['name'].lower(), []).append(host['ssh'])
    kept = {}
    for key, entry in records.items():
        if not isinstance(key, str) or not isinstance(entry, dict) or not isinstance(entry.get('usage'), dict): continue
        stamp = entry.get('at')
        if not valid_stamp(stamp): continue
        if version == 1:
            matches = names.get(key.lower(), [])
            if len(matches) != 1: continue
            alias = matches[0]
        else:
            alias = key if key in aliases else None
        if alias is None: continue
        host = aliases[alias]
        record = activated.get(alias)
        is_activated = isinstance(record, dict) and record.get('os') == host_os(host) and valid_stamp(record.get('at'))
        history = host_os(host) == 'windows' or host.get('excluded') is True or (host.get('pending') is True and not is_activated)
        limit = USAGE_HISTORY_MAX_AGE_MS if history else USAGE_MAX_AGE_MS
        stamp = min(stamp, now)
        if now - stamp > limit: continue
        kept[alias] = {**entry, 'at': stamp} if stamp != entry['at'] else entry
    return kept


def atomic_state(filename, value, version=1, field='hosts'):
    target = STATE / filename
    if target.is_symlink(): raise ValueError('State file is a symbolic link')
    payload = (json.dumps({'v': version, field: value}, ensure_ascii=True, allow_nan=False, separators=(',', ':')) + '\n').encode()
    if len(payload) > STATE_LIMIT: raise ValueError('State file is too large')
    fd, tmp = tempfile.mkstemp(prefix='.' + filename + '-', suffix='.tmp', dir=STATE)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'wb') as out:
            out.write(payload)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, target)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)


def ensure_state_dir():
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = STATE.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError('State directory must be a directory owned by the current user')
    if stat.S_IMODE(info.st_mode) & 0o077:
        STATE.chmod(0o700)


def cleanup_state_temps(now):
    for filename in ('activated-hosts.json', 'usage-cache.json', WARNING_STATE):
        for path in STATE.glob('.' + filename + '-*'):
            try:
                info = path.lstat()
                if stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and now - info.st_mtime > 3600:
                    path.unlink()
            except FileNotFoundError:
                pass


def usage_content(usage):
    return {key: value for key, value in usage.items() if key != 'scanned_at'}


def usage_has_days(usage):
    return isinstance(usage, dict) and isinstance(usage.get('days'), dict) and bool(usage['days'])


def update_state(action, value=None, usage=None, expected_os=None):
    ensure_state_dir()
    lock_fd = os.open(STATE / '.host-state.lock', os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    with os.fdopen(lock_fd, 'r+') as lock:
        deadline = time.monotonic() + 2.0
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                remaining = deadline - time.monotonic()
                if remaining <= 0: raise ValueError('Host state lock timed out')
                time.sleep(min(0.05, remaining))
        cleanup_state_temps(time.time())
        if action == 'cleanup-temps': return True
        if action == 'save-warnings':
            if not isinstance(value, dict): raise ValueError('Invalid warning memory')
            if value != read_state(WARNING_STATE, 'memory'):
                atomic_state(WARNING_STATE, value, field='memory')
            return True
        if not os.path.lexists(CONFIG / 'hosts.json'):
            raise ValueError('Cannot update host state while hosts.json is unavailable')
        configured, error, _warning, raw_hosts = read_hosts_config()
        if error: raise ValueError('Cannot update host state while hosts.json is invalid')
        hosts = configured['hosts']
        if action in ('activate-host', 'invalidate-host', 'prune-usage'):
            activated = read_state('activated-hosts.json')
            kept_activations = valid_activations(activated, raw_hosts)
            if action == 'invalidate-host':
                if any(host['ssh'] == value and host.get('excluded') for host in raw_hosts):
                    raise ValueError('Host configuration is invalid')
                kept_activations.pop(value, None)
            if action == 'activate-host':
                host = next((item for item in hosts if item['ssh'] == value), None)
                if not host or (expected_os is not None and expected_os != host_os(host)): raise ValueError('Host configuration changed')
                if value not in kept_activations:
                    kept_activations[value] = {'os': host_os(host), 'at': int(time.time() * 1000)}
            if kept_activations != activated:
                atomic_state('activated-hosts.json', kept_activations)
            if action in ('activate-host', 'invalidate-host'):
                return True
        aliases = {item['ssh'] for item in hosts}
        version, cached = read_state_file('usage-cache.json')
        now = int(time.time() * 1000)
        activated = valid_activations(read_state('activated-hosts.json'), raw_hosts)
        kept = normalized_cache(cached, version, raw_hosts, now, activated)
        written = action != 'cache-usage'
        if action == 'cache-usage':
            if value not in aliases or not isinstance(usage, dict): raise ValueError('Invalid host usage')
            previous = kept.get(value, {})
            stamp = previous.get('at')
            prior_usage = previous.get('usage')
            changed = not isinstance(prior_usage, dict) or usage_content(prior_usage) != usage_content(usage)
            if not (usage_has_days(prior_usage) and not usage_has_days(usage)) and (changed or not valid_stamp(stamp) or now - stamp >= USAGE_WRITE_INTERVAL_MS):
                kept[value] = {'at': now, 'usage': usage}
                written = True
        while len(json.dumps({'v': 1, 'hosts': kept}, ensure_ascii=True, allow_nan=False, separators=(',', ':')).encode()) + 1 > STATE_LIMIT:
            candidates = [name for name in kept if name != value]
            if not candidates: raise ValueError('Usage report is too large')
            oldest = min(candidates, key=lambda name: kept[name].get('at') if type(kept[name].get('at')) in (int, float) else 0)
            del kept[oldest]
        if kept != cached or (version == 1 and cached): atomic_state('usage-cache.json', kept, version=2)
        return written


def windows_host_ok(argv):
    # Bound output from the remote side before parsing its status lines.
    proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        deadline = time.monotonic() + 17
        output = bytearray()
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining): raise subprocess.TimeoutExpired(argv, 17)
                chunk = os.read(proc.stdout.fileno(), min(65536, 65537 - len(output)))
                if not chunk: break
                output.extend(chunk)
                if len(output) > 65536: return False
        remaining = deadline - time.monotonic()
        if remaining <= 0: raise subprocess.TimeoutExpired(argv, 17)
        if proc.wait(timeout=remaining) != 0: return False
        for line in output.splitlines():
            try:
                record = json.loads(line)
                if isinstance(record, dict) and record.get('status') == 'ok': return True
            except (ValueError, RecursionError): pass
        return False
    finally:
        if proc.poll() is None:
            try: os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError: pass
            proc.wait()
        proc.stdout.close()


def write(kind, data, replace_invalid=False):
    if kind == 'prices': raise ValueError('Price overrides are read-only')
    validate(kind, data)
    target = CONFIG / (kind + '.json')
    if target.is_symlink():
        raise ValueError(f'{kind}.json is a symbolic link; not overwriting it')
    current, error = read_config(kind)
    if kind == 'hosts' and not error:
        _current, _error, warning, _raw_hosts = read_hosts_config()
        if warning and replace_invalid is not True: raise ValueError(f'{warning}. Fix the file before saving, or explicitly replace it.')
    if error and replace_invalid is not True:
        raise ValueError(f'{error}. Fix or move the file before saving, or explicitly replace it.')
    if kind == 'settings' and not error:
        cyber = data.get('cyber')
        data = {**current, **data}
        if cyber is not None:
            data['cyber'] = {**current.get('cyber', {}), **cyber}
        validate(kind, data)
    CONFIG.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix='.' + kind + '-', dir=target.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as out:
            json.dump(data, out, ensure_ascii=True)
            out.write('\n')
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, target)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)


def collect(account, automatic=False, force=False):
    # Refresh and the settings test may be requested at the same time.
    CACHE.mkdir(parents=True, exist_ok=True)
    with open(CACHE / '.collector.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        success = _collect(account, automatic, force)
        if not success and account.get('provider') in ('claude', 'codex') and ID.fullmatch(account.get('id', '')):
            path = CACHE / (account['id'] + '.json')
            try:
                previous = json.loads(path.read_text(encoding='utf-8'))
                if previous.get('configHash') == config_hash(account):
                    rows = [previous, *previous.get('automaticAccounts', [])]
                    dirty = False
                    for row in rows:
                        if isinstance(row.get('paidAllowance'), dict):
                            row['paidAllowance']['stale'] = True
                            row['limitsStale'] = True
                            dirty = True
                    if dirty:
                        write_account(path, previous)
            except (OSError, ValueError, TypeError, AttributeError, RecursionError):
                pass
        return success


def config_hash(account):
    config = {key: account.get(key) for key in ('provider', 'dir', 'command')}
    return hashlib.sha256(json.dumps(config, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()).hexdigest()


def resolve_omarchy_executable(exe):
    root = os.environ.get('OMARCHY_PATH')
    candidate = Path(root) / 'bin' / exe if root else None
    return str(candidate) if candidate and candidate.is_file() else shutil.which(exe)


def automatic_accounts(data, provider):
    records = []
    entries = data.pop('accounts', None)
    if not isinstance(entries, list):
        return records
    for entry in entries[:32]:
        if not isinstance(entry, dict) or not isinstance(entry.get('id'), str) or not ID.fullmatch(entry['id']):
            continue
        if entry.get('active'):
            if isinstance(entry.get('label'), str) and entry['label']:
                data['name'] = entry['label']
            continue
        ident = entry['id']
        if not ident.startswith(provider + '-'):
            ident = provider + '-' + ident
        record = {'id': ident, 'name': entry.get('label') or ident, 'provider': provider,
                  'tierLabel': entry.get('plan'), 'limits': entry.get('limits', []),
                  'limitsStale': entry.get('stale') is True, 'limitsFetchedAt': entry.get('fetchedAt'),
                  'updatedAt': data.get('updatedAt'), 'hasLocalStats': False,
                  'usageStatusText': entry.get('usageStatusText'), 'authHelpText': entry.get('authHelpText')}
        if entry.get('paidAllowance'):
            record['paidAllowance'] = entry['paidAllowance']
        if entry.get('paidOwner'):
            record['paidOwner'] = entry['paidOwner']
        if entry.get('mainframeDir'):
            record['dir'] = entry['mainframeDir']
        if entry.get('email'):
            record['accountName'] = entry['email']
        records.append(record)
    return records


def write_account(target, data):
    fd, tmp = tempfile.mkstemp(prefix='.' + target.stem + '-', dir=target.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream)
        os.replace(tmp, target)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _collect(account, automatic=False, force=False):
    validate('accounts', {'accounts': [account]})
    env = os.environ.copy()
    provider = account['provider']
    timeout = COLLECT_TIMEOUT
    if provider == 'command':
        argv = account['command']
    else:
        exe = 'omarchy-agent-usage-' + provider
        helper = resolve_omarchy_executable(exe)
        argv = [helper or exe]
        if helper:
            mode = 'automatic' if automatic else 'configured'
            argv = [sys.executable, str(Path(__file__).with_name('paid_allowance.py')), provider,
                    helper, str(CACHE / account['id'] / 'paid-allowances'), mode, 'force' if force else 'normal']
            if provider == 'codex':
                timeout = CODEX_COLLECT_TIMEOUT
        home = Path(account['dir']).expanduser().resolve()
        if provider == 'claude' and home == (Path.home() / '.claude').resolve():
            env.pop('CLAUDE_CONFIG_DIR', None)
        else:
            env['CLAUDE_CONFIG_DIR' if provider == 'claude' else 'CODEX_HOME'] = str(home)
        env['XDG_CACHE_HOME'] = str(CACHE / account['id'])
    try:
        proc = subprocess.Popen(argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            deadline = time.monotonic() + timeout
            output = bytearray(COLLECT_MAX_BYTES + 1)
            used = 0
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining): return False
                    chunk = os.read(proc.stdout.fileno(), min(65536, COLLECT_MAX_BYTES + 1 - used))
                    if not chunk: break
                    output[used:used + len(chunk)] = chunk
                    used += len(chunk)
                    if used > COLLECT_MAX_BYTES: return False
            del output[used:]
            remaining = deadline - time.monotonic()
            if remaining <= 0: return False
            proc.wait(timeout=remaining)
        finally:
            try: os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError): pass
            proc.stdout.close()
            try: proc.wait(timeout=5)
            except subprocess.TimeoutExpired: pass
        if proc.returncode != 0: raise ValueError('Invalid collector output')
        data = json.loads(output)
        if not isinstance(data, dict): raise ValueError('Expected a JSON record')
        target = CACHE / (account['id'] + '.json')
        if automatic and not target.exists() and not ('paidAllowance' in data or data.get('accounts')):
            return True
        if provider in ('claude', 'codex') and data.get('paidCollector') is not True:
            try:
                previous = json.loads(target.read_text(encoding='utf-8'))
            except (OSError, ValueError, RecursionError):
                previous = {}
            if isinstance(previous, dict) and previous.get('configHash') == config_hash(account):
                previous_rows = [previous, *previous.get('automaticAccounts', [])]
                if any(isinstance(row, dict) and row.get('paidAllowance') for row in previous_rows):
                    # The older helper did not check allowances. Keep the paired
                    # last reading and mark the failed refresh in collect().
                    return False
        reported = data.pop('collectorProvider', data.get('provider'))
        if provider == 'command' and isinstance(reported, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,32}', reported):
            data['collectorProvider'] = reported
        data.update({'name': account['name'], 'id': account['id'], 'provider': provider, 'configHash': config_hash(account)})
        if provider != 'command': data['dir'] = os.path.realpath(os.path.expanduser(account['dir']))
        if automatic:
            data['automaticAccounts'] = automatic_accounts(data, provider)
            if active_dir := data.pop('mainframeDir', None):
                data['dir'] = active_dir
        CACHE.mkdir(parents=True, exist_ok=True)
        write_account(target, data)
        return True
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        return False


def disabled_omarchy_agents():
    config_home = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    try:
        data = json.loads((config_home / 'omarchy' / 'shell.json').read_text(encoding='utf-8'))
        plugins = data.get('plugins', [])
        disabled = set()
        for plugin in plugins:
            if not isinstance(plugin, dict) or plugin.get('id') != 'omarchy.agents': continue
            settings = plugin.get('settings', {})
            providers = settings.get('providers', {}) if isinstance(settings, dict) else {}
            if not isinstance(providers, dict): continue
            disabled.update(ident for ident, value in providers.items()
                            if isinstance(ident, str) and isinstance(value, dict) and value.get('enabled') is False)
        return disabled
    except (OSError, ValueError, TypeError, AttributeError, RecursionError):
        return set()


def refresh_omarchy(accounts, force):
    exe = resolve_omarchy_executable('omarchy-agent-usage-update')
    if not exe: return True
    CACHE.mkdir(parents=True, exist_ok=True)
    def last_attempt():
        try:
            data = json.loads((CACHE / '.omarchy-attempt').read_text())
            if (not isinstance(data, dict) or not isinstance(data.get('ok'), bool)
                    or isinstance(data.get('at'), bool) or not isinstance(data.get('at'), (int, float))
                    or not math.isfinite(data['at'])):
                return None
            return data
        except (OSError, ValueError, TypeError, OverflowError, RecursionError):
            return None

    with open(CACHE / '.omarchy-update.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            attempt = last_attempt()
            return attempt['ok'] if attempt is not None else False
        usage = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local' / 'state') / 'omarchy' / 'agents' / 'usage'
        excluded = {account['provider'] for account in accounts if account['provider'] != 'command'}
        excluded.update(disabled_omarchy_agents())
        # Team Premium reads an existing display record and needs no Antigravity prompt.
        if any(account.get('id') == 'gemini-team-premium' and account['provider'] == 'command'
               for account in accounts):
            excluded.add('agy')
        prefix = 'omarchy-agent-usage-'
        try:
            collectors = {path.name[len(prefix):] for path in Path(exe).resolve().parent.iterdir()
                          if path.name.startswith(prefix) and path.is_file() and os.access(path, os.X_OK)}
        except OSError:
            return False
        collectors.difference_update(excluded | {'update', ''})
        if not collectors: return True
        if not force:
            now = time.time()
            attempt = last_attempt()
            if attempt is not None and 0 <= now - attempt['at'] < 60:
                return attempt['ok']
            try:
                if all(0 <= now - (usage / (ident + '.json')).stat().st_mtime < 60 for ident in collectors):
                    return True
            except OSError:
                pass
        argv = [exe]
        if force: argv.append('--force')
        for ident in sorted(excluded):
            if re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', ident):
                argv.extend(['--except', ident])
        ok = False
        try:
            proc = subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            try:
                proc.wait(timeout=UPDATER_TIMEOUT)
                ok = proc.returncode == 0
            except subprocess.TimeoutExpired:
                pass
            finally:
                try: os.killpg(proc.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError): pass
                try: proc.wait(timeout=5)
                except subprocess.TimeoutExpired: pass
        except OSError:
            pass
        finally:
            try:
                fd, tmp = tempfile.mkstemp(prefix='.omarchy-attempt-', dir=CACHE)
                try:
                    with os.fdopen(fd, 'w') as out:
                        json.dump({'at': time.time(), 'ok': ok}, out)
                    os.replace(tmp, CACHE / '.omarchy-attempt')
                finally:
                    if os.path.exists(tmp): os.unlink(tmp)
            except OSError: pass
        return ok


def refresh(force=False):
    try: os.nice(15)
    except OSError: pass
    success = True
    any_account_succeeded = False
    accounts = read('accounts')['accounts']
    configured = {account['provider'] for account in accounts} | {account['id'] for account in accounts}
    disabled = disabled_omarchy_agents()
    automatic = [{'id': provider, 'name': provider.capitalize(), 'provider': provider, 'dir': '~/.' + provider}
                 for provider in ('claude', 'codex') if provider not in configured | disabled
                 and (resolve_omarchy_executable('omarchy-agent-usage-' + provider) or
                      (CACHE / (provider + '.json')).is_file())]
    # Discard only previously generated automatic bundles when they no longer
    # apply. The updater continues supplying ordinary Omarchy reports.
    if CACHE.is_dir():
        with (CACHE / '.collector.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            for provider in ('claude', 'codex'):
                if provider not in configured | disabled:
                    continue
                path = CACHE / (provider + '.json')
                try:
                    record = json.loads(path.read_text(encoding='utf-8'))
                    if record.get('provider') == provider and 'automaticAccounts' in record:
                        path.unlink()
                except (OSError, ValueError, TypeError, AttributeError, RecursionError):
                    pass
    for account in accounts + automatic:
        path = CACHE / (account['id'] + '.json')
        try:
            stamp = path.stat().st_mtime
            with path.open(encoding='utf-8') as source:
                cached = json.load(source)
                updated = cached.get('updatedAt')
            if updated:
                stamp = datetime.datetime.fromisoformat(updated.replace('Z', '+00:00')).timestamp()
            fresh = ('configHash' not in cached or cached['configHash'] == config_hash(account)) and 0 <= time.time() - stamp < 60
        except (OSError, ValueError, TypeError, AttributeError, RecursionError): fresh = False
        is_automatic = account in automatic
        if force or not fresh:
            if is_automatic or (force and account['provider'] != 'command'):
                account_success = collect(account, automatic=is_automatic, force=force)
            else:
                account_success = collect(account)
        else:
            account_success = True
        if not is_automatic:
            success = success and account_success
            any_account_succeeded = any_account_succeeded or account_success
    updater_success = refresh_omarchy(accounts, force)
    # Updater failure is fatal only when no Mainframe account succeeded; account failures remain failures.
    return success and (updater_success or any_account_succeeded)


def main():
    action = sys.argv[1]
    if action in ('refresh', 'test-account'):
        def terminate(_signum, _frame):
            raise SystemExit(128 + _signum)
        signal.signal(signal.SIGTERM, terminate)
        signal.signal(signal.SIGINT, terminate)
    if action == 'read':
        result, errors, warnings = {}, {}, {}
        for kind in ('hosts', 'accounts', 'settings', 'prices'):
            if kind == 'hosts':
                result[kind], error, warning, raw_hosts = read_hosts_config()
                if warning: warnings[kind] = warning
            else:
                result[kind], error = read_config(kind)
            if error: errors[kind] = error
        try:
            with (Path(__file__).parent / 'prices.json').open(encoding='utf-8') as source:
                prices = validate('prices', json.load(source))
        except (OSError, ValueError, TypeError, RecursionError):
            prices = {}
            result['prices'] = {}
        for provider, section in result['prices'].items():
            base = prices.setdefault(provider, {'models': {}})
            base.update({k: v for k, v in section.items() if k != 'models'})
            for model, rates in section.get('models', {}).items():
                base.setdefault('models', {}).setdefault(model, {}).update(rates)
        result['prices'] = prices
        result['errors'] = errors
        result['warnings'] = warnings
        result['hostsAvailable'] = os.path.lexists(CONFIG / 'hosts.json')
        result['activatedHosts'], result['usageCache'] = {}, {}
        result['warningState'] = read_state(WARNING_STATE, 'memory')
        if os.path.lexists(STATE):
            try:
                update_state('prune-usage' if 'hosts' not in errors and result['hostsAvailable'] else 'cleanup-temps')
            except (OSError, ValueError) as exc:
                result['stateError'] = str(exc)
            result['activatedHosts'] = valid_activations(read_state('activated-hosts.json'), raw_hosts)
            version, cached = read_state_file('usage-cache.json')
            result['usageCache'] = normalized_cache(cached, version, raw_hosts if 'hosts' not in errors else result['hosts']['hosts'], int(time.time() * 1000), result['activatedHosts'])
        print(json.dumps(result))
    elif action == 'write':
        data = json.load(sys.stdin)
        if not isinstance(data, dict) or 'kind' not in data or 'data' not in data:
            print(json.dumps({'ok': False, 'error': 'Expected an object with kind and data'})); return 2
        write(data['kind'], data['data'], data.get('replaceInvalid', False)); print('{"ok":true}')
    elif action == 'refresh':
        if not refresh('--force' in sys.argv): return 1
    elif action == 'test-account': print(json.dumps({'ok': collect(json.load(sys.stdin))}))
    elif action == 'save-warnings':
        update_state(action, json.load(sys.stdin)); print('{"ok":true}')
    elif action == 'activate-host':
        update_state(action, sys.argv[2], expected_os=sys.argv[3] if len(sys.argv) > 3 else None); print('{"ok":true}')
    elif action == 'invalidate-host':
        update_state(action, sys.argv[2]); print('{"ok":true}')
    elif action == 'cache-usage':
        payload = json.load(sys.stdin)
        written = update_state(action, payload['alias'], payload['usage']); print(json.dumps({'ok': True, 'written': written}))
    elif action == 'prune-usage':
        update_state(action); print('{"ok":true}')
    elif action == 'test-host':
        class HostParser(argparse.ArgumentParser):
            def error(self, message):
                raise ValueError(message)
        parser = HostParser(add_help=False)
        parser.add_argument('alias'); parser.add_argument('--os'); parser.add_argument('--user')
        parser.add_argument('--port', type=int); parser.add_argument('--identity')
        try:
            args = parser.parse_args(sys.argv[2:])
        except (ValueError, SystemExit) as exc:
            match = re.search(r'argument --(port|user|identity|os)', str(exc))
            options = [arg.split('=', 1)[0][2:] for arg in sys.argv[2:] if arg.split('=', 1)[0] in ('--port', '--user', '--identity', '--os')]
            print(json.dumps({'status': 'invalid', 'field': match.group(1) if match else (options[-1] if options else 'alias')})); return 0
        alias = args.alias
        host = next((dict(item) for item in read('hosts')['hosts'] if item['ssh'] == alias), {'name': 'Test', 'ssh': alias})
        for key in ('os', 'user', 'port', 'identity'):
            value = getattr(args, key)
            if value is not None:
                try: validate('hosts', {'hosts': [{'name': 'Test', 'ssh': 'test', key: value}]})
                except ValueError:
                    print(json.dumps({'status': 'invalid', 'field': key})); return 0
                host[key] = value
        try: validate('hosts', {'hosts': [host]})
        except ValueError:
            print(json.dumps({'status': 'invalid', 'field': 'alias'})); return 0
        argv = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15']
        if 'port' in host: argv.extend(['-p', str(int(host['port']))])
        if 'user' in host: argv.extend(['-l', host['user']])
        if 'identity' in host: argv.extend(['-i', host['identity'], '-o', 'IdentitiesOnly=yes'])
        windows = host.get('os') == 'windows'
        argv.extend(['--', alias] + (['mainframe', 'status'] if windows else ['true']))
        start = time.monotonic()
        try:
            if windows: ok = windows_host_ok(argv)
            else: ok = subprocess.run(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=17).returncode == 0
            print(json.dumps({'status': ('slow' if time.monotonic() - start >= 5 else 'reachable') if ok else 'unreachable'}))
        except (OSError, subprocess.TimeoutExpired): print('{"status":"unreachable"}')


if __name__ == '__main__':
    try: sys.exit(main() or 0)
    except (ValueError, KeyError, IndexError, OSError) as exc:
        print(json.dumps({'ok': False, 'error': str(exc)})); sys.exit(1)
