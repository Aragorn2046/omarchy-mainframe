#!/usr/bin/env python3
"""Offscreen storage view smoke test, using a fixture cache."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

root = Path(__file__).resolve().parents[2]
tmp = os.environ.get('TMPDIR') or str(root)
with tempfile.TemporaryDirectory(prefix='.r', dir=root) as runtime, tempfile.TemporaryDirectory(prefix='storage-smoke-', dir=tmp) as temp:
    base = Path(temp)
    for name in ('config/mainframe', 'cache/mainframe', 'home'):
        (base / name).mkdir(parents=True)
    Path(runtime).chmod(0o700)
    fixture = {'timestamp': time.time(), 'total': 1000000000, 'used': 700000000, 'free': 300000000,
               'categories': {'Apps': 100000000, 'Games': 50000000, 'Documents': 25000000,
                              'Images': 35000000, 'Videos': 45000000, 'Music': 15000000,
                              'Downloads & archives': 55000000, 'Caches & trash': 25000000, 'Other': 15000000}}
    (base / 'cache/mainframe/storage.json').write_text(json.dumps(fixture))
    (base / 'config/mainframe/hosts.json').write_text(json.dumps({'hosts': [{'name': 'Remote fixture', 'ssh': 'fixture-remote'}]}))
    (base / 'config/mainframe/settings.json').write_text(json.dumps({'overviewView': 'systems'}))
    for width in (1800, 900):
        for scenario in ('local', 'remote', 'machine'):
            from_remote = scenario == 'remote'
            from_machine = scenario == 'machine'
            env = dict(os.environ, HOME=str(base / 'home'), QT_QPA_PLATFORM='offscreen', QSG_RENDER_LOOP='basic',
                       XDG_CONFIG_HOME=str(base / 'config'), XDG_CACHE_HOME=str(base / 'cache'), XDG_RUNTIME_DIR=runtime,
                       MAINFRAME_SMOKE='1', MAINFRAME_SMOKE_STORAGE='1', MAINFRAME_SMOKE_STORAGE_CLOSE='1',
                       MAINFRAME_SMOKE_STORAGE_MONO='1', MAINFRAME_SMOKE_FIXTURE_LOCAL='1', MAINFRAME_SMOKE_FAKE_REMOTE='1',
                       MAINFRAME_SMOKE_W=str(width), MAINFRAME_SMOKE_H='1125', MAINFRAME_SMOKE_MS='1500')
            for name in ('DISPLAY', 'WAYLAND_DISPLAY', 'MAINFRAME_SMOKE_PAGE', 'MAINFRAME_SMOKE_TAB',
                         'MAINFRAME_SMOKE_TAB_NAME', 'MAINFRAME_SMOKE_STORAGE_FROM_REMOTE', 'MAINFRAME_SMOKE_STORAGE_CANCEL',
                         'MAINFRAME_SMOKE_STORAGE_QUIT', 'MAINFRAME_SMOKE_NO_REMOTE'):
                env.pop(name, None)
            if from_remote:
                env.update(MAINFRAME_SMOKE_TAB='2', MAINFRAME_SMOKE_STORAGE_FROM_REMOTE='1')
            if from_machine:
                env['MAINFRAME_SMOKE_TAB'] = '1'
                env.pop('MAINFRAME_SMOKE_STORAGE_CLOSE')
            proc = subprocess.run(['qs', '-p', str(root / 'mainframe')], env=env, capture_output=True, text=True, timeout=15)
            log = proc.stdout + proc.stderr
            line = next((line for line in log.splitlines() if 'STORAGE w=' in line), '')
            fields = dict(re.findall(r'(\w+)=(\S+)', line))
            layout = next((line for line in log.splitlines() if 'LAYOUT view=' in line), '')
            page = next((line for line in log.splitlines() if 'PAGE name=storage-detail' in line), '')
            layout_fields = dict(re.findall(r'(\w+)=(\S+)', layout))
            page_fields = dict(re.findall(r'(\w+)=(\S+)', page))
            closed = next((line for line in log.splitlines() if 'PAGE name=systems' in line and 'after_storage=1' in line), '')
            errors = [line for line in log.splitlines() if re.search(r'TypeError|ReferenceError|Binding loop|Cannot assign|Error:', line)]
            expected = {'page': 'machine' if from_machine else 'overview', 'local': '1', 'selected': '1' if from_remote else '0',
                        'visible': '1', 'data': '1', 'rows': '11', 'overflow': '0'}
            valid = all(fields.get(key) == value for key, value in expected.items())
            valid = valid and all(layout_fields.get(key) == value for key, value in
                                  {'view': 'storage-detail', 'rows': fields.get('rows'), 'overflow': '0'}.items())
            valid = valid and all(page_fields.get(key) == value for key, value in
                                  {'name': 'storage-detail', 'rows': fields.get('rows'), 'overflow': '0'}.items())
            valid = valid and int(fields.get('patterns', '0')) > 0
            valid = valid and int(fields.get('h', '0')) >= int(fields.get('content_h', '0')) - 2
            valid = valid and int(fields.get('h', '0')) >= 1125 * 0.75
            if not from_machine:
                valid = valid and 'overflow=0' in closed and 'visible=1' in closed
            if from_remote:
                valid = valid and 'STORAGE_REMOTE page=machine selected=1' in log
                valid = valid and 'STORAGE_OVERVIEW page=overview selected=1 local=1' in log
            if proc.returncode or not valid or errors:
                print('FAIL', width, scenario, line, layout, page, closed, '\n'.join(errors), log[-3000:])
                sys.exit(1)
            print('PASS', width, scenario, line.split('STORAGE ', 1)[1], flush=True)

    # A stale cache starts a real child scan; closing the view must stop its group.
    (base / 'cache/mainframe/storage.json').unlink()
    # Keep the scan fixture on the checkout's filesystem. TMPDIR may be a
    # different mount, which correctly makes the real scanner reject it.
    home = Path(runtime) / 'home'
    home.mkdir()
    for i in range(1000):
        (home / ('item-%d.txt' % i)).write_text('fixture')
    env = dict(os.environ, QT_QPA_PLATFORM='offscreen', XDG_CONFIG_HOME=str(base / 'config'),
               XDG_CACHE_HOME=str(base / 'cache'), XDG_RUNTIME_DIR=runtime, HOME=str(home),
               MAINFRAME_SMOKE='1', MAINFRAME_SMOKE_STORAGE='1', MAINFRAME_SMOKE_STORAGE_CANCEL='1',
               MAINFRAME_SMOKE_FIXTURE_LOCAL='1', MAINFRAME_SMOKE_NO_REMOTE='1',
               MAINFRAME_SMOKE_W='900', MAINFRAME_SMOKE_H='1125', MAINFRAME_SMOKE_MS='2000')
    env.pop('WAYLAND_DISPLAY', None)
    for name in ('MAINFRAME_SMOKE_TAB', 'MAINFRAME_SMOKE_TAB_NAME', 'MAINFRAME_SMOKE_STORAGE_FROM_REMOTE',
                 'MAINFRAME_SMOKE_STORAGE_CLOSE', 'MAINFRAME_SMOKE_STORAGE_QUIT'):
        env.pop(name, None)
    proc = subprocess.run(['qs', '-p', str(root / 'mainframe')], env=env, capture_output=True, text=True, timeout=15)
    log = proc.stdout + proc.stderr
    match = re.search(r'STORAGE_SCAN pid=(\d+)', log)
    if proc.returncode or not match or 'STORAGE_CANCEL closed=1' not in log:
        print('FAIL cancellation', log[-3000:])
        sys.exit(1)
    try:
        os.killpg(int(match.group(1)), 0)
    except ProcessLookupError:
        print('PASS closing Storage stops scanner process group')
    else:
        print('FAIL scanner process group survived closing Storage')
        sys.exit(1)
