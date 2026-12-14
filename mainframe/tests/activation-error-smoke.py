#!/usr/bin/env python3
"""Exercise the settings notice when saving a real activation fails."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]

with tempfile.TemporaryDirectory(prefix='mainframe-activation-error-') as tmp:
    root = Path(tmp)
    config = root / 'config' / 'mainframe'
    state = root / 'state' / 'mainframe'
    config.mkdir(parents=True)
    state.mkdir(parents=True, mode=0o700)
    (config / 'hosts.json').write_text(json.dumps({'hosts': [
        {'name': 'Future', 'ssh': 'future', 'os': 'windows', 'pending': True}]}))
    target = state / 'activated-hosts.json'
    target.symlink_to(root / 'unwritable-activation')
    env = dict(os.environ, HOME=tmp, XDG_CONFIG_HOME=str(root / 'config'),
               XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'),
               QT_QPA_PLATFORM='offscreen', MAINFRAME_SMOKE='1', MAINFRAME_SMOKE_PAGE='settings',
               MAINFRAME_SMOKE_FIXTURE_LOCAL='1', MAINFRAME_SMOKE_FAKE_REMOTE='windows',
               MAINFRAME_SMOKE_HOST_STATE_CHECK='1', MAINFRAME_SMOKE_MS='3500')
    for key in ('MAINFRAME_SMOKE_NO_REMOTE', 'MAINFRAME_SMOKE_LIVE', 'MAINFRAME_SMOKE_TAB', 'MAINFRAME_SMOKE_TAB_NAME'):
        env.pop(key, None)
    result = subprocess.run(['qs', '-p', str(ROOT / 'mainframe')], env=env,
                            capture_output=True, text=True, timeout=20)
    log = result.stdout + result.stderr
    if result.returncode or 'HOST_STATE_UI rows=["Future"] status=["","could not save activation"]' not in log:
        raise SystemExit('activation notice missing\n' + log[-4000:])
    if not target.is_symlink(): raise SystemExit('activation symlink was replaced')
print('activation failure: notice shown in the host row')
