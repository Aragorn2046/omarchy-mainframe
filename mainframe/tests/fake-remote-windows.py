#!/usr/bin/env python3
"""Native Windows sample fixture. It reads no collector source from stdin."""
import json
import os
from pathlib import Path
import sys
import time

os.setpgid(0, 0)
if sys.stdin.buffer.read():
    raise SystemExit('Windows fixture received unexpected collector input')
if '--replay' in sys.argv or os.environ.get('MAINFRAME_SMOKE_WINDOWS_REAL') == '1':
    index = sys.argv.index('--replay') if '--replay' in sys.argv else -1
    path = Path(sys.argv[index + 1]) if index >= 0 and index + 1 < len(sys.argv) else Path(__file__).parent / 'fixtures' / 'windows-real-2samples.jsonl'
    lines = path.read_text(encoding='utf-8').splitlines()
    for index, line in enumerate(lines):
        if index:
            delay = (json.loads(line)['mono_ms'] - json.loads(lines[index - 1])['mono_ms']) / 1000
            time.sleep(max(0, delay))
        print(line, flush=True)
    while True:
        time.sleep(1)
counter = 0
while True:
    counter += 1
    ticks = {'user': counter * 2, 'nice': 0, 'system': counter, 'idle': counter * 97,
             'iowait': 0, 'irq': 0, 'softirq': 0, 'steal': 0, 'guest': 0, 'guestNice': 0}
    total = 128 * 1024 ** 3
    sample = {
        't_ms': int(time.time() * 1000), 'mono_ms': int(time.monotonic() * 1000),
        'host': 'WINDOWS-FIXTURE', 'os': 'windows', 'kernel': '10.0.26100',
        'os_name': 'Microsoft Windows 11 Pro', 'collector': 'win-1', 'uptime_s': 273600,
        'battery': None, 'cpu': {'total': ticks, 'cores': [ticks] * 16, 'mhz': 4700,
                                'core_mhz': [4700] * 16, 'busy_pct': 3},
        'mem': {'total': total, 'free': total // 2, 'available': total // 2,
                'cached': 0, 'buffers': 0, 'used': total // 2,
                'swapTotal': 0, 'swapFree': 0, 'swapUsed': 0},
        'disk': {'device': '_Total', 'sectors_read': counter * 10,
                 'sectors_written': counter * 5, 'root_used': 500, 'root_total': 1000},
        'filesystems': [{'device': 'C:', 'mount': 'C:\\', 'total': 1000, 'used': 500, 'label': 'System'}],
        'net': {'ifaces': [{'name': 'Ethernet', 'rx': counter * 100, 'tx': counter * 50}],
                'virtual': ['Tailscale'], 'default_iface': 'Ethernet'},
        'gpu': {'present': True, 'name': 'Fixture GPU', 'driver': '591.44', 'busy_pct': 3,
                'mhz': 210, 'vram_used': 6 * 1024 ** 3, 'vram_total': 32 * 1024 ** 3,
                'temp_c': 40, 'power_w': 70.5, 'runtime_status': 'active'},
        'temps': {'package_c': None, 'disk_c': None},
        'procs': {'presented': {'byCpu': [], 'byMem': []}, 'sweep_ms': 30, 'count': 250},
        'agents_live': {'at': int(time.time() * 1000), 'sessions': [], 'truncated': False, 'supported': False},
    }
    print(json.dumps(sample), flush=True)
    time.sleep(0.5)
