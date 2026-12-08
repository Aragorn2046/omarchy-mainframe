#!/usr/bin/env python3
"""Exercise the merged overview offline with isolated settings and fixture hosts."""
import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SIZES = [(1548, 976), (1748, 1101), (900, 600), (1800, 1125)]
SYSTEM_CASES = ('unreachable', 'legacy', 'twelve', 'single', 'migration')
ERRORS = re.compile(r'TypeError|ReferenceError|Binding loop|Cannot assign|Unable to assign|Failed to load configuration|Error: file:')


def run_case(base, width, height, style, case, default_hud=False):
    label = f'{style}-default-hud' if default_hud else style
    case_dir = base / f'{width}x{height}-{label}-{case}'
    for name in ('runtime', 'home', 'config/mainframe', 'state/omarchy/agents/usage', 'cache'):
        (case_dir / name).mkdir(parents=True)
    (case_dir / 'runtime').chmod(0o700)
    # Avoid installed Omarchy collectors changing the isolated fixtures.
    (case_dir / 'omarchy/bin').mkdir(parents=True)
    updater = case_dir / 'omarchy/bin/omarchy-agent-usage-update'
    updater.write_text('#!/bin/sh\nexit 0\n')
    updater.chmod(0o755)
    config = case_dir / 'config/mainframe'
    host_count = 5 if case == 'legacy' else 0 if case in ('twelve', 'single', 'migration') else 3
    hosts = [{'name': f'Host {i}', 'ssh': f'fixture-{i}'} for i in range(host_count)]
    (config / 'hosts.json').write_text(json.dumps({'hosts': hosts}))
    saved = {'overviewView': 'storage' if case == 'migration' else 'systems', 'showUnavailable': False,
             'theme': 'follow-omarchy', 'style': style,
             'cyber': {} if default_hud else {'hudFrames': False}, 'futureSetting': 42}
    settings_file = config / 'settings.json'
    settings_file.write_text(json.dumps(saved, indent=2) + '\n')
    before = settings_file.read_bytes()
    record = {'name': 'Fixture', 'updatedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
              'limits': [{'label': 'Weekly', 'percent': 0.3}]}
    (case_dir / 'state/omarchy/agents/usage/a.json').write_text(json.dumps(record))
    env = dict(os.environ, HOME=str(case_dir / 'home'), OMARCHY_PATH=str(case_dir / 'omarchy'), XDG_CONFIG_HOME=str(case_dir / 'config'),
               XDG_STATE_HOME=str(case_dir / 'state'), XDG_CACHE_HOME=str(case_dir / 'cache'),
               XDG_RUNTIME_DIR=str(case_dir / 'runtime'), DBUS_SESSION_BUS_ADDRESS='unix:path=' + str(case_dir / 'missing'),
               QT_QPA_PLATFORM='offscreen', QT_QPA_PLATFORMTHEME='', QSG_RENDER_LOOP='basic',
               MAINFRAME_SMOKE='1', MAINFRAME_SMOKE_FIXTURE_LOCAL='1', MAINFRAME_SMOKE_NO_REMOTE='1',
               MAINFRAME_SMOKE_W=str(width), MAINFRAME_SMOKE_H=str(height), MAINFRAME_SMOKE_MS='1800')
    for name in ('DISPLAY', 'WAYLAND_DISPLAY', 'MAINFRAME_SMOKE_PAGE', 'MAINFRAME_SMOKE_FAKE_REMOTE',
                 'MAINFRAME_SMOKE_FAKE_DRIVES', 'MAINFRAME_SMOKE_CONFIG_WRITE'):
        env.pop(name, None)
    if case in ('agents', 'settings'):
        env['MAINFRAME_SMOKE_PAGE'] = case
    elif case == 'legacy':
        env.update(MAINFRAME_SMOKE_PAGE='storage', MAINFRAME_SMOKE_FAKE_REMOTE='1')
        env.pop('MAINFRAME_SMOKE_NO_REMOTE')
    elif case == 'twelve':
        env['MAINFRAME_SMOKE_FAKE_DRIVES'] = '12'
    elif case == 'unreachable':
        env['MAINFRAME_SMOKE_PAGE'] = 'systems'
    if case == 'settings':
        env['MAINFRAME_SMOKE_CONFIG_WRITE'] = '1'
    proc = subprocess.run(['qs', '-p', str(ROOT / 'mainframe')], env=env, capture_output=True, text=True, timeout=15)
    log = proc.stdout + proc.stderr
    errors = [line for line in log.splitlines() if ERRORS.search(line)]
    line = next((line for line in log.splitlines() if 'PAGE name=' in line), '')
    fields = dict(re.findall(r'(name|rows|overflow|drives|unreachable|broken|connected)=(\S+)', line))
    expected_name = 'agents' if case == 'agents' else 'systems'
    expected_rows = 1 if case == 'agents' else host_count + 1
    problems = []
    if proc.returncode or errors:
        problems.append(f'exit={proc.returncode} errors={errors}')
    if fields.get('name') != expected_name or fields.get('rows') != str(expected_rows) or fields.get('overflow') != '0':
        problems.append(f'page={fields}')
    if case == 'unreachable' and fields.get('unreachable') != '3':
        problems.append('unreachable hosts')
    if case == 'legacy' and int(fields.get('drives', '0')) < 15:
        problems.append('remote drives')
    if case == 'twelve' and int(fields.get('drives', '0')) != 12:
        problems.append('local drives')
    if case == 'migration' and settings_file.read_bytes() != before:
        problems.append('legacy settings changed')
    if case == 'settings' and json.loads(settings_file.read_text()) != dict(saved, showUnavailable=True):
        problems.append('settings write lost keys')
    if problems:
        raise SystemExit(f'FAIL {width}x{height} {label} {case}: {", ".join(problems)}\n{line}\n{log[-4000:]}')
    print(f'PASS {width}x{height} {label} {case}: {line.split("PAGE ", 1)[1]}', flush=True)


with tempfile.TemporaryDirectory(prefix='mf16-') as tmp:
    base = Path(tmp)
    for width, height in SIZES:
        for style in ('classic', 'cyberpunk'):
            for case in SYSTEM_CASES:
                run_case(base, width, height, style, case)
        if (width, height) in ((1548, 976), (900, 600)):
            for case in ('unreachable', 'legacy', 'twelve'):
                run_case(base, width, height, 'cyberpunk', case, default_hud=True)
        for case in ('agents', 'settings'):
            run_case(base, width, height, 'classic', case)
