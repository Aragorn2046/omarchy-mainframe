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
MAX_SSH_BYTES = 2 * 6 * MAX_BYTES + len(b'{"usage": "", "quota": ""}\n')
MAX_AGE = datetime.timedelta(hours=2)
MAX_SKEW = datetime.timedelta(minutes=5)
WEEK = datetime.timedelta(days=7)
SESSION = datetime.timedelta(hours=5)
SESSION_WITHOUT_RESET_MAX_AGE = datetime.timedelta(minutes=30)
SSH_TIMEOUT = 8
FLEET_PATH = '.cache/mainframe/gemini-fleet-usage.json'
QUOTA_PATH = '.cache/mainframe/gemini-plan-quota.json'
FLEET_ZONE = 'Europe/Amsterdam'
MAX_SAFE_INTEGER = 2**53 - 1
FLEET_SOURCES = ('local', 'cli', 'api', 'project', 'host', 'export')
TIERS = {'team premium', 'gemini team premium'}
WINDOW_LABELS = {
    # The downstream text filter rejects '5-hour' in the session label.
    'session': 'Session',
    'session (5-hour)': 'Session',
    'weekly': 'Weekly (7-day)',
    'weekly (7-day)': 'Weekly (7-day)',
}
ISO_TIME = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}'
                      r'(?::[0-9]{2}(?:\.[0-9]{1,9})?)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])')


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
                return raw.decode('utf-8')
    except (OSError, UnicodeError):
        pass


def remote_cache_command():
    source = f'''import json, os, stat
from contextlib import ExitStack
from pathlib import Path

FLEET_PATH = {FLEET_PATH!r}
QUOTA_PATH = {QUOTA_PATH!r}
MAX_BYTES = {MAX_BYTES}
'''
    source += inspect.getsource(read_cache_file)
    source += '''
print(json.dumps({'usage': read_cache_file(FLEET_PATH), 'quota': read_cache_file(QUOTA_PATH)}))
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
                    while len(output) <= MAX_SSH_BYTES:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0 or not selector.select(remaining):
                            return None
                        chunk = os.read(proc.stdout.fileno(), min(65536, MAX_SSH_BYTES + 1 - len(output)))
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
    if tars_ssh is None:
        return read_cache_file(FLEET_PATH), read_cache_file(QUOTA_PATH)
    try:
        parts = json.loads(read_cache_ssh(tars_ssh) or b'null')
        if isinstance(parts, dict):
            usage, quota = parts.get('usage'), parts.get('quota')
            return (usage if isinstance(usage, str) else None,
                    quota if isinstance(quota, str) else None)
    except (ValueError, RecursionError):
        pass
    return None, None


def iso_time(value):
    if isinstance(value, str) and ISO_TIME.fullmatch(value):
        try:
            return datetime.datetime.fromisoformat(value.upper().replace('Z', '+00:00'))
        except ValueError:
            pass


def token_count(value):
    return type(value) is int and 0 <= value <= MAX_SAFE_INTEGER


def fleet_usage(raw, now):
    if not raw or len(raw) > MAX_BYTES:
        return None
    try:
        usage = json.loads(raw.decode('utf-8'))
        missing = usage.get('missing') if isinstance(usage, dict) else None
        if (not isinstance(usage, dict) or type(usage.get('schema')) is not int or usage['schema'] != 1
                or usage.get('timezone') != FLEET_ZONE or type(usage.get('partial')) is not bool
                or not isinstance(missing, list) or len(missing) > 7
                or any(not isinstance(item, str) for item in missing)):
            return None
        sources = [item for item in missing if item in FLEET_SOURCES]
        stamp = iso_time(usage.get('generated_at'))
        if stamp is None or stamp.utcoffset() != datetime.timedelta() or stamp > now + datetime.timedelta(minutes=5):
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
    except (ValueError, KeyError, OverflowError, RecursionError):
        return None


def snapshot_limits(raw, now):
    try:
        snapshot = json.loads(raw) if raw else None
    except (ValueError, RecursionError):
        return [], 0
    if not isinstance(snapshot, dict) or type(snapshot.get('version')) is not int or snapshot['version'] != 1:
        return [], 0
    latest = snapshot.get('latest')
    if not isinstance(latest, dict) or latest.get('state') != 'ok':
        return [], 0
    stamp = iso_time(latest.get('ts'))
    if stamp is None or not -MAX_SKEW <= now - stamp <= MAX_AGE:
        return [], 0
    age = now - stamp
    limits = []
    for window, used_key, reset_key, duration in (('session', 'five_hour_used', 'five_hour_reset', SESSION),
                                                 ('weekly', 'weekly_used', 'reset', WEEK)):
        used = latest.get(used_key)
        if type(used) not in (int, float) or not 0 <= used <= 100:
            continue
        reset_value = latest.get(reset_key)
        reset = iso_time(reset_value)
        if reset is None or reset - stamp > duration + MAX_SKEW:
            if window == 'weekly' or age > SESSION_WITHOUT_RESET_MAX_AGE:
                continue
            reset = None
        elif reset <= now:
            continue
        meter = {'label': WINDOW_LABELS[window], 'percent': round(used, 2)}
        if reset is not None:
            meter['resetsAt'] = reset_value.upper()
        limits.append(meter)
    return limits, stamp.timestamp() * 1000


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
        return [], 0

    fetched = source.get('limitsFetchedAt')
    if isinstance(fetched, str):
        parsed = iso_time(fetched)
        fetched = parsed.timestamp() * 1000 if parsed is not None else None
    if type(fetched) not in (int, float) or not (now - MAX_AGE).timestamp() * 1000 <= fetched <= now.timestamp() * 1000:
        return [], 0
    return quota_limits(source.get('limits'), now), fetched


def report(source, now, snapshot=None):
    limits, fetched = max(display_limits(source, now), snapshot_limits(snapshot, now),
                          key=lambda reading: (len(reading[0]), reading[1]))
    result = {'provider': 'gemini', 'category': 'llm', 'billing': 'subscription',
              'ready': True, 'hasLocalStats': False, 'updatedAt': now.isoformat(), 'limits': limits}
    if limits:
        result['limitsFetchedAt'] = int(min(fetched, now.timestamp() * 1000))
    else:
        result['authHelpText'] = 'No fresh quota reading is available.'
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tars-ssh', metavar='ALIAS', help='read the usage export and quota snapshot from this SSH host alias')
    args = parser.parse_args()
    if args.tars_ssh is not None and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,62}', args.tars_ssh):
        parser.error('expected an SSH host alias')
    usage_data, snapshot = read_sources(args.tars_ssh)
    now = datetime.datetime.now(datetime.timezone.utc)
    result = report(read_display_record(), now, snapshot)
    usage = fleet_usage((usage_data or '').encode('utf-8', errors='surrogatepass'), now)
    if usage is not None:
        result['geminiUsage'] = usage
    print(json.dumps(result))
