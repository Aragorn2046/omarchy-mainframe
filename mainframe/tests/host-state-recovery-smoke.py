#!/usr/bin/env python3
"""Exercise state recovery and real Windows sample replay in the shell."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]


def environment(root, **extra):
    env = dict(os.environ, HOME=str(root), XDG_CONFIG_HOME=str(root / 'config'),
               XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'),
               QT_QPA_PLATFORM='offscreen', MAINFRAME_SMOKE='1', MAINFRAME_SMOKE_PAGE='systems',
               MAINFRAME_SMOKE_FIXTURE_LOCAL='1', **extra)
    for key in ('MAINFRAME_SMOKE_LIVE', 'MAINFRAME_SMOKE_TAB', 'MAINFRAME_SMOKE_TAB_NAME'):
        env.pop(key, None)
    return env


def recovery(mode):
    with tempfile.TemporaryDirectory(prefix='mainframe-recover-') as tmp:
        root = Path(tmp)
        config, state = root / 'config' / 'mainframe', root / 'state' / 'mainframe'
        config.mkdir(parents=True); state.mkdir(parents=True, mode=0o700)
        host = {'name': 'Recovered', 'ssh': 'recovered', 'os': 'windows', 'pending': True}
        path = config / 'hosts.json'
        if mode == 'malformed':
            path.write_text(json.dumps({'hosts': [host]})[:-1])
        elif mode == 'entry':
            path.write_text(json.dumps({'hosts': [{**host, 'port': 0}]}))
        elif mode == 'os':
            path.write_text(json.dumps({'hosts': [{**host, 'os': 'window'}]}))
        (state / 'activated-hosts.json').write_text(json.dumps({'v': 1, 'hosts': {
            'recovered': {'os': 'windows', 'at': int(time.time() * 1000)}}}))
        if mode == 'os':
            (state / 'usage-cache.json').write_text(json.dumps({'v': 2, 'hosts': {
                'recovered': {'at': int(time.time() * 1000) - 9 * 86400000,
                              'usage': {'days': {'2026-12-01': {}}}}}}))
        env = environment(root, MAINFRAME_SMOKE_NO_REMOTE='1', MAINFRAME_SMOKE_MS='6000')
        env.pop('MAINFRAME_SMOKE_FAKE_REMOTE', None)
        proc = subprocess.Popen(['qs', '-p', str(ROOT / 'mainframe')], env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            time.sleep(2)
            if proc.poll() is not None: raise AssertionError('shell exited before config repair')
            if mode == 'os':
                if not (state / '.host-state.lock').exists(): raise AssertionError('host state was not checked')
                for filename in ('activated-hosts.json', 'usage-cache.json'):
                    if 'recovered' not in json.loads((state / filename).read_text())['hosts']:
                        raise AssertionError('invalid OS pruned ' + filename)
            path.write_text(json.dumps({'hosts': [host]}))
            out, err = proc.communicate(timeout=15)
        finally:
            if proc.poll() is None:
                proc.kill(); proc.communicate(timeout=5)
        log = out + err
        if proc.returncode or not re.search(r'TAB index=2 status=unreachable .*name="Recovered"', log):
            raise AssertionError('activation was not restored after config repair\n' + log[-5000:])
        if mode == 'os' and 'recovered' not in json.loads((state / 'usage-cache.json').read_text())['hosts']:
            raise AssertionError('usage history was not retained after config repair')


def real_windows():
    with tempfile.TemporaryDirectory(prefix='mainframe-real-windows-') as tmp:
        root = Path(tmp); config = root / 'config' / 'mainframe'; config.mkdir(parents=True)
        (config / 'hosts.json').write_text(json.dumps({'hosts': [
            {'name': 'Real sample', 'ssh': 'real-sample', 'os': 'windows', 'pending': True}]}))
        env = environment(root, MAINFRAME_SMOKE_FAKE_REMOTE='windows', MAINFRAME_SMOKE_WINDOWS_REAL='1', MAINFRAME_SMOKE_MS='4000')
        env.pop('MAINFRAME_SMOKE_NO_REMOTE', None)
        result = subprocess.run(['qs', '-p', str(ROOT / 'mainframe')], env=env,
                                capture_output=True, text=True, timeout=20)
        log = result.stdout + result.stderr
        views = [json.loads(match) for match in re.findall(r'WINDOWS_REAL (\{[^\n]*\})', log)]
        if result.returncode or len(views) < 2: raise AssertionError('real sample replay failed\n' + log[-5000:])
        view = views[-1]
        if (not view['activated'] or view['cpu'] != '47%' or 'GB' not in view['mem'] or
                'VRAM' not in view['gpu'] or view['drives'] != 3 or view['net'] != 'Ethernet' or
                not view['procs'] or not view['uptime'].startswith('up ')):
            raise AssertionError('real sample view incomplete: ' + json.dumps(view))


recovery('entry')
recovery('os')
recovery('malformed')
recovery('missing')
real_windows()
print('host state recovery: invalid OS, malformed and missing files repaired; real Windows samples rendered')
