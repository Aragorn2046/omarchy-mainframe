#!/usr/bin/env python3
"""Stop a real state writer and verify the shell kills it during shutdown."""
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]


def descendants(pid):
    pending, found = [pid], set()
    while pending:
        parent = pending.pop()
        for path in Path('/proc', str(parent), 'task').glob('*/children'):
            try: children = [int(value) for value in path.read_text().split()]
            except (OSError, ValueError): continue
            for child in children:
                if child not in found:
                    found.add(child)
                    pending.append(child)
    return found


def is_state_writer(pid):
    try: args = Path('/proc', str(pid), 'cmdline').read_bytes().split(b'\0')
    except OSError: return False
    return any(arg.endswith(b'/config_manager.py') for arg in args) and b'prune-usage' in args


with tempfile.TemporaryDirectory(prefix='mainframe-state-shutdown-') as tmp:
    root = Path(tmp)
    config = root / 'config' / 'mainframe'
    state = root / 'state' / 'mainframe'
    config.mkdir(parents=True)
    state.mkdir(parents=True, mode=0o700)
    (config / 'hosts.json').write_text(json.dumps({'hosts': [
        {'name': 'Future', 'ssh': 'future', 'os': 'windows', 'pending': True}]}))
    env = dict(os.environ, HOME=tmp, XDG_CONFIG_HOME=str(root / 'config'),
               XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'),
               QT_QPA_PLATFORM='offscreen', MAINFRAME_SMOKE='1', MAINFRAME_SMOKE_PAGE='systems',
               MAINFRAME_SMOKE_FIXTURE_LOCAL='1', MAINFRAME_SMOKE_FAKE_REMOTE='windows',
               MAINFRAME_SMOKE_MS='4000')
    for key in ('MAINFRAME_SMOKE_NO_REMOTE', 'MAINFRAME_SMOKE_LIVE', 'MAINFRAME_SMOKE_TAB', 'MAINFRAME_SMOKE_TAB_NAME'):
        env.pop(key, None)
    stopped = None
    with (state / '.host-state.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        proc = subprocess.Popen(['qs', '-p', str(ROOT / 'mainframe')], env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            deadline = time.monotonic() + 6
            while proc.poll() is None and time.monotonic() < deadline and stopped is None:
                for pid in descendants(proc.pid):
                    if is_state_writer(pid):
                        try: os.kill(pid, signal.SIGSTOP)
                        except ProcessLookupError: continue
                        stopped = pid
                        break
                if stopped is None: time.sleep(0.02)
            if stopped is None: raise AssertionError('state writer did not start')
            out, err = proc.communicate(timeout=10)
            if proc.returncode or 'STATE_WRITER_KILL' not in out + err:
                raise AssertionError('shutdown did not kill the stopped writer\n' + (out + err)[-4000:])
            if Path('/proc', str(stopped)).exists():
                raise AssertionError('state writer survived shutdown')
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate(timeout=5)
            if stopped is not None and is_state_writer(stopped):
                try: os.kill(stopped, signal.SIGKILL)
                except ProcessLookupError: pass
print('state writer shutdown: stopped writer killed after quit')
