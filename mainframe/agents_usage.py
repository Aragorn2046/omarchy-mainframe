#!/usr/bin/env python3
"""Read usage files only. Do not follow file symlinks outside the usage directory."""
import json
import hashlib
import math
import os
from pathlib import Path
import re
import sys
import stat
import time
import datetime
import secrets
import fcntl

MAX_JSON_DEPTH = 128
GEMINI_TEAM_ID = 'gemini-team-premium'
GEMINI_COMMAND_FILES = {
    GEMINI_TEAM_ID + '.json': GEMINI_TEAM_ID,
    'gemini-shelby.json': 'gemini-shelby',
    'gemini-google.json': 'gemini-google',
}

def json_depth_ok(text):
    depth = 0
    in_string = escaped = False
    for char in text:
        if in_string:
            if escaped:
                escaped = False
            elif char == '\\':
                escaped = True
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in '[{':
            depth += 1
            if depth > MAX_JSON_DEPTH:
                return False
        elif char in ']}':
            depth = max(0, depth - 1)
    return True

def configured_account_providers():
    from config_manager import CONFIG, read_config

    try:
        if not (CONFIG / 'accounts.json').is_file():
            return {}
    except OSError:
        return {}
    config, error = read_config('accounts')
    return {} if error else {account['id']: account['provider'] for account in config['accounts']}


def is_command_record(raw, ident):
    try:
        record = json.loads(raw) if json_depth_ok(raw) else None
        return isinstance(record, dict) and record.get('id') == ident and record.get('provider') == 'command'
    except (ValueError, RecursionError):
        return False


base = Path(os.environ.get('XDG_STATE_HOME') or (str(Path.home()) + '/.local/state')) / 'omarchy/agents/usage'
records = []
try:
    directory = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    with os.scandir(directory) as entries:
        for entry in sorted((entry for entry in entries if entry.name.endswith('.json')), key=lambda entry: entry.name)[:64]:
            try:
                fd = os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                with os.fdopen(fd, 'rb') as stream:
                    import stat
                    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                        raise ValueError('not a regular file')
                    raw = stream.read(256 * 1024 + 1)
                    if len(raw) > 256 * 1024:
                        raise ValueError('file too large')
                    raw = raw.decode('utf-8')
                records.append({'file': entry.name, 'raw': raw})
            except (OSError, ValueError, UnicodeError):
                records.append({'file': entry.name, 'raw': ''})
except OSError:
    pass
finally:
    if 'directory' in locals():
        os.close(directory)
# Read Mainframe account records with the same no-symlink and size rules.
cache = Path(os.environ.get('XDG_CACHE_HOME') or (str(Path.home()) + '/.cache')) / 'mainframe/agents'
configured = None
try:
    directory = os.open(cache, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    with os.scandir(directory) as entries:
        for entry in sorted((entry for entry in entries if entry.name.endswith('.json')), key=lambda entry: entry.name)[:64]:
            try:
                fd = os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                with os.fdopen(fd, 'rb') as stream:
                    import stat
                    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode): continue
                    raw = stream.read(256 * 1024 + 1)
                if len(raw) > 256 * 1024: continue
                raw = raw.decode('utf-8')
                gemini_id = GEMINI_COMMAND_FILES.get(entry.name)
                if gemini_id and is_command_record(raw, gemini_id):
                    if configured is None:
                        configured = configured_account_providers()
                    team_active = configured.get(GEMINI_TEAM_ID) == 'command'
                    if gemini_id == GEMINI_TEAM_ID:
                        if not team_active:
                            continue
                    elif team_active and gemini_id not in configured:
                        continue
                records.append({'file': entry.name, 'raw': raw, 'mainframe': True})
            except (OSError, ValueError, UnicodeError): pass
except OSError: pass
finally:
    if 'directory' in locals():
        try: os.close(directory)
        except OSError: pass

def identity(d):
    try:
        if not isinstance(d, dict): return None
        d = d.copy()
        # Account-specific Omarchy ids identify a provider, but not its directory.
        account_id = str(d.get('id') or '').lower()
        provider = str(d.get('provider') or '').lower()
        if not provider:
            for candidate in ('claude', 'codex'):
                if account_id == candidate or account_id.startswith(candidate + '-'):
                    provider = candidate
                    break
        if not isinstance(d.get('dir'), str):
            d.pop('dir', None)
        if provider in ('claude', 'codex'):
            d['provider'] = provider
            if not d.get('dir') and account_id == provider:
                d['dir'] = str(Path.home() / ('.claude' if provider == 'claude' else '.codex'))
        return d
    except (ValueError, TypeError, RecursionError, MemoryError): return None

# If any valid percent exceeds 1, the record uses 0..100; otherwise it uses 0..1.
# A 0..100 record with all values <= 1 is ambiguous and read as fractions; Omarchy
# helpers and state files always write fractions, so this only affects non-Omarchy files.
# config_manager's data.update uses the account provider, so command caches remain
# provider 'command' even if command output claims 'claude'; never scale them.
def normalize_limits(record):
    limits = record.get('limits')
    if not isinstance(limits, list): return False
    changed = False
    valid = []
    for limit in limits:
        if not isinstance(limit, dict): continue
        if 'percent' not in limit: continue
        value = limit['percent']
        if (isinstance(value, bool) or not isinstance(value, (int, float)) or
                (isinstance(value, float) and not math.isfinite(value)) or value < 0):
            del limit['percent']
            changed = True
            continue
        valid.append((limit, value))
    percentages = any(value > 1 for _, value in valid)
    for limit, value in valid:
        normalized = min(value, 100) if percentages else round(value * 100, 2)
        if normalized != value:
            limit['percent'] = normalized
            changed = True
    return changed

# Rewrite raw only on change; every read starts from disk, never normalized output.
# Configured records are anchors; choose the strongest direct match for each
# Omarchy record before merging any unanchored records.
parsed = []
for item in records:
    try:
        if not json_depth_ok(item['raw']):
            item['raw'] = ''
            parsed.append(None)
            continue
        automatic = '_child' in item
        record = item.pop('_child') if automatic else json.loads(item['raw'])
        # Only Mainframe's own file <id>.json owns that account. File names are
        # unique, so no two records can have the same owner.
        if item.get('mainframe') and not automatic and isinstance(record, dict):
            ident = record.get('id')
            if isinstance(ident, str) and item['file'] == ident + '.json':
                item['account'] = ident
        if item.get('mainframe') and isinstance(record, dict) and isinstance(record.get('automaticAccounts'), list):
            for child in record['automaticAccounts'][:32]:
                key = child.get('id') if isinstance(child, dict) else None
                if isinstance(key, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,72}', key):
                    # The child has already been parsed and depth-checked with its parent.
                    child = {k: v for k, v in child.items() if k != 'automaticAccounts'}
                    records.append({'file': key + '.json', 'raw': json.dumps(child), 'mainframe': True, '_child': child})
        changed = (isinstance(record, dict) and
                   (not item.get('mainframe') or record.get('provider') in ('claude', 'codex')) and
                   normalize_limits(record))
        # Preserve the original raw record if other values are not JSON-finite.
        json.dumps(record, allow_nan=False)
        if changed:
            item['raw'] = json.dumps(record, ensure_ascii=True)
        parsed.append(record)
    except ValueError:
        parsed.append(None)
    except (RecursionError, MemoryError):
        item['raw'] = ''
        parsed.append(None)
identities = [identity(item) for item in parsed]
groups = {i: [i] for i, item in enumerate(records) if item.get('mainframe')}

realpaths = {}
def realpath(path):
    if path not in realpaths:
        try:
            realpaths[path] = os.path.realpath(path)
        except (ValueError, OSError):
            realpaths[path] = None
    if realpaths[path] is None:
        raise ValueError('invalid path')
    return realpaths[path]

def updated_timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
        stamp = parsed.timestamp()
        return stamp if math.isfinite(stamp) else None
    except (ValueError, OverflowError, OSError):
        return None

def match_strength(d, o, reject_different_ids=False):
    if not d or not o or str(d.get('provider') or '').casefold() != str(o.get('provider') or '').casefold():
        return 0
    if d.get('id') and d.get('id') == o.get('id'):
        return 3
    try:
        if d.get('provider') and d.get('dir') and o.get('dir') and realpath(os.path.expanduser(d['dir'])) == realpath(os.path.expanduser(o['dir'])):
            return 2
    except (ValueError, OSError):
        pass
    if d.get('name') and str(d['name']).casefold() == str(o.get('name', '')).casefold():
        if reject_different_ids and d.get('id') and o.get('id') and d['id'] != o['id']:
            return 0
        return 1
    return 0

unmatched = []
for i, item in enumerate(records):
    if item.get('mainframe'):
        continue
    matches = [(match_strength(identities[i], identities[j]), j) for j in groups]
    strength, anchor = max(matches, default=(0, -1))
    if strength:
        groups[anchor].append(i)
    else:
        unmatched.append(i)
# Preserve transitive merging without allowing name-only links to bridge distinct ids.
parents = {i: i for i in unmatched}
component_ids = {i: {json.dumps(identities[i]['id'], sort_keys=True)}
                 if identities[i] and identities[i].get('id') else set() for i in unmatched}
def find(i):
    while parents[i] != i:
        parents[i] = parents[parents[i]]
        i = parents[i]
    return i

# Strong links establish components first. Stable content keys make an id-less
# record choose the same component regardless of input order.
def identity_key(i):
    return json.dumps(identities[i], sort_keys=True, ensure_ascii=True)

edges = []
for pos, i in enumerate(unmatched):
    for j in unmatched[:pos]:
        strength = match_strength(identities[i], identities[j], reject_different_ids=True)
        if strength:
            key_a, key_b = sorted((identity_key(i), identity_key(j)))
            edges.append((-strength, key_a, key_b, i, j))
for negative_strength, _, _, i, j in sorted(edges):
    left, right = find(i), find(j)
    if left == right:
        continue
    left_ids, right_ids = component_ids[left], component_ids[right]
    if negative_strength == -1 and left_ids and right_ids and not left_ids.intersection(right_ids):
        continue
    parents[left] = right
    component_ids[right] = left_ids | right_ids
for i in unmatched:
    groups.setdefault(find(i), []).append(i)

def freshness(i):
    updated = (identities[i] or {}).get('updatedAt')
    stamp = updated_timestamp(updated)
    return (stamp is not None, stamp if stamp is not None else 0,
            isinstance(updated, str), updated if stamp is None and isinstance(updated, str) else '',
            bool(records[i].get('mainframe')))

def account_key(provider, kind, value):
    digest = hashlib.sha256((kind + "\0" + value.strip().lower()).encode('utf-8')).hexdigest()[:16]
    return provider + ':' + kind + ':' + digest


def account_keys(record):
    d = identity(record)
    if not d or d.get('provider') not in ('claude', 'codex'):
        return [], None
    if not isinstance(record.get('dir'), str) or not record['dir'] or not isinstance(d.get('dir'), str) or not d['dir']:
        return [], 'no-identity'
    try:
        directory = realpath(os.path.expanduser(d['dir']))
        home = realpath(str(Path.home()))
        if d['provider'] == 'codex':
            relative = os.path.relpath(directory, home)
            value = '~/' + relative if relative != '..' and not relative.startswith('../') else directory
            return [account_key('codex', 'dir', value)], 'ok'
        path = os.path.join(directory, '.claude.json')
        legacy = os.path.join(directory, '.config.json')
        default_profile = os.path.join(home, '.claude.json')
        if record.get('paidOwner') and os.path.exists(legacy):
            path = legacy
        elif directory == realpath(os.path.join(home, '.claude')) and (not os.path.exists(path) or
                record.get('paidOwner') and os.path.exists(default_profile)):
            path = default_profile
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        except FileNotFoundError:
            return [], 'no-identity'
        with os.fdopen(fd, 'rb') as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode): return [], 'identity-unreadable'
            data = stream.read(8 * 1024 * 1024 + 1)
        if len(data) > 8 * 1024 * 1024: return [], 'identity-too-large'
        data = json.loads(data)
        oauth = data.get('oauthAccount') if isinstance(data, dict) else None
        if not isinstance(oauth, dict): return [], 'no-identity'
        keys = [account_key('claude', kind, value) for kind, value in
                (('id', oauth.get('accountUuid')), ('email', oauth.get('emailAddress')))
                if isinstance(value, str) and value.strip()]
        return keys, 'ok' if keys else 'no-identity'
    except (OSError, ValueError, TypeError, UnicodeError, RecursionError):
        return [], 'identity-unreadable'


def same_paid_account(left, right):
    a, b = left.get('paidOwner'), right.get('paidOwner')
    if a and b:
        return a == b
    names = [entry.get('accountName') for entry in (left, right)]
    homes = [entry.get('dir') for entry in (identity(left) or {}, identity(right) or {})]
    return (all(isinstance(name, str) and name.strip() for name in names)
            and names[0].strip().casefold() == names[1].strip().casefold()
            and all(isinstance(home, str) and home for home in homes)
            and realpath(os.path.expanduser(homes[0])) == realpath(os.path.expanduser(homes[1])))


def paid_owner_matches(record):
    owner = record.get('paidOwner')
    if not isinstance(owner, str) or not owner.startswith('claude:'):
        return True
    return owner in account_keys(record)[0]


def plan_freshness(i):
    record = identities[i] or {}
    fetched = record.get('limitsFetchedAt')
    if type(fetched) in (int, float):
        fetched = fetched / 1000 if 0 < fetched < 10**14 else None
    else:
        fetched = updated_timestamp(fetched)
    return (bool(record.get('limits')) and record.get('limitsStale') is not True,
            fetched if fetched is not None else float('-inf'), *freshness(i))


def verified_claude_source(candidate, latest):
    owner = candidate.get('paidOwner')
    if not isinstance(owner, str) or not owner.startswith('claude:') or not candidate.get('paidAllowance'):
        return False
    previous_name = candidate.get('accountName')
    latest_name = latest.get('accountName')
    return (not isinstance(latest_name, str) or not latest_name.strip() or
            isinstance(previous_name, str) and previous_name.strip().casefold() == latest_name.strip().casefold())


merged = []
for group in groups.values():
    current = [i for i in group if paid_owner_matches(identities[i] or {})]
    has_paid = any((identities[i] or {}).get('paidAllowance') for i in group)
    winner = max(current or group, key=plan_freshness if has_paid else freshness)
    if has_paid and not (identities[winner] or {}).get('paidAllowance'):
        # A newer Omarchy entry can omit its login and configuration home.
        # Keep the complete, still-current Claude report when its live profile
        # confirms the paid owner and the newer report names no competing login.
        owned = [i for i in current if records[i].get('mainframe')
                 and verified_claude_source(identities[i] or {}, identities[winner] or {})
                 and plan_freshness(i)[0] and plan_freshness(i)[1] > time.time() - 7200]
        if owned:
            winner = max(owned, key=plan_freshness)
    item = records[winner].copy()
    # A Mainframe record is always first in its group, and the only one there.
    if 'account' in records[group[0]]:
        item['account'] = records[group[0]]['account']
    raw = parsed[winner].copy() if isinstance(parsed[winner], dict) else None
    configured = [i for i in group if records[i].get('mainframe') and identities[i] is not None]
    if configured and not item.get('mainframe'):
        source = parsed[max(configured, key=freshness)]
        changed = False
        names = [entry.get('accountName') for entry in (source, raw)]
        login_changed = (all(isinstance(name, str) and name.strip() for name in names)
                         and names[0].strip().casefold() != names[1].strip().casefold())
        for key in ('id', 'name', 'provider', 'dir', 'configHash', 'collectorProvider', 'billing'):
            if key == 'name' and login_changed:
                continue
            if key in source and (key not in raw or raw[key] != source[key]):
                raw[key] = source[key]
                changed = True
        if changed:
            try:
                item['raw'] = json.dumps(raw, ensure_ascii=True)
            except (ValueError, RecursionError, MemoryError):
                item['raw'] = ''
                raw = None
    if isinstance(raw, dict) and not raw.get('paidAllowance'):
        paid = [i for i in current if i != winner and records[i].get('mainframe')
                and (identities[i] or {}).get('paidAllowance') and same_paid_account(parsed[i], parsed[winner])]
        if paid:
            source = parsed[max(paid, key=freshness)]
            raw['paidAllowance'] = source['paidAllowance']
            if source.get('paidOwner'):
                raw['paidOwner'] = source['paidOwner']
            item['raw'] = json.dumps(raw, ensure_ascii=True)
    if isinstance(raw, dict) and raw.get('paidAllowance') and raw.get('hasLocalStats') is False:
        label = raw.get('accountName')
        if isinstance(label, str) and label.strip():
            same_login = [i for i in group if i != winner and isinstance(parsed[i], dict)
                          and parsed[i].get('hasLocalStats') is not False and isinstance(parsed[i].get('accountName'), str)
                          and parsed[i]['accountName'].strip().casefold() == label.strip().casefold()]
            if same_login:
                source = parsed[max(same_login, key=freshness)]
                for key in ('hasLocalStats', 'todayPrompts', 'todaySessions', 'todayTotalTokens', 'recentDays', 'modelUsage', 'todayTokensByModel'):
                    if key in source:
                        raw[key] = source[key]
                item['raw'] = json.dumps(raw, ensure_ascii=True)
    merged.append((item, raw))
# The default Claude account owns shared projects when its record is present.
default_dir = realpath(str(Path.home() / '.claude'))
for i, (item, raw) in enumerate(merged):
    d = identity(raw)
    if not d or d.get('provider') != 'claude' or not d.get('dir'):
        continue
    try:
        directory = realpath(os.path.expanduser(d['dir']))
        if directory != default_dir:
            continue
        path = realpath(os.path.join(directory, 'projects'))
        for j, (_, earlier) in enumerate(merged[:i]):
            other = identity(earlier)
            if (other and other.get('provider') == 'claude' and other.get('dir') and
                    realpath(os.path.join(os.path.expanduser(other['dir']), 'projects')) == path):
                merged.insert(j, merged.pop(i))
                break
    except (ValueError, OSError):
        continue
    break
# Configured projects folders determine sharing; use history only without a directory.
histories, folders = {}, {}
for item, raw in merged:
    original_shared = {key: raw[key] for key in ('sharedStatsWith', 'sharedProjectsFolder') if key in raw} if isinstance(raw, dict) else {}
    if isinstance(raw, dict) and ('sharedStatsWith' in raw or 'sharedProjectsFolder' in raw):
        raw.pop('sharedStatsWith', None)
        raw.pop('sharedProjectsFolder', None)
    d = identity(raw)
    if d and d.get('provider') in ('claude', 'codex') and isinstance(d.get('name'), str) and d.get('dir'):
        try:
            key = (d['provider'], realpath(os.path.join(os.path.expanduser(d['dir']), 'projects')))
            if key in folders:
                raw['sharedStatsWith'] = folders[key]
                raw['sharedProjectsFolder'] = True
            elif d['name']:
                folders[key] = d['name']
        except (ValueError, OSError):
            pass
    elif d and d.get('provider') in ('claude', 'codex') and isinstance(d.get('name'), str):
        days = d.get('recentDays') if isinstance(d.get('recentDays'), list) else []
        models = d.get('modelUsage') if isinstance(d.get('modelUsage'), dict) else {}
        active_days = len({day['date'] for day in days if isinstance(day, dict) and isinstance(day.get('date'), str) and day['date'] and any(isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 for v in day.values())})
        tokens = sum(v for model in models.values() if isinstance(model, dict) for k, v in model.items() if k in ('inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens') and isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0)
        if active_days >= 2 and tokens >= 1000000:
            key = (d['provider'], json.dumps(days, sort_keys=True), json.dumps(models, sort_keys=True))
            if key in histories:
                raw['sharedStatsWith'] = histories[key]
            elif d['name']:
                histories[key] = d['name']
    current_shared = {key: raw[key] for key in ('sharedStatsWith', 'sharedProjectsFolder') if key in raw} if isinstance(raw, dict) else {}
    if original_shared != current_shared:
        item['raw'] = json.dumps(raw, ensure_ascii=True)
for item, raw in merged:
    if isinstance(raw, dict):
        had_keys = 'accountKeys' in raw or 'accountKeysStatus' in raw
        raw.pop('accountKeys', None)
        raw.pop('accountKeysStatus', None)
        try:
            keys, status = account_keys(raw)
        except Exception:
            keys, status = [], 'identity-unreadable'
        owner = raw.pop('paidOwner', None)
        if isinstance(owner, str) and owner.startswith('claude:') and owner not in keys:
            raw.pop('paidAllowance', None)
        if keys:
            raw['accountKeys'] = keys
        if status is not None:
            raw['accountKeysStatus'] = status
        if keys or status is not None or had_keys or owner:
            item['raw'] = json.dumps(raw, ensure_ascii=True)

def _history_number(value):
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _history_updated(value):
    return updated_timestamp(value)


def _history_reset(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
        if parsed.tzinfo is None:
            return None
        result = parsed.timestamp()
        return result if math.isfinite(result) else None
    except (ValueError, OverflowError, OSError):
        return None

def _history_fetched(value, now):
    if _history_number(value) and value > 0:
        stamp = value / 1000
    elif isinstance(value, str):
        # Match the strict timestamp grammar and millisecond precision in agents.js.
        match = re.fullmatch(r'(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)',
                             value, re.ASCII)
        if not match:
            return None
        year, month, day, hour, minute, second, fraction, zone = match.groups()
        year, month, day, hour, minute, second = map(int, (year, month, day, hour, minute, second))
        if not (hour <= 23 and minute <= 59 and second <= 59):
            return None
        offset = 0
        if zone != 'Z':
            zone_hours, zone_minutes = int(zone[1:3]), int(zone[-2:])
            if zone_hours > 23 or zone_minutes > 59:
                return None
            offset = (zone_hours * 60 + zone_minutes) * (1 if zone[0] == '+' else -1)
        try:
            parsed = datetime.datetime(year, month, day, hour, minute, second,
                                       int((fraction or '')[:3].ljust(3, '0')) * 1000,
                                       tzinfo=datetime.timezone.utc)
            parsed -= datetime.timedelta(minutes=offset)
            stamp = parsed.timestamp()
        except (ValueError, OverflowError, OSError):
            return None
    else:
        return None
    return stamp if stamp is not None and stamp > 0 and stamp <= now + 300 else None


def _history_directory():
    state = os.path.abspath(os.environ.get('XDG_STATE_HOME') or str(Path.home() / '.local/state'))
    os.makedirs(state, mode=0o700, exist_ok=True)
    parent = os.open(state, os.O_RDONLY | os.O_DIRECTORY)
    try:
        try:
            os.mkdir('mainframe', 0o700, dir_fd=parent)
        except FileExistsError:
            pass
        fd = os.open('mainframe', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            info = os.fstat(fd)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
                raise PermissionError('unsafe history directory')
            if stat.S_IMODE(info.st_mode) & 0o077:
                os.fchmod(fd, 0o700)
            return fd
        except BaseException:
            os.close(fd)
            raise
    finally:
        os.close(parent)


def _update_usage_history(merged, now):
    directory = _history_directory()
    temp_name = None
    lock_fd = None
    try:
        lock_fd = os.open('usage-history.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
        if not stat.S_ISREG(os.fstat(lock_fd).st_mode):
            raise ValueError('not a regular lock file')
        os.fchmod(lock_fd, 0o600)
        deadline = time.monotonic() + 2
        while True:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    return
                time.sleep(min(0.05, max(0, deadline - time.monotonic())))
        data = {}
        try:
            fd = os.open('usage-history.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            with os.fdopen(fd, 'rb') as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError('not a regular file')
                if stat.S_IMODE(info.st_mode) != 0o600:
                    os.fchmod(stream.fileno(), 0o600)
                contents = stream.read(512 * 1024 + 1)
            if len(contents) > 512 * 1024:
                raise ValueError('history too large')
            decoded = contents.decode('utf-8')
            if not json_depth_ok(decoded):
                raise ValueError('history too deep')
            def reject_constant(value):
                raise ValueError('non-finite history value')
            data = json.loads(decoded, parse_constant=reject_constant)
            if not isinstance(data, dict):
                data = {}
        except (OSError, ValueError, UnicodeError, RecursionError):
            data = {}
        clean = {}
        for key, samples in data.items():
            if not isinstance(key, str) or not isinstance(samples, list):
                continue
            valid = []
            for sample in samples:
                if not isinstance(sample, dict):
                    continue
                t, percent, reset = sample.get('time'), sample.get('percent'), sample.get('resetsAt')
                if (_history_number(t) and now - 8 * 86400 <= t <= now and _history_number(percent)
                        and 0 <= percent <= 100 and (reset is None or _history_number(reset))):
                    valid.append({'time': t, 'percent': percent, 'resetsAt': reset})
            if valid:
                clean[key] = sorted(valid, key=lambda sample: sample['time'])[-500:]
        for item, record in merged:
            if not isinstance(record, dict) or not isinstance(record.get('limits'), list):
                continue
            try:
                json.dumps(record, allow_nan=False)
            except (ValueError, TypeError, OverflowError):
                continue
            has_fetch_time = 'limitsFetchedAt' in record
            # An explicitly unusable fetch time must never create a history sample.
            observed = (_history_fetched(record['limitsFetchedAt'], now) if has_fetch_time
                        else _history_updated(record.get('updatedAt')))
            sample_time = now if observed is None else observed
            labels_seen = {}
            for limit in record['limits']:
                if not isinstance(limit, dict):
                    continue
                label = limit.get('title')
                if not isinstance(label, str) or not label:
                    label = limit.get('label')
                if not isinstance(label, str) or not label:
                    label = 'Limit'
                ident = record.get('id')
                if not isinstance(ident, str) or not ident:
                    ident = item['file']
                occurrence = labels_seen.get(label, 0)
                labels_seen[label] = occurrence + 1
                key = json.dumps([item['file'], ident, label, occurrence], ensure_ascii=True, separators=(',', ':'))
                samples = clean.get(key, [])
                percent = limit.get('percent')
                reset = _history_reset(limit.get('resetsAt'))
                if (record.get('limitsStale') is not True and (not has_fetch_time or observed is not None) and sample_time <= now and
                        _history_number(percent) and 0 <= percent <= 100 and
                        (observed is None or not samples or sample_time > samples[-1]['time'])):
                    if samples:
                        previous = samples[-1]
                        old_reset = previous['resetsAt']
                        if ((old_reset is not None and reset is not None and abs(reset - old_reset) > 3600)
                                or percent < previous['percent'] - 5):
                            samples = []
                    if (not samples or percent != samples[-1]['percent'] or reset != samples[-1]['resetsAt']
                            or sample_time - samples[-1]['time'] >= 600):
                        samples.append({'time': sample_time, 'percent': percent, 'resetsAt': reset})
                    clean[key] = samples[-500:]
                limit['history'] = [[sample['time'], sample['percent']] for sample in samples
                                    if sample['time'] >= now - 86400][-200:]
            item['raw'] = json.dumps(record, ensure_ascii=True, allow_nan=False)
        while len(clean) > 128:
            del clean[min(clean, key=lambda key: clean[key][-1]['time'])]
        encoded = json.dumps(clean, ensure_ascii=True, separators=(',', ':')).encode('utf-8')
        if len(encoded) > 512 * 1024:
            ordered = sorted((sample['time'], key, index) for key, samples in clean.items() for index, sample in enumerate(samples))
            low, high = 0, len(ordered)
            while low < high:
                middle = (low + high) // 2
                removed = {}
                for _, key, _ in ordered[:middle]:
                    removed[key] = removed.get(key, 0) + 1
                candidate = {key: samples[removed.get(key, 0):] for key, samples in clean.items() if len(samples) > removed.get(key, 0)}
                candidate_encoded = json.dumps(candidate, ensure_ascii=True, separators=(',', ':')).encode('utf-8')
                if len(candidate_encoded) <= 512 * 1024:
                    high = middle
                else:
                    low = middle + 1
            removed = {}
            for _, key, _ in ordered[:low]:
                removed[key] = removed.get(key, 0) + 1
            clean = {key: samples[removed.get(key, 0):] for key, samples in clean.items() if len(samples) > removed.get(key, 0)}
            encoded = json.dumps(clean, ensure_ascii=True, separators=(',', ':')).encode('utf-8')
        if clean == data:
            return
        temp_name = '.usage-history-' + secrets.token_hex(12)
        fd = os.open(temp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        with os.fdopen(fd, 'wb') as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(encoded)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_name, 'usage-history.json', src_dir_fd=directory, dst_dir_fd=directory)
        temp_name = None
    finally:
        if temp_name:
            try:
                os.unlink(temp_name, dir_fd=directory)
            except OSError:
                pass
        if lock_fd is not None:
            os.close(lock_fd)
        os.close(directory)


try:
    _update_usage_history(merged, time.time())
except Exception:
    pass
json.dump([item for item, _ in merged], sys.stdout, ensure_ascii=True)
