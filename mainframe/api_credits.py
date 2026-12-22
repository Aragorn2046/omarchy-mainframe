#!/usr/bin/env python3
"""Read Mainframe's optional API credit display cache."""
from contextlib import ExitStack
import datetime
import json
import os
from pathlib import Path
import re
import stat


CACHE_NAME = 'api-credits-display.json'
MAX_BYTES = 4096
POOLS = ('claude-1', 'claude-2', 'openai-1')
STATES = ('ok', 'sign_in_needed', 'unavailable')
DATE = r'[0-9]{4}-[0-9]{2}-[0-9]{2}'
ISO_TIME = DATE + (r'[Tt][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?'
                   r'(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])')


def read_regular(path, limit, directory):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError('Invalid file')
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) not in (0o400, 0o600):
            raise ValueError('Invalid cache permissions')
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError('File exceeds size limit')
    return raw


def read_local_cache():
    home = Path.home()
    # Check absence without reading file contents through an unvalidated directory.
    try:
        os.lstat(home / '.cache' / 'mainframe' / CACHE_NAME)
    except (FileNotFoundError, NotADirectoryError):
        return None
    with ExitStack() as stack:
        flags = os.O_RDONLY | os.O_DIRECTORY
        directory = os.open(home, flags)
        stack.callback(os.close, directory)
        for name in ('.cache', 'mainframe'):
            directory = os.open(name, flags | os.O_NOFOLLOW, dir_fd=directory)
            stack.callback(os.close, directory)
            info = os.fstat(directory)
            if info.st_uid != os.geteuid() or info.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
                raise ValueError('Invalid cache directory permissions')
        return read_regular(CACHE_NAME, MAX_BYTES, directory)


def parse_time(value, allow_date=False):
    if isinstance(value, str):
        try:
            if allow_date and re.fullmatch(DATE, value):
                return datetime.date.fromisoformat(value)
            if re.fullmatch(ISO_TIME, value):
                return datetime.datetime.fromisoformat(value.upper().replace('Z', '+00:00'))
        except ValueError:
            pass


def project(data, now):
    if not isinstance(data, list) or len(data) > len(POOLS):
        raise ValueError('Invalid API credit projection')
    rows = {}
    for row in data:
        if not isinstance(row, dict):
            continue
        pool, status = row.get('pool'), row.get('status')
        if pool not in POOLS or rows.get(pool):
            continue
        rows[pool] = None
        if status not in STATES:
            continue
        clean = {'pool': pool, 'status': status}
        if 'reading' in row:
            reading = row['reading']
            if not isinstance(reading, dict):
                continue
            remaining, total = reading.get('remaining_cents'), reading.get('total_cents')
            expires, observed = reading.get('expires_at'), reading.get('observed_at')
            at = parse_time(observed)
            if (type(remaining) is not int or type(total) is not int or not 0 <= remaining <= total <= 100000000
                    or total == 0 or parse_time(expires, allow_date=True) is None or at is None or at > now
                    or (at == now and re.search(r'\.[0-9]{6}[0-9]*[1-9]', observed))):
                continue
            clean['reading'] = {'remaining_cents': remaining, 'total_cents': total,
                                'expires_at': expires, 'observed_at': observed}
        elif status == 'ok':
            continue
        rows[pool] = clean
    if data and not rows:
        raise ValueError('No recognized API credit pools')
    return [rows[pool] or {'pool': pool, 'status': 'unavailable'} for pool in POOLS if pool in rows]


def snapshot():
    try:
        raw = read_local_cache()
        if raw is None:
            return {'status': 'missing'}
        rows = project(json.loads(raw.decode('utf-8')), datetime.datetime.now(datetime.timezone.utc))
    except FileNotFoundError:
        return {'status': 'missing'}
    except (OSError, ValueError, RecursionError):
        return {'status': 'unavailable'}
    return {'status': 'ok', 'api_credits': rows}


if __name__ == '__main__':
    print(json.dumps(snapshot()))
