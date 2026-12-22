#!/usr/bin/env python3
"""Read Mainframe's optional API credit display cache."""
from contextlib import ExitStack
import datetime
import hashlib
import inspect
import ipaddress
import json
import os
from pathlib import Path
import re
import selectors
import signal
import socket
import stat
import subprocess
import sys
import time

from config_manager import CONFIG, read_state, valid_activations, validate_host


CACHE_NAME = 'api-credits-display.json'
MAX_BYTES = 4096
CONFIG_MAX_BYTES = 256 * 1024
SSH_TIMEOUT = 8
POOLS = ('claude-1', 'claude-2', 'openai-1')
STATES = ('ok', 'sign_in_needed', 'unavailable')
DATE = r'[0-9]{4}-[0-9]{2}-[0-9]{2}'
ISO_TIME = DATE + (r'[Tt][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?'
                   r'(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])')
SSH_ALIAS = re.compile(r'(?:[A-Za-z0-9._][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*')


def read_regular(path, limit, directory=None):
    flags = os.O_RDONLY | os.O_NONBLOCK
    if directory is not None:
        flags |= os.O_NOFOLLOW
    fd = os.open(path, flags, dir_fd=directory)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError('Invalid file')
        if directory is not None and (info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) not in (0o400, 0o600)):
            raise ValueError('Invalid cache permissions')
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError('File exceeds size limit')
    return raw


def read_local_cache():
    with ExitStack() as stack:
        flags = os.O_RDONLY | os.O_DIRECTORY
        directory = os.open(Path.home(), flags)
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


def cache_snapshot(source):
    try:
        raw = read_local_cache()
    except FileNotFoundError:
        return {'source': source, 'status': 'missing'}
    except OSError:
        return {'source': source, 'status': 'unavailable'}
    rows = project(json.loads(raw.decode('utf-8')), datetime.datetime.now(datetime.timezone.utc))
    return {'source': source, 'status': 'ok', 'api_credits': rows}


def remote_source():
    # sshd supplies the server address and port for this session, including through a proxy.
    connection = os.environ.get('SSH_CONNECTION', '')
    if len(connection) > 256:
        raise ValueError('Invalid SSH connection')
    _, _, address, port = connection.split()
    if not port.isascii() or not port.isdecimal() or not 1 <= int(port) <= 65535:
        raise ValueError('Invalid SSH port')
    endpoint = [str(ipaddress.ip_address(address)), int(port), socket.gethostname(), os.geteuid(), str(Path.home())]
    return 'ssh:' + hashlib.sha256(json.dumps(endpoint).encode('utf-8')).hexdigest()


def configured_host():
    try:
        settings = json.loads(read_regular(CONFIG / 'settings.json', CONFIG_MAX_BYTES))
    except FileNotFoundError:
        return None
    if not isinstance(settings, dict):
        raise ValueError('Invalid settings')
    alias = settings.get('apiCreditsHost')
    if alias is None:
        return None
    if not isinstance(alias, str) or len(alias) > 64 or not SSH_ALIAS.fullmatch(alias):
        raise ValueError('Invalid API credit host')
    config = json.loads(read_regular(CONFIG / 'hosts.json', CONFIG_MAX_BYTES))
    if not isinstance(config, dict) or not isinstance(config.get('hosts'), list):
        raise ValueError('Invalid hosts configuration')
    matches = [host for host in config['hosts'] if isinstance(host, dict) and host.get('ssh') == alias]
    if len(matches) != 1:
        raise ValueError('Expected one configured API credit host')
    host = matches[0]
    validate_host(host, set())
    if host.get('os') == 'windows' or (host.get('pending') and alias not in
            valid_activations(read_state('activated-hosts.json'), [host])):
        raise ValueError('API credit host is not active')
    return host


def ssh_argv(host):
    argv = ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'ClearAllForwardings=yes',
            '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'PermitLocalCommand=no',
            '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'RemoteCommand=none']
    if 'port' in host:
        argv.extend(('-p', str(int(host['port']))))
    if 'user' in host:
        argv.extend(('-l', host['user']))
    if 'identity' in host:
        argv.extend(('-i', host['identity'], '-o', 'IdentitiesOnly=yes'))
    return argv + ['--', host['ssh'], 'python3', '-I', '-']


def remote_reader():
    # Send the fixed reader on stdin. The remote command has no interpolated arguments.
    source = '''from contextlib import ExitStack
import datetime, hashlib, ipaddress, json, os, re, socket, stat
from pathlib import Path
'''
    for key in ('CACHE_NAME', 'MAX_BYTES', 'POOLS', 'STATES', 'DATE', 'ISO_TIME'):
        source += f'{key} = {globals()[key]!r}\n'
    source += '\n'.join(inspect.getsource(fn) for fn in
                        (read_regular, read_local_cache, parse_time, project, cache_snapshot, remote_source))
    source += '\nprint(json.dumps(cache_snapshot(remote_source())))\n'
    return source.encode('utf-8')


def read_remote_cache(host):
    with os.fdopen(os.memfd_create('mainframe-api-credits', os.MFD_CLOEXEC), 'w+b') as source:
        source.write(remote_reader())
        source.seek(0)
        proc = subprocess.Popen(ssh_argv(host), stdin=source, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, start_new_session=True)
    deadline = time.monotonic() + SSH_TIMEOUT
    output = bytearray()
    complete = False
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ)
            while len(output) <= MAX_BYTES:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise ValueError('API credit source timed out')
                chunk = os.read(proc.stdout.fileno(), MAX_BYTES + 1 - len(output))
                if not chunk:
                    break
                output.extend(chunk)
            else:
                raise ValueError('API credit response exceeds size limit')
        while (remaining := deadline - time.monotonic()) > 0:
            # Keep the group ID reserved until cleanup, even if the SSH leader exited.
            exit_info = os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            if exit_info is not None:
                if exit_info.si_code == os.CLD_EXITED and exit_info.si_status == 0:
                    proc.wait()
                    complete = True
                    return output
                break
            time.sleep(min(0.01, remaining))
    finally:
        proc.stdout.close()
        if not complete:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=0.1)
            except subprocess.TimeoutExpired:
                pass
    raise ValueError('API credit source unavailable')


def snapshot():
    try:
        host = configured_host()
        if host is None:
            return cache_snapshot('local')
        result = json.loads(read_remote_cache(host).decode('utf-8'))
        source = result.get('source') if isinstance(result, dict) else None
        if not isinstance(source, str) or not re.fullmatch(r'ssh:[0-9a-f]{64}', source):
            raise ValueError('Invalid API credit source')
        status = result.get('status')
        if status == 'ok':
            rows = project(result.get('api_credits'), datetime.datetime.now(datetime.timezone.utc))
            return {'source': source, 'status': status, 'api_credits': rows}
        if status in ('missing', 'unavailable') and 'api_credits' not in result:
            return {'source': source, 'status': status}
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        pass
    return {'source': 'invalid', 'status': 'unavailable'}


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda sig, _frame: sys.exit(128 + sig))
    print(json.dumps(snapshot()))
