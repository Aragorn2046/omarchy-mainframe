#!/usr/bin/env python3
"""Record one account log line per Claude session start/resume and prompt.

Each line contains the session ID, account UUID and email from the active
configuration folder's identity file, host, and harness. The default log is
${XDG_STATE_HOME:-$HOME/.local/state}/mainframe/account-log.jsonl; an absolute
MAINFRAME_ACCOUNT_LOG overrides it. Prompts, tokens, and credentials are never
stored. Errors fail open. Register this script for both SessionStart and
UserPromptSubmit in Claude Code settings.
"""
import os
import signal

if __name__ == '__main__':
    signal.signal(signal.SIGALRM, lambda _signum, _frame: os._exit(0))
    signal.setitimer(signal.ITIMER_REAL, 0.1)

import fcntl
import json
import re
import stat
import sys
import time

SID = re.compile(r'^[A-Za-z0-9._-]{1,128}$')
ACCOUNT_ID = re.compile(r'^[A-Za-z0-9._@:+-]{1,128}$')
NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
LIMIT = 8 * 1024 * 1024
OAUTH_KEY = re.compile(rb'"oauthAccount"\s*:')
IDENTITY_FIELD = re.compile(rb'"(accountUuid|emailAddress)"\s*:\s*"((?:[^"\\\x00-\x1f]|\\["\\])*)"\s*(?=,|})')
JSON_TOKEN = re.compile(rb'\s*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null|[{}\[\],:])')


class IdentityScanLimit(ValueError):
    pass


def valid_id(value):
    return value if isinstance(value, str) and ACCOUNT_ID.fullmatch(value) else None


def valid_account(value):
    return value if isinstance(value, str) and 1 <= len(value) <= 160 and all(ord(c) >= 32 and ord(c) != 127 and not 0x80 <= ord(c) <= 0x9f for c in value) else None


def log_path():
    override = os.environ.get('MAINFRAME_ACCOUNT_LOG', '')
    if override and os.path.isabs(override):
        return override
    return os.path.join(os.environ.get('XDG_STATE_HOME') or os.path.expanduser('~/.local/state'), 'mainframe', 'account-log.jsonl')


def safe_paths(paths):
    for path in paths:
        try:
            if stat.S_ISLNK(os.lstat(path).st_mode):
                return False
        except FileNotFoundError:
            pass
    return True


def secure_directory(directory):
    try:
        created = False
        try:
            os.makedirs(directory, mode=0o700)
            created = True
        except FileExistsError:
            pass
        st = os.lstat(directory)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
            return False
        default = os.path.join(os.environ.get('XDG_STATE_HOME') or os.path.expanduser('~/.local/state'), 'mainframe')
        override = os.environ.get('MAINFRAME_ACCOUNT_LOG', '')
        default_used = not (override and os.path.isabs(override))
        if created or (default_used and os.path.abspath(directory) == os.path.abspath(default)):
            if stat.S_IMODE(st.st_mode) != 0o700:
                try:
                    os.chmod(directory, 0o700, follow_symlinks=False)
                except NotImplementedError:
                    fd = os.open(directory, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | NOFOLLOW)
                    try:
                        current = os.fstat(fd)
                        if not stat.S_ISDIR(current.st_mode) or current.st_uid != os.getuid() or (current.st_dev, current.st_ino) != (st.st_dev, st.st_ino):
                            return False
                        os.fchmod(fd, 0o700)
                    finally:
                        os.close(fd)
                st = os.lstat(directory)
            return stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == 0o700
        return not (st.st_mode & 0o022)
    except OSError:
        return False


def read_regular(path, limit, follow=False, truncate=False):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | (0 if follow else NOFOLLOW))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or (st.st_size > limit and not truncate):
            raise ValueError('unsafe file')
        with os.fdopen(fd, 'rb') as stream:
            fd = -1
            data = stream.read(limit if truncate else limit + 1)
        if not truncate and len(data) > limit:
            raise ValueError('oversized file')
        return data, st
    finally:
        if fd != -1:
            os.close(fd)


def json_object_keys(data):
    """Validate bounded JSON syntax and return offsets of direct object keys."""
    stack, root, keys = [], False, []
    pos, tokens = 0, 0
    while pos < len(data):
        tokens += 1
        if tokens > 4096:
            raise IdentityScanLimit('too many JSON tokens')
        match = JSON_TOKEN.match(data, pos)
        if not match:
            if data[pos:].strip():
                raise ValueError('invalid JSON')
            break
        token, pos = match.group(1), match.end()
        if stack and stack[-1][0] == 'object' and stack[-1][1] in ('key', 'first_key'):
            if token == b'}' and stack[-1][1] == 'first_key':
                stack.pop()
                continue
            if not token.startswith(b'"'):
                raise ValueError('invalid object key')
            if len(stack) == 1:
                keys.append((token, match.start(1)))
            stack[-1][1] = 'colon'
            continue
        if stack and stack[-1][1] == 'colon':
            if token != b':':
                raise ValueError('missing colon')
            stack[-1][1] = 'value'
            continue
        if stack and stack[-1][1] == 'after':
            kind = stack[-1][0]
            if token == (b'}' if kind == 'object' else b']'):
                stack.pop()
            elif token == b',':
                stack[-1][1] = 'key' if kind == 'object' else 'value'
            else:
                raise ValueError('invalid separator')
            continue
        if stack and stack[-1] == ['array', 'first_value'] and token == b']':
            stack.pop()
            continue
        if stack:
            if stack[-1][1] not in ('value', 'first_value'):
                raise ValueError('unexpected value')
            stack[-1][1] = 'after'
        elif root:
            raise ValueError('extra JSON value')
        else:
            root = True
            if token != b'{':
                raise ValueError('not an object')
        if token == b'{':
            stack.append(['object', 'first_key'])
        elif token == b'[':
            stack.append(['array', 'first_value'])
        elif token in (b'}', b']', b',', b':'):
            raise ValueError('unexpected token')
    if not root or stack:
        raise ValueError('incomplete JSON')
    return keys


def extract_identity(data, truncated):
    match = OAUTH_KEY.search(data)
    if not match:
        if truncated:
            raise ValueError('identity incomplete')
        try:
            json_object_keys(data)
        except IdentityScanLimit:
            return None, None
        return None, None
    start = match.end()
    while start < len(data) and data[start] in b' \t\r\n':
        start += 1
    if start == len(data) or data[start:start + 1] != b'{':
        raise ValueError('invalid account')
    end = min(len(data), start + 8192)
    depth, quoted, escaped = 0, False, False
    for pos in range(start, end):
        char = data[pos]
        if quoted:
            if escaped:
                escaped = False
            elif char == 92:
                escaped = True
            elif char == 34:
                quoted = False
        elif char == 34:
            quoted = True
        elif char == 123:
            depth += 1
        elif char == 125:
            depth -= 1
            if not depth:
                account = data[start:pos + 1]
                break
    else:
        raise ValueError('incomplete account')
    values = {}
    for key_token, offset in json_object_keys(account):
        if key_token not in (b'"accountUuid"', b'"emailAddress"'):
            continue
        field = IDENTITY_FIELD.match(account, offset)
        if field is None:
            raise ValueError('malformed identity')
        key = field.group(1)
        if key in values:
            raise ValueError('duplicate identity')
        raw = re.sub(rb'\\(["\\])', rb'\1', field.group(2))
        values[key] = raw.decode('utf-8')
    return valid_id(values.get(b'accountUuid')), valid_account(values.get(b'emailAddress'))


def identity(state):
    directory = os.environ.get('CLAUDE_CONFIG_DIR')
    path = os.path.join(directory, '.claude.json') if directory else os.path.expanduser('~/.claude.json')
    cached = state['identity'].get(path)
    try:
        st = os.stat(path)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError('unsafe identity')
        if isinstance(cached, list) and len(cached) == 4 and cached[:2] == [st.st_size, st.st_mtime_ns]:
            return (valid_id(cached[2]), valid_account(cached[3])), False
        data, actual = read_regular(path, LIMIT, follow=True, truncate=True)
        uuid, email = extract_identity(data, actual.st_size > LIMIT)
        state['identity'][path] = [actual.st_size, actual.st_mtime_ns, uuid, email]
        while len(state['identity']) > 16:
            del state['identity'][next(iter(state['identity']))]
        return (uuid, email), True
    except FileNotFoundError:
        return (None, None), False
    except (OSError, ValueError, TypeError, AttributeError, RecursionError):
        if 'st' in locals() and 0 <= time.time_ns() - st.st_mtime_ns < 2_000_000_000 and isinstance(cached, list) and len(cached) == 4:
            return (valid_id(cached[2]), valid_account(cached[3])), False
        return (None, None), False


def clean_state_temps(directory):
    now = time.time()
    seen = 0
    with os.scandir(directory) as entries:
        for entry in entries:
            if entry.name.startswith('.account-log-state-'):
                try:
                    if entry.is_file(follow_symlinks=False) and now - entry.stat(follow_symlinks=False).st_mtime > 60:
                        os.unlink(entry.path)
                except OSError:
                    pass
                # Bound directory work even when the matching entries are recent.
                seen += 1
                if seen >= 20:
                    break


def load_state(path):
    try:
        data, _ = read_regular(path, 1024 * 1024)
        state = json.loads(data)
        if state.get('v') != 1 or not isinstance(state.get('identity'), dict):
            raise ValueError('invalid state')
        return {'v': 1, 'identity': state['identity']}
    except (OSError, ValueError, TypeError, AttributeError, RecursionError):
        return {'v': 1, 'identity': {}}


def write_state(path, state):
    temp = os.path.join(os.path.dirname(path), '.account-log-state-' + os.urandom(12).hex())
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as out:
            fd = -1
            json.dump(state, out, separators=(',', ':'))
        if safe_paths([path]):
            os.replace(temp, path)
    finally:
        if fd != -1:
            os.close(fd)
        if os.path.exists(temp):
            os.unlink(temp)


def input_event():
    raw = sys.stdin.buffer.read(4 * 1024 * 1024 + 1)
    if len(raw) > 4 * 1024 * 1024:
        prefix = raw[:65536]
        remaining = 60 * 1024 * 1024
        while remaining:
            chunk = sys.stdin.buffer.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
        sid = re.search(rb'"session_id"\s*:\s*"([A-Za-z0-9._-]{1,128})"', prefix)
        event = re.search(rb'"hook_event_name"\s*:\s*"(SessionStart|UserPromptSubmit)"', prefix)
        return (sid.group(1).decode(), event.group(1).decode()) if sid and event else (None, None)
    obj = json.loads(raw)
    return obj.get('session_id'), obj.get('hook_event_name')


def run():
    now_ns = time.time_ns()
    sid, event_name = input_event()
    event = {'SessionStart': 'start', 'UserPromptSubmit': 'prompt'}.get(event_name)
    if not isinstance(sid, str) or not SID.fullmatch(sid) or not event:
        return
    path = log_path()
    directory = os.path.dirname(path)
    if not secure_directory(directory):
        return
    clean_state_temps(directory)
    lock_path = os.path.join(directory, 'account-log.lock')
    state_path = os.path.join(directory, 'account-log.state.json')
    paths = [path, path + '.1', lock_path, state_path]
    if not safe_paths(paths):
        return
    state = load_state(state_path)
    account, changed = identity(state)
    if account is None:
        return
    if changed:
        try:
            write_state(state_path, state)
        except (OSError, ValueError, TypeError):
            pass
    uuid, email = account
    stamp = time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(now_ns // 1000000000)) + '.{:03d}Z'.format(now_ns // 1000000 % 1000)
    line = {'v': 1, 'ts': stamp, 'event': event, 'provider': 'claude', 'session_id': sid,
            'account_id': uuid, 'account': email, 'host': os.uname().nodename.split('.')[0], 'harness': 'claude-code'}
    encoded = (json.dumps(line, ensure_ascii=True, separators=(',', ':')) + '\n').encode()
    if len(encoded) > 4096:
        return
    lock = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_NONBLOCK | NOFOLLOW, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(lock).st_mode):
            return
        os.fchmod(lock, 0o600)
        locked = False
        deadline = time.monotonic() + 0.020
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    break
                time.sleep(0.002)
        if not safe_paths(paths):
            return
        if locked:
            try:
                st = os.stat(path, follow_symlinks=False)
                if not stat.S_ISREG(st.st_mode):
                    return
                if st.st_size > 4 * 1024 * 1024:
                    os.replace(path, path + '.1')
            except FileNotFoundError:
                pass
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NONBLOCK | NOFOLLOW, 0o600)
        try:
            if stat.S_ISREG(os.fstat(fd).st_mode):
                os.fchmod(fd, 0o600)
                os.write(fd, encoded)
        finally:
            os.close(fd)
    finally:
        os.close(lock)


if __name__ == '__main__':
    try:
        run()
    except BaseException:
        pass
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
