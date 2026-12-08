#!/usr/bin/env python3
"""Offline local sample for offscreen view tests."""
import json
import os
import time
count = max(0, min(30, int(os.environ.get('MAINFRAME_SMOKE_FAKE_DRIVES', '1'))))
drives = [{'device':f'/dev/fixture{i}', 'mount':'/' if i == 0 else f'/mnt/disk{i}',
           'label':f'Disk{i}', 'bus':'USB' if i else 'Internal', 'total':1000, 'used':500 + i % 5 * 100}
          for i in range(count)]
counter = 0
while True:
    counter += 1
    print(json.dumps({'host':'fixture-local', 'os':'linux', 't_ms':int(time.time()*1000), 'mono_ms':int(time.monotonic()*1000), 'cpu':{'total':{'user':counter*10,'system':counter*5,'idle':counter*85},'cores':[]}, 'mem':{'total':8000000000,'used':3000000000,'available':5000000000,'cached':1000000000,'swapUsed':0,'swapTotal':0}, 'filesystems':drives}), flush=True)
    time.sleep(1)
