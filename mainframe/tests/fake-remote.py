#!/usr/bin/env python3
"""Local process fixture for collector session tests; never invokes SSH."""
import json
import os
import sys
import time
import datetime
os.setpgid(0, 0)
sys.stdin.read()
usage = None
if os.environ.get('MAINFRAME_SMOKE_FAKE_USAGE') == '1':
    now = datetime.datetime.now(datetime.timezone.utc)
    usage = {'scanned_at': now.isoformat(), 'days': {datetime.date.today().isoformat(): {'codex/gpt-5.5': {'input': 1000000}}},
             'accounts': {now.strftime('%Y-%m-%dT%H'): {'codex:id:aaaaaaaaaaaaaaaa': {'input': 25}}}}
while True:
    sample = {'host': 'fixture', 'os': 'linux', 'wsl': True, 'filesystems': [{'device':'/dev/a','mount':'/','total':1000,'used':850}, {'device':'C:','mount':'C:','total':2000,'used':1900}, {'device':'/dev/b','mount':'/media/data','total':3000,'used':900}]}
    if usage is not None: sample['usage'] = usage
    print(json.dumps(sample), flush=True)
    time.sleep(0.5)
