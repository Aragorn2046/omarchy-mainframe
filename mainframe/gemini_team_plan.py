#!/usr/bin/env python3
"""Report Gemini Team Premium from Omarchy's existing display cache."""
import datetime
import json
import os
from pathlib import Path
import re
import stat


MAX_BYTES = 256 * 1024
MAX_AGE = datetime.timedelta(hours=2)
TIERS = {'team premium', 'gemini team premium'}
WINDOW_LABELS = {
    'session': 'Session (5-hour)',
    'session (5-hour)': 'Session (5-hour)',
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


def iso_time(value):
    if isinstance(value, str) and ISO_TIME.fullmatch(value):
        try:
            return datetime.datetime.fromisoformat(value.upper().replace('Z', '+00:00'))
        except ValueError:
            pass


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


def report(source, now):
    result = {
        'provider': 'gemini',
        'category': 'llm',
        'billing': 'subscription',
        'ready': True,
        'hasLocalStats': False,
        'updatedAt': now.isoformat(),
        'authHelpText': ("No fresh quota readings are available. "
                         "Google's Antigravity CLI currently omits per-user quota values and reset dates for Team Premium."),
        'limits': [],
    }
    if (not isinstance(source, dict) or source.get('ready') is False
            or normalized(source.get('tierLabel')) not in TIERS
            or source.get('limitsStale', False) is not False):
        return result

    fetched = source.get('limitsFetchedAt')
    if isinstance(fetched, str):
        parsed = iso_time(fetched)
        fetched = parsed.timestamp() * 1000 if parsed is not None else None
    if type(fetched) not in (int, float) or not (now - MAX_AGE).timestamp() * 1000 <= fetched <= now.timestamp() * 1000:
        return result

    limits = quota_limits(source.get('limits'), now)
    if limits:
        result.update(limits=limits, limitsFetchedAt=int(fetched))
    return result


if __name__ == '__main__':
    source = read_display_record()
    print(json.dumps(report(source, datetime.datetime.now(datetime.timezone.utc))))
