#!/usr/bin/env python3
"""Record one account log line per Claude session start/resume and prompt."""
import os
import signal

if __name__ == '__main__':
    signal.signal(signal.SIGALRM, lambda _signum, _frame: os._exit(0))
    signal.setitimer(signal.ITIMER_REAL, 0.06)

import fcntl
import stat
import sys
import time

NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
LIMIT = 8 * 1024 * 1024
SID_CHARS = frozenset(b'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-')
ID_CHARS = SID_CHARS | frozenset(b'@:+')


def valid_sid(value):
    return isinstance(value, str) and 1 <= len(value) <= 128 and all(ord(c) in SID_CHARS for c in value)


def valid_id(value):
    return value if isinstance(value, str) and 1 <= len(value) <= 128 and all(ord(c) in ID_CHARS for c in value) else None


def valid_account(value):
    return value if isinstance(value, str) and 1 <= len(value) <= 160 and all(32 <= ord(c) <= 126 and c not in '\\"' for c in value) else None


def field(data, key, escapes=False):
    pos = data.find(key)
    if pos < 0:
        return None
    if data.find(key, pos + len(key)) >= 0:
        raise ValueError('duplicate key')
    pos += len(key)
    while pos < len(data) and data[pos] in b' \t\r\n':
        pos += 1
    if data[pos:pos + 1] != b':':
        raise ValueError('missing colon')
    pos += 1
    while pos < len(data) and data[pos] in b' \t\r\n':
        pos += 1
    if data[pos:pos + 1] != b'"':
        raise ValueError('not a string')
    pos += 1
    out = bytearray()
    while pos < len(data):
        char = data[pos]
        pos += 1
        if char == 34:
            end = pos
            while end < len(data) and data[end] in b' \t\r\n':
                end += 1
            if end == len(data) or data[end] not in (44, 125):
                raise ValueError('invalid string terminator')
            return bytes(out)
        if char == 92:
            if not escapes or pos == len(data) or data[pos] not in (34, 92):
                raise ValueError('invalid escape')
            char = data[pos]
            pos += 1
        if char < 32:
            raise ValueError('control character')
        out.append(char)
        if len(out) > 4096:
            raise ValueError('oversized string')
    raise ValueError('unterminated string')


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


def extract_identity(data, truncated):
    key = b'"oauthAccount"'
    pos = data.find(key)
    if pos < 0:
        if not truncated and (not data.strip().startswith(b'{') or not data.strip().endswith(b'}')):
            raise ValueError('incomplete identity')
        return None, None
    pos += len(key)
    while pos < len(data) and data[pos] in b' \t\r\n':
        pos += 1
    if data[pos:pos + 1] != b':':
        raise ValueError('missing colon')
    pos += 1
    end = min(len(data), pos + 8192)
    while pos < end and data[pos] in b' \t\r\n':
        pos += 1
    if pos >= end or data[pos:pos + 1] != b'{':
        raise ValueError('invalid account')
    start = pos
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
    uuid = field(account, b'"accountUuid"', True)
    email = field(account, b'"emailAddress"', True)
    try:
        uuid = uuid.decode('ascii') if uuid is not None else None
    except UnicodeDecodeError:
        uuid = None
    try:
        email = email.decode('ascii') if email is not None else None
    except UnicodeDecodeError:
        email = None
    return valid_id(uuid), valid_account(email)


def identity(state):
    directory = os.environ.get('CLAUDE_CONFIG_DIR')
    path = os.path.join(directory, '.claude.json') if directory else os.path.expanduser('~/.claude.json')
    cached = state['identity'].get(path)
    st = None
    try:
        st = os.stat(path)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError('unsafe identity')
        if cached and cached[:2] == [st.st_size, st.st_mtime_ns]:
            return (valid_id(cached[2]), valid_account(cached[3])), False
        data, actual = read_regular(path, LIMIT, follow=True, truncate=True)
        uuid, email = extract_identity(data, actual.st_size > LIMIT)
        state['identity'][path] = [actual.st_size, actual.st_mtime_ns, uuid, email]
        while len(state['identity']) > 16:
            del state['identity'][next(iter(state['identity']))]
        return (uuid, email), True
    except FileNotFoundError:
        return (None, None), False
    except (OSError, ValueError, TypeError, AttributeError):
        if st is not None and time.time_ns() - st.st_mtime_ns < 2_000_000_000:
            return None, False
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
    state = {'v': 1, 'identity': {}}
    try:
        data, _ = read_regular(path, 65536)
        lines = data.splitlines()
        if len(lines) > 16:
            return state
        for line in lines:
            parts = line.split(b'\t')
            if len(parts) != 6 or parts[0] != b'v1':
                continue
            try:
                name = os.fsdecode(bytes.fromhex(parts[1].decode('ascii')))
                size, mtime = int(parts[2]), int(parts[3])
                uuid = None if parts[4] == b'-' else parts[4].decode('ascii')
                email = None if parts[5] == b'-' else bytes.fromhex(parts[5].decode('ascii')).decode('ascii')
                if not name or size < 0 or mtime < 0 or (uuid is not None and valid_id(uuid) is None) or (email is not None and valid_account(email) is None):
                    continue
                state['identity'][name] = [size, mtime, uuid, email]
            except (ValueError, UnicodeError, OverflowError):
                continue
    except (OSError, ValueError):
        pass
    return state


def write_state(path, state):
    lines = []
    for name, (size, mtime, uuid, email) in list(state['identity'].items())[-16:]:
        if uuid == '-':
            continue
        lines.append('v1\t{}\t{}\t{}\t{}\t{}'.format(os.fsencode(name).hex(), size, mtime,
                     uuid or '-', email.encode('ascii').hex() if email else '-'))
    temp = os.path.join(os.path.dirname(path), '.account-log-state-' + os.urandom(12).hex())
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, ('\n'.join(lines) + '\n').encode('ascii'))
        os.close(fd)
        fd = -1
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
        remaining = 60 * 1024 * 1024
        while remaining:
            chunk = sys.stdin.buffer.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
    prefix = raw[:65536]
    try:
        sid = field(prefix, b'"session_id"')
        event = field(prefix, b'"hook_event_name"')
        return (sid.decode('ascii') if sid is not None else None,
                event.decode('ascii') if event is not None else None)
    except (ValueError, UnicodeError):
        return None, None


def run():
    now_ns = time.time_ns()
    sid, event_name = input_event()
    event = {'SessionStart': 'start', 'UserPromptSubmit': 'prompt'}.get(event_name)
    if not valid_sid(sid) or not event:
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
    host = os.uname().nodename.split('.')[0]
    if not valid_sid(host):
        host = 'unknown'
    def quoted(value):
        return 'null' if value is None else '"' + value + '"'
    encoded = ('{"v":1,"ts":' + quoted(stamp) + ',"event":' + quoted(event) +
               ',"provider":"claude","session_id":' + quoted(sid) + ',"account_id":' + quoted(uuid) +
               ',"account":' + quoted(email) + ',"host":' + quoted(host) + ',"harness":"claude-code"}\n').encode('ascii')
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
