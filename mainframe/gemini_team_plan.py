#!/usr/bin/env python3
"""Report Gemini Team Premium usage and quota readings."""
import argparse
from contextlib import ExitStack
import datetime
import inspect
import json
import math
import os
from pathlib import Path
import re
import selectors
import shlex
import stat
import subprocess
import time
from zoneinfo import ZoneInfo


MAX_BYTES = 256 * 1024
MAX_AGE = datetime.timedelta(hours=2)
MAX_SKEW = datetime.timedelta(minutes=5)
WEEK = datetime.timedelta(days=7)
SESSION = datetime.timedelta(hours=5)
SSH_TIMEOUT = 8
FLEET_PATH = '.cache/mainframe/gemini-fleet-usage.json'
QUOTA_PATH = '.cache/mainframe/gemini-plan-quota.json'
FLEET_ZONE = 'Europe/Amsterdam'
MAX_SAFE_INTEGER = 2**53 - 1
FLEET_SOURCES = ('local', 'cli', 'api', 'project', 'host', 'export')
TIERS = {'team premium', 'gemini team premium'}
WINDOW_LABELS = {
    'session': 'Session (5-hour)',
    'session (5-hour)': 'Session (5-hour)',
    'weekly': 'Weekly (7-day)',
    'weekly (7-day)': 'Weekly (7-day)',
}
ISO_TIME = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}'
                      r'(?::[0-9]{2}(?:\.[0-9]{1,9})?)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])')
INVALID_JSON = object()


def read_display_record():
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    try:
        directory = os.open(state / 'omarchy/agents/usage', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fd = os.open('agy.json', os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
            with os.fdopen(fd, 'rb') as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
                    return None
                raw = stream.read(MAX_BYTES + 1)
        finally:
            os.close(directory)
        if len(raw) <= MAX_BYTES:
            return json.loads(raw.decode('utf-8'))
    except (OSError, ValueError, RecursionError):
        pass


def read_cache_file(path):
    try:
        uid = os.geteuid()
        directories, filename = path.rsplit('/', 1)
        flags = os.O_RDONLY | os.O_DIRECTORY
        with ExitStack() as stack:
            directory = os.open(Path.home(), flags)
            stack.callback(os.close, directory)
            for name in directories.split('/'):
                directory = os.open(name, flags | os.O_NOFOLLOW, dir_fd=directory)
                stack.callback(os.close, directory)
                if os.fstat(directory).st_uid != uid:
                    return None
            fd = os.open(filename, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
            stream = stack.enter_context(os.fdopen(fd, 'rb'))
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid
                    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > MAX_BYTES):
                return None
            raw = stream.read(MAX_BYTES + 1)
            if len(raw) <= MAX_BYTES:
                return raw
    except OSError:
        pass


def json_object(pairs):
    value = {}
    for key, item in pairs:
        value[key] = INVALID_JSON if key in value else item
    return value


def decode_json(raw):
    try:
        if raw:
            # Keep an invalid SSH member from rejecting the other member.
            return json.loads(raw.decode('utf-8'), object_pairs_hook=json_object,
                              parse_int=lambda value: int(value) if len(value) <= 310 else INVALID_JSON)
    except (ValueError, RecursionError):
        pass


def remote_cache_command():
    # Send the same reader and validators to hosts that only have the cache files.
    source = f'''import datetime, json, math, os, re, stat
from contextlib import ExitStack
from pathlib import Path
from zoneinfo import ZoneInfo

FLEET_PATH = {FLEET_PATH!r}
QUOTA_PATH = {QUOTA_PATH!r}
FLEET_ZONE = {FLEET_ZONE!r}
FLEET_SOURCES = {FLEET_SOURCES!r}
MAX_BYTES = {MAX_BYTES}
MAX_SAFE_INTEGER = {MAX_SAFE_INTEGER}
MAX_SKEW = {MAX_SKEW!r}
WEEK = {WEEK!r}
ISO_TIME = re.compile({ISO_TIME.pattern!r})
INVALID_JSON = object()
'''
    functions = (read_cache_file, json_object, decode_json, iso_time, token_count, fleet_usage, quota_snapshot)
    source += '\n'.join(inspect.getsource(function) for function in functions)
    source += '''
now = datetime.datetime.now(datetime.timezone.utc)
usage = fleet_usage(decode_json(read_cache_file(FLEET_PATH)), now)
quota = quota_snapshot(decode_json(read_cache_file(QUOTA_PATH)), now)
print(json.dumps({'usage': usage, 'quota': quota}, allow_nan=False))
'''
    return shlex.join(['python3', '-c', source])


def read_cache_ssh(alias):
    argv = ['ssh', '-nT', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes',
            '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'PermitLocalCommand=no',
            '-o', 'ControlPath=none',
            '--', alias, remote_cache_command()]
    try:
        with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            deadline = time.monotonic() + SSH_TIMEOUT
            output = bytearray()
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(proc.stdout, selectors.EVENT_READ)
                    while len(output) <= MAX_BYTES:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0 or not selector.select(remaining):
                            return None
                        chunk = os.read(proc.stdout.fileno(), min(65536, MAX_BYTES + 1 - len(output)))
                        if not chunk:
                            if proc.wait(timeout=max(0, deadline - time.monotonic())) == 0:
                                return output
                            return None
                        output.extend(chunk)
            finally:
                if proc.poll() is None:
                    proc.kill()
    except (OSError, subprocess.SubprocessError):
        pass


def read_sources(tars_ssh):
    if tars_ssh is not None:
        parts = decode_json(read_cache_ssh(tars_ssh))
        return (parts.get('usage'), parts.get('quota')) if isinstance(parts, dict) else (None, None)
    return decode_json(read_cache_file(FLEET_PATH)), decode_json(read_cache_file(QUOTA_PATH))


def iso_time(value):
    if isinstance(value, str) and ISO_TIME.fullmatch(value):
        try:
            return datetime.datetime.fromisoformat(value.upper().replace('Z', '+00:00'))
        except ValueError:
            pass


def token_count(value):
    return type(value) is int and 0 <= value <= MAX_SAFE_INTEGER


def fleet_usage(usage, now):
    if not isinstance(usage, dict):
        return None
    try:
        json.dumps(usage, allow_nan=False)
        missing = usage.get('missing')
        if (type(usage.get('schema')) is not int or usage['schema'] != 1
                or usage.get('timezone') != FLEET_ZONE or type(usage.get('partial')) is not bool
                or not isinstance(missing, list) or len(missing) > 7
                or any(not isinstance(item, str) for item in missing)):
            return None
        sources = [item for item in missing if item in FLEET_SOURCES]
        stamp = iso_time(usage.get('generated_at'))
        if stamp is None or stamp.utcoffset() != datetime.timedelta() or stamp - now > MAX_SKEW:
            return None
        last_day = stamp.astimezone(ZoneInfo(FLEET_ZONE)).date()
        start = last_day - datetime.timedelta(days=6)
        days = usage.get('days')
        if not isinstance(days, list) or len(days) > 7:
            return None
        clean_days = []
        previous = start - datetime.timedelta(days=1)
        for day in days:
            if not isinstance(day, dict) or not isinstance(day.get('date'), str) or not token_count(day.get('tokens')):
                return None
            date = datetime.date.fromisoformat(day['date'])
            if date.isoformat() != day['date'] or not previous < date <= last_day or date < start:
                return None
            previous = date
            clean_day = {'date': day['date'], 'tokens': day['tokens']}
            for key in ('input', 'output'):
                if key in day:
                    if not token_count(day[key]) or day[key] > day['tokens']:
                        return None
                    clean_day[key] = day[key]
            clean_days.append(clean_day)
        clean = {'schema': 1, 'generated_at': stamp.isoformat(), 'timezone': FLEET_ZONE,
                 'days': clean_days, 'partial': usage['partial'] or len(sources) != len(missing),
                 'missing': sources}
        if 'cost_usd' in usage:
            cost = usage['cost_usd']
            if type(cost) not in (int, float) or not math.isfinite(cost) or cost < 0:
                return None
            clean['cost_usd'] = cost
        return clean
    except (ValueError, TypeError, KeyError, OverflowError, RecursionError):
        return None


def quota_snapshot(snapshot, now):
    if not isinstance(snapshot, dict) or type(snapshot.get('version')) is not int or snapshot['version'] != 1:
        return None
    latest = snapshot.get('latest')
    if not isinstance(latest, dict) or latest.get('state') != 'ok':
        return None
    try:
        json.dumps(snapshot, allow_nan=False)
    except (ValueError, TypeError, RecursionError):
        return None
    stamp = iso_time(latest.get('ts'))
    weekly_reset = iso_time(latest.get('reset'))
    if stamp is None or weekly_reset is None or not -MAX_SKEW <= now - stamp <= WEEK or weekly_reset - stamp > WEEK:
        return None
    session_reset = latest.get('five_hour_reset')
    if session_reset is not None and iso_time(session_reset) is None:
        return None
    for key in ('weekly_used', 'five_hour_used'):
        used = latest.get(key)
        if type(used) not in (int, float) or not 0 <= used <= 100:
            return None
    pace = latest.get('pace')
    if pace is not None and type(pace) not in (int, float):
        return None
    return {'version': 1, 'latest': {key: latest[key] for key in (
        'ts', 'state', 'weekly_used', 'five_hour_used', 'reset', 'five_hour_reset') if key in latest}}


def snapshot_limits(snapshot, now):
    if snapshot is None:
        return {}
    latest = snapshot['latest']
    stamp = iso_time(latest['ts'])
    age = now - stamp
    limits = []
    for window, used, reset_key in (('session', 'five_hour_used', 'five_hour_reset'),
                                    ('weekly', 'weekly_used', 'reset')):
        reset = latest.get(reset_key)
        if (reset is not None and iso_time(reset) <= now) or (reset is None and age >= SESSION):
            continue
        meter = {'label': WINDOW_LABELS[window], 'percent': round(latest[used], 2)}
        if reset is not None:
            meter['resetsAt'] = reset.upper()
        limits.append(meter)
    if not limits:
        return {}
    reading = {'limits': limits, 'limitsFetchedAt': int(stamp.timestamp() * 1000), 'limitsSource': 'snapshot'}
    if age > MAX_AGE:
        reading['limitsStale'] = True
    return reading


def normalized(value):
    return ' '.join(value.casefold().split()) if isinstance(value, str) else ''


def quota_limits(limits, now):
    windows = {}
    if not isinstance(limits, list):
        return []
    for limit in limits:
        if not isinstance(limit, dict):
            continue
        label = WINDOW_LABELS.get(normalized(limit.get('label', limit.get('title'))))
        title = WINDOW_LABELS.get(normalized(limit.get('title'))) if 'title' in limit else label
        used = limit.get('percent')
        if not label or title != label or type(used) not in (int, float) or not 0 <= used <= 1:
            continue
        # Omarchy's agy collector writes the used share as a fraction.
        meter = {'label': label, 'percent': round(used * 100, 2)}
        reset_value = limit.get('resetsAt')
        if reset_value not in (None, ''):
            reset = iso_time(reset_value)
            if reset is None or reset <= now:
                continue
            meter['resetsAt'] = reset_value.upper()
        windows.setdefault(label, meter)
    return list(windows.values())


def display_limits(source, now):
    if (not isinstance(source, dict) or source.get('ready') is False
            or normalized(source.get('tierLabel')) not in TIERS
            or source.get('limitsStale', False) is not False):
        return {}

    fetched = source.get('limitsFetchedAt')
    if isinstance(fetched, str):
        parsed = iso_time(fetched)
        fetched = parsed.timestamp() * 1000 if parsed is not None else None
    if type(fetched) not in (int, float) or not (now - MAX_AGE).timestamp() * 1000 <= fetched <= now.timestamp() * 1000:
        return {}

    limits = quota_limits(source.get('limits'), now)
    if limits:
        return {'limits': limits, 'limitsFetchedAt': int(fetched)}
    return {}


def report(source, now, snapshot=None):
    reading = display_limits(source, now) or snapshot_limits(quota_snapshot(snapshot, now), now)
    return {'provider': 'gemini', 'category': 'llm', 'billing': 'subscription',
            'ready': True, 'hasLocalStats': False, 'updatedAt': now.isoformat(),
            **(reading or {'limits': [], 'authHelpText': 'No fresh quota reading is available.'})}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tars-ssh', metavar='ALIAS', help='read the usage export and quota snapshot from this SSH host alias')
    args = parser.parse_args()
    if args.tars_ssh is not None and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,62}', args.tars_ssh):
        parser.error('expected an SSH host alias')
    usage_data, snapshot = read_sources(args.tars_ssh)
    now = datetime.datetime.now(datetime.timezone.utc)
    result = report(read_display_record(), now, snapshot)
    usage = fleet_usage(usage_data, now)
    if usage is not None:
        result['geminiUsage'] = usage
    print(json.dumps(result))
