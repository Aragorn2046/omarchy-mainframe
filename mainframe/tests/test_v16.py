import importlib.util
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('collector', ROOT / 'collect.py')
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
spec = importlib.util.spec_from_file_location('config_manager', ROOT / 'config_manager.py')
config_manager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(config_manager)


def wait_for_file(path, timeout=3):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists() and path.read_text(): return int(path.read_text())
        time.sleep(.01)
    raise AssertionError(f'PID file not written: {path}')


def process_running(pid):
    try:
        return Path(f'/proc/{pid}/stat').read_text().split(') ', 1)[1][0] != 'Z'
    except FileNotFoundError:
        return False


def wait_for_exit(pid, timeout=3):
    deadline = time.monotonic() + timeout
    while process_running(pid) and time.monotonic() < deadline:
        time.sleep(.01)
    return not process_running(pid)

class V16Tests(unittest.TestCase):
    def test_collector_bounds_endless_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            pidfile = Path(tmp) / 'pid'
            script = 'import os,sys; open(sys.argv[1],"w").write(str(os.getpid())); chunk=b"x"*65536\nwhile True: os.write(1,chunk)'
            account = {'id':'endless', 'name':'Endless', 'provider':'command', 'command':[sys.executable, '-c', script, str(pidfile)]}
            count = 0
            max_chunk = 0
            buffers = []
            real_read = os.read
            def measured_read(fd, size):
                nonlocal count, max_chunk
                chunk = real_read(fd, size)
                count += len(chunk)
                max_chunk = max(max_chunk, len(chunk))
                return chunk
            def buffer(size):
                result = bytearray(size)
                buffers.append(result)
                return result
            with patch.object(config_manager, 'CACHE', Path(tmp) / 'cache'), patch.object(config_manager.os, 'read', side_effect=measured_read), patch.object(config_manager, 'bytearray', side_effect=buffer, create=True):
                started = time.monotonic()
                self.assertIs(config_manager.collect(account), False)
                self.assertLess(time.monotonic() - started, 3)
            self.assertEqual(count, 2_000_001)
            self.assertLessEqual(sys.getsizeof(buffers[0]) + max_chunk, 2_100_000)
            self.assertTrue(wait_for_exit(wait_for_file(pidfile)))

    def test_collector_kills_group_after_leader_exits(self):
        with tempfile.TemporaryDirectory() as tmp:
            pidfile = Path(tmp) / 'pid'
            child = 'import os,sys,time; open(sys.argv[1],"w").write(str(os.getpid())); time.sleep(30)'
            script = 'import subprocess,sys; subprocess.Popen([sys.executable,"-c",sys.argv[1],sys.argv[2]])'
            account = {'id':'child', 'name':'Child', 'provider':'command', 'command':[sys.executable, '-c', script, child, str(pidfile)]}
            with patch.object(config_manager, 'CACHE', Path(tmp) / 'cache'), patch.object(config_manager, 'COLLECT_TIMEOUT', .5):
                started = time.monotonic()
                self.assertIs(config_manager.collect(account), False)
                self.assertLess(time.monotonic() - started, 3)
            self.assertTrue(wait_for_exit(wait_for_file(pidfile)))

    def test_terminate_test_account_kills_provider(self):
        with tempfile.TemporaryDirectory() as tmp:
            pidfile = Path(tmp) / 'pid'
            script = 'import os,sys,time; open(sys.argv[1],"w").write(str(os.getpid())); time.sleep(30)'
            account = {'id':'sleep', 'name':'Sleep', 'provider':'command', 'command':[sys.executable, '-c', script, str(pidfile)]}
            env = dict(os.environ, XDG_CACHE_HOME=tmp)
            proc = subprocess.Popen([sys.executable, str(ROOT / 'config_manager.py'), 'test-account'], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                proc.stdin.write(json.dumps(account)); proc.stdin.close()
                pid = wait_for_file(pidfile)
                proc.send_signal(signal.SIGTERM)
                self.assertEqual(proc.wait(timeout=3), 143)
                self.assertTrue(wait_for_exit(pid))
            finally:
                if proc.poll() is None: proc.kill(); proc.wait(timeout=3)
                proc.stdout.close(); proc.stderr.close()

    def test_invalid_config_read_refusal_and_explicit_replace(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / 'mainframe'; directory.mkdir()
            path = directory / 'hosts.json'; path.write_text('{"hosts":[{}]}')
            env = dict(os.environ, XDG_CONFIG_HOME=tmp)
            def run(action, payload=None):
                return subprocess.run([sys.executable, str(ROOT / 'config_manager.py'), action], env=env, input=json.dumps(payload) if payload is not None else None, capture_output=True, text=True)
            result = json.loads(run('read').stdout)
            self.assertEqual(result['hosts'], {'hosts': []})
            self.assertEqual(result['errors'], {})
            self.assertEqual(result['warnings'], {'hosts': 'Skipped 1 invalid host entry'})
            payload = {'kind':'hosts', 'data':{'hosts':[]}}
            refused = run('write', payload)
            self.assertEqual(refused.returncode, 1)
            self.assertEqual(json.loads(refused.stdout)['error'], 'Skipped 1 invalid host entry. Fix the file before saving, or explicitly replace it.')
            self.assertEqual(path.read_text(), '{"hosts":[{}]}')
            payload['replaceInvalid'] = True
            self.assertEqual(run('write', payload).returncode, 0)
            self.assertEqual(json.loads(path.read_text()), {'hosts':[]})

    def test_write_refuses_config_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp); directory = base / 'mainframe'; directory.mkdir()
            target = base / 'target.json'; target.write_bytes(b'{"overviewView":"systems"}\n')
            original = target.read_bytes()
            link = directory / 'settings.json'; link.symlink_to(target)
            payload = {'kind':'settings', 'data':{'overviewView':'agents', 'showUnavailable':True}}
            result = subprocess.run([sys.executable, str(ROOT / 'config_manager.py'), 'write'], env=dict(os.environ, XDG_CONFIG_HOME=tmp), input=json.dumps(payload), capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(json.loads(result.stdout)['error'], 'settings.json is a symbolic link; not overwriting it')
            self.assertTrue(link.is_symlink())
            self.assertEqual(target.read_bytes(), original)
            payload['replaceInvalid'] = True
            target.unlink()
            result = subprocess.run([sys.executable, str(ROOT / 'config_manager.py'), 'write'], env=dict(os.environ, XDG_CONFIG_HOME=tmp), input=json.dumps(payload), capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(json.loads(result.stdout)['error'], 'settings.json is a symbolic link; not overwriting it')
            self.assertTrue(link.is_symlink())
            self.assertFalse(target.exists())

    def test_refresh_keeps_fresh_cache_without_config_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); config = root / 'config'; cache = root / 'cache'; config.mkdir(); cache.mkdir()
            account = {'id':'user', 'name':'User', 'provider':'command', 'command':['/bin/true']}
            (config / 'accounts.json').write_text(json.dumps({'accounts':[account]}))
            path = cache / 'user.json'; path.write_text('{}')
            os.utime(path, (time.time() - 30, time.time() - 30))
            with patch.object(config_manager, 'CONFIG', config), patch.object(config_manager, 'CACHE', cache), patch.object(config_manager.os, 'nice'), patch.object(config_manager, 'refresh_omarchy', return_value=True), patch.object(config_manager, 'resolve_omarchy_executable', return_value=None), patch.object(config_manager, 'collect') as collect:
                self.assertIs(config_manager.refresh(), True)
                collect.assert_not_called()

    def test_refresh_invalidates_cache_when_directory_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); config = root / 'config'; cache = root / 'cache'; config.mkdir(); cache.mkdir()
            account = {'id':'user', 'name':'User', 'provider':'command', 'dir':'new', 'command':['/bin/sh', '-c', 'printf "{}"']}
            old = dict(account, dir='old')
            (config / 'accounts.json').write_text(json.dumps({'accounts':[account]}))
            path = cache / 'user.json'; path.write_text(json.dumps({'configHash':config_manager.config_hash(old)}))
            os.utime(path, (time.time() - 60, time.time() - 60))
            with patch.object(config_manager, 'CONFIG', config), patch.object(config_manager, 'CACHE', cache), patch.object(config_manager.os, 'nice'), patch.object(config_manager, 'refresh_omarchy', return_value=True), patch.object(config_manager, 'resolve_omarchy_executable', return_value=None):
                self.assertIs(config_manager.refresh(), True)
                self.assertEqual(json.loads(path.read_text())['configHash'], 'b1d5917ae869b1415b7a79cedb5f2fad6ef84080bffcd8ac0103d2e6a5e88e24')
                with patch.object(config_manager, 'collect') as collect:
                    self.assertIs(config_manager.refresh(), True)
                    collect.assert_not_called()

    def test_deep_collector_json_returns_false(self):
        with tempfile.TemporaryDirectory() as tmp:
            account = {'id':'deep', 'name':'Deep', 'provider':'command', 'command':[sys.executable, '-c', 'print("["*2000+"0"+"]"*2000)']}
            with patch.object(config_manager, 'CACHE', Path(tmp)):
                self.assertIs(config_manager.collect(account), False)

    def test_non_object_write_payload_exits_two(self):
        result = subprocess.run([sys.executable, str(ROOT / 'config_manager.py'), 'write'], input='[]', capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(json.loads(result.stdout), {'ok':False, 'error':'Expected an object with kind and data'})

    def test_network_mount_timeout_and_cooldown(self):
        class Stat: f_blocks=100; f_frsize=1024; f_bfree=20
        calls, release, finished = [], threading.Event(), threading.Event()
        def stat(mount):
            calls.append(mount)
            if mount == '/network-timeout-test':
                release.wait(5)
                finished.set()
            return Stat()
        mounts = 'server:/data /network-timeout-test nfs rw 0 0\n/dev/sda1 / ext4 rw 0 0\n'
        try:
            started = time.monotonic()
            rows = collector.parse_mounts(mounts, stat)
            self.assertLess(time.monotonic() - started, 2.5)
            self.assertEqual(rows, [{'device':'/dev/sda1', 'mount':'/', 'total':102400, 'used':81920}])
            self.assertEqual(collector.parse_mounts(mounts, stat), rows)
            release.set()
            self.assertTrue(finished.wait(1))
            self.assertEqual(collector.parse_mounts(mounts, stat), rows)
            self.assertEqual(calls, ['/network-timeout-test', '/', '/', '/'])
        finally:
            release.set()

    def test_mounts_filter_dedupe_and_escaped_names(self):
        class Stat: f_blocks=100; f_frsize=1024; f_bfree=20
        mounts = '/dev/sda1 / ext4 rw 0 0\n/dev/sda1 /duplicate ext4 rw 0 0\ntmpfs /run tmpfs rw 0 0\n/dev/loop0 /snap/x squashfs ro 0 0\n/dev/sdb1 /media/my\\040disk ext4 rw 0 0\n'
        rows = collector.parse_mounts(mounts, lambda _: Stat())
        self.assertEqual([r['mount'] for r in rows], ['/', '/media/my disk'])
        self.assertEqual(rows[0]['used'], 81920)

    def test_df_apfs_container_dedupe(self):
        data = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1 1000 800 200 80% /\n/dev/disk3s5 1000 100 900 10% /System/Volumes/Data\n/dev/disk4s1 500 100 400 20% /Volumes/X\n'
        self.assertEqual(len(collector.parse_df(data)), 2)

    def test_windows_fixture_and_timeout(self):
        record = {'total':1000,'free':250,'cpu':[20,40], 'disks':[{'name':'C:','size':10000,'free':4000}]}
        parsed = collector.parse_windows(json.dumps(record))
        self.assertEqual((parsed['total'], parsed['used'], parsed['cpu']), (1024000, 768000, 30))
        self.assertEqual(parsed['disks'][0]['used'],6000)
        self.assertIsNone(collector.parse_windows('{'))
        with patch.object(collector.shutil, 'which', return_value='/fake/powershell.exe'), patch.object(collector, '_run_tracked', side_effect=subprocess.TimeoutExpired('ps',10)) as run:
            self.assertIsNone(collector.windows_probe()); self.assertEqual(run.call_args.kwargs['timeout'], 10)

    def test_powershell_discovery_without_path(self):
        suffix = 'Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
        d_drive = '/mnt/d/' + suffix
        with patch.object(collector.shutil, 'which', return_value=None), \
             patch.object(collector.glob, 'glob', return_value=[d_drive]), \
             patch.object(collector.os.path, 'isfile', side_effect=lambda path: path == d_drive), \
             patch.object(collector, '_run_tracked', side_effect=OSError) as run:
            self.assertIsNone(collector.windows_probe())
            self.assertEqual(run.call_args.args[0][0], d_drive)
            self.assertEqual(run.call_args.kwargs['timeout'], 10)
        c_drive = '/mnt/c/' + suffix
        with patch.object(collector.shutil, 'which', return_value=None), \
             patch.object(collector.glob, 'glob', return_value=[d_drive]), \
             patch.object(collector.os.path, 'isfile', return_value=True), \
             patch.object(collector, '_run_tracked', side_effect=OSError) as run:
            collector.windows_probe()
            self.assertEqual(run.call_args.args[0][0], c_drive)

    def test_wsl_mounts_and_fixed_drives(self):
        class Stat: f_blocks=100; f_frsize=1024; f_bfree=20
        mounts = ('/dev/sdb /usr/src/linux-headers-6.18.54.1-microsoft-standard-WSL2 ext4 ro 0 0\n'
                  'drivers /usr/lib/wsl/drivers 9p rw 0 0\n'
                  '/dev/sdc / ext4 rw 0 0\n'
                  '/dev/sdd /mnt/wsl/data ext4 rw 0 0\n'
                  '/dev/sde /init ext4 rw 0 0\n'
                  '/dev/sdf /snap/test ext4 rw 0 0\n'
                  '/dev/sdg /readonly ext4 ro 0 0\n'
                  'C: /mnt/c 9p rw 0 0\nD: /mnt/d drvfs rw 0 0\n'
                  'other /somewhere 9p rw 0 0\n')
        rows = collector.parse_mounts(mounts, lambda _: Stat(), wsl=True)
        self.assertEqual([r['mount'] for r in rows], ['/', '/mnt/c', '/mnt/d'])
        self.assertEqual([r['mount'] for r in collector.wsl_filesystems(rows, None)], ['WSL (/)', 'C:', 'D:'])
        windows = collector.parse_windows(json.dumps({'total':100, 'free':50, 'cpu':[],
                            'disks':[{'name':'E:', 'size':1000, 'free':400}]}))
        fixed = collector.wsl_filesystems(rows, windows)
        self.assertEqual([r['mount'] for r in fixed], ['WSL (/)', 'C:', 'D:', 'E:'])
        self.assertEqual(fixed[3], {'device':'E:', 'mount':'E:', 'total':1000, 'used':600})
        self.assertEqual([r['mount'] for r in collector.wsl_filesystems(rows, {'disks': []})], ['WSL (/)', 'C:', 'D:'])
        c_drive = {'device':'C:', 'mount':'C:', 'total':2000, 'used':1200}
        self.assertEqual(collector.wsl_filesystems(rows, {'disks':[c_drive]})[1], c_drive)
        self.assertEqual([r['mount'] for r in collector.parse_mounts(mounts, lambda _: Stat())], ['/'])

    def test_windows_probe_is_nonblocking_and_single_flight(self):
        entered, release, finished = threading.Event(), threading.Event(), threading.Event()
        calls = []
        def slow_windows():
            calls.append(1)
            entered.set()
            release.wait(2)
            finished.set()
            return None
        state = {'windows': None, 'storage': [], 'windows_at': 0.0, 'storage_at': 100.0,
                 'windows_busy': False, 'storage_busy': False}
        try:
            with patch.object(collector, '_probe', state), patch.object(collector, 'windows_probe', slow_windows), \
                 patch.object(collector.time, 'monotonic', return_value=100.0) as clock:
                start = time.perf_counter()
                collector.slow_probes({'wsl': True})
                self.assertLess(time.perf_counter() - start, .5)
                self.assertTrue(entered.wait(1))
                for _ in range(5):
                    collector.slow_probes({'wsl': True})
                self.assertEqual(len(calls), 1)
                release.set()
                self.assertTrue(finished.wait(1))
                deadline = time.perf_counter() + 1
                while state['windows_busy'] and time.perf_counter() < deadline:
                    time.sleep(.001)
                clock.return_value = 114.9
                collector.slow_probes({'wsl': True})
                self.assertEqual(len(calls), 1)
                clock.return_value = 115.0
                collector.slow_probes({'wsl': True})
                deadline = time.perf_counter() + 1
                while len(calls) < 2 and time.perf_counter() < deadline:
                    time.sleep(.001)
                self.assertEqual(len(calls), 2)
        finally:
            release.set()

    def test_dedupe_and_isolated_command(self):
        with tempfile.TemporaryDirectory() as d:
            base=Path(d); config=base/'config/mainframe'; config.mkdir(parents=True)
            usage=base/'state/omarchy/agents/usage'; usage.mkdir(parents=True)
            cache=base/'cache/mainframe/agents'; cache.mkdir(parents=True)
            (usage/'claude.json').write_text(json.dumps({'id':'claude','name':'Claude Code','updatedAt':'2026-01-01'}))
            (cache/'main.json').write_text(json.dumps({'id':'main','provider':'claude','dir':str(base/'home/.claude'),'name':'me','updatedAt':'2026-02-01'}))
            env=dict(os.environ, HOME=str(base/'home'), XDG_CONFIG_HOME=str(base/'config'), XDG_CACHE_HOME=str(base/'cache'), XDG_STATE_HOME=str(base/'state'))
            out=subprocess.check_output([sys.executable, str(ROOT/'agents_usage.py')],env=env,text=True)
            self.assertEqual(len(json.loads(out)), 1)
            cmd=[sys.executable, '-c', 'import json; print(json.dumps({"updatedAt":"2026-01-01", "limits":[]}))']
            account={'id':'fake','provider':'command','name':'Fake','command':cmd}
            result=subprocess.run([sys.executable,str(ROOT/'config_manager.py'),'test-account'],env=env,input=json.dumps(account),text=True,capture_output=True,check=True)
            self.assertTrue(json.loads(result.stdout)['ok'])
            self.assertEqual(json.loads((cache/'fake.json').read_text())['name'],'Fake')


class PriceConfigTests(unittest.TestCase):
    def test_missing_or_invalid_bundled_prices_keeps_config_available(self):
        import importlib.util
        from contextlib import redirect_stdout
        from io import StringIO
        from unittest.mock import patch
        spec = importlib.util.spec_from_file_location('config_for_prices_test', ROOT / 'config_manager.py')
        manager = importlib.util.module_from_spec(spec); spec.loader.exec_module(manager)
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / 'hosts.json').write_text(json.dumps({'hosts': [{'name': 'Example', 'ssh': 'example'}]}))
            for bundled in (None, '{bad'):
                if bundled is not None: (base / 'prices.json').write_text(bundled)
                output = StringIO()
                with patch.object(manager, 'CONFIG', base), patch.object(manager, '__file__', str(base / 'config_manager.py')), patch.object(sys, 'argv', ['config_manager.py', 'read']), redirect_stdout(output):
                    self.assertEqual(manager.read_config('hosts')[0]['hosts'][0]['name'], 'Example')
                    manager.main()
                result = json.loads(output.getvalue())
                self.assertEqual(result['hosts']['hosts'][0]['name'], 'Example')
                self.assertEqual(result['prices'], {})

    @unittest.skipUnless(hasattr(os, 'mkfifo'), 'requires POSIX FIFO')
    def test_fifo_price_override_does_not_block(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / 'mainframe'; config.mkdir()
            os.mkfifo(config / 'prices.json')
            run = subprocess.run([sys.executable, str(ROOT / 'config_manager.py'), 'read'], env=dict(os.environ, XDG_CONFIG_HOME=tmp), capture_output=True, text=True, check=True, timeout=5)
            self.assertIn('claude', json.loads(run.stdout)['prices'])

    def test_override_merge_and_invalid_price_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / 'mainframe'; config.mkdir()
            override = {'claude':{'models':{'claude-opus-5-5':{'input':8},'custom':{'input':1}}}}
            (config / 'prices.json').write_text(json.dumps(override))
            env = dict(os.environ, XDG_CONFIG_HOME=tmp)
            run = subprocess.run([sys.executable, str(ROOT / 'config_manager.py'), 'read'], env=env, capture_output=True, text=True, check=True)
            result = json.loads(run.stdout)
            self.assertEqual(result['prices']['claude']['models']['claude-opus-5-5']['input'],8)
            self.assertEqual(result['prices']['claude']['models']['claude-opus-5-5']['output'],20)
            (config / 'prices.json').write_text(json.dumps({'claude':{'models':{'custom':{'input':-1}}}}))
            run = subprocess.run([sys.executable, str(ROOT / 'config_manager.py'), 'read'], env=env, capture_output=True, text=True, check=True)
            self.assertIn('prices', json.loads(run.stdout)['errors'])


class RefreshTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.bin = self.root / 'omarchy/bin'
        self.bin.mkdir(parents=True)
        self.cache = self.root / 'cache/mainframe/agents'
        self.config = self.root / 'config/mainframe'
        self.usage = self.root / 'state/omarchy/agents/usage'
        self.log = self.root / 'calls'
        self.env = dict(os.environ, HOME=str(self.root), XDG_CONFIG_HOME=str(self.root / 'config'),
                        XDG_CACHE_HOME=str(self.root / 'cache'), XDG_STATE_HOME=str(self.root / 'state'),
                        OMARCHY_PATH=str(self.root / 'omarchy'), TEST_LOG=str(self.log), PATH=str(self.bin))
        self.env_patch = patch.dict(os.environ, self.env, clear=True)
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        for name, value in [('CONFIG', self.config), ('CACHE', self.cache)]:
            item = patch.object(config_manager, name, value)
            item.start()
            self.addCleanup(item.stop)
        self.nice = patch.object(config_manager.os, 'nice')
        self.nice.start()
        self.addCleanup(self.nice.stop)

    def executable(self, name, source):
        path = self.bin / name
        path.write_text('#!' + sys.executable + '\n' + source, encoding='utf-8')
        path.chmod(0o755)
        return path

    def updater(self, exit_code=0):
        self.executable('omarchy-agent-usage-one', 'pass\n')
        self.executable('omarchy-agent-usage-update',
                        'import json, os, sys\n'
                        'with open(os.environ["TEST_LOG"], "a") as f: f.write(json.dumps(sys.argv[1:]) + "\\n")\n'
                        f'sys.exit({exit_code})\n')

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def accounts(self, accounts):
        self.config.mkdir(parents=True, exist_ok=True)
        (self.config / 'accounts.json').write_text(json.dumps({'accounts': accounts}))

    def record(self, age, name='one.json'):
        self.usage.mkdir(parents=True, exist_ok=True)
        path = self.usage / name
        path.write_text('{}')
        stamp = time.time() - age
        os.utime(path, (stamp, stamp))

    def test_account_freshness_force_and_config_hash(self):
        account = {'id': 'one', 'name': 'One', 'provider': 'command',
                   'command': [sys.executable, '-c', 'print("{}")']}
        self.accounts([account])
        self.cache.mkdir(parents=True)
        path = self.cache / 'one.json'
        path.write_text(json.dumps({'configHash': config_manager.config_hash(account)}))
        with patch.object(config_manager, 'collect', return_value=True) as collect:
            os.utime(path, (time.time() - 30, time.time() - 30))
            self.assertTrue(config_manager.refresh())
            collect.assert_not_called()
            os.utime(path, (time.time() - 61, time.time() - 61))
            self.assertTrue(config_manager.refresh())
            collect.assert_called_once_with(account)
            collect.reset_mock()
            os.utime(path, None)
            self.assertTrue(config_manager.refresh(force=True))
            collect.assert_called_once_with(account)
            collect.reset_mock()
            path.write_text(json.dumps({'configHash': 'wrong'}))
            self.assertTrue(config_manager.refresh())
            collect.assert_called_once_with(account)

    def test_updater_freshness_and_force(self):
        self.updater()
        self.assertTrue(config_manager.refresh())
        self.assertEqual(self.calls(), [[]])
        (self.cache / '.omarchy-attempt').write_text(json.dumps({'at': time.time() - 61, 'ok': True}))
        self.record(61)
        self.record(1, 'claude-aragorn.json')
        self.assertTrue(config_manager.refresh())
        self.assertEqual(len(self.calls()), 2)
        self.record(1)
        self.assertTrue(config_manager.refresh())
        self.assertEqual(len(self.calls()), 2)
        self.assertTrue(config_manager.refresh(force=True))
        self.assertEqual(self.calls()[-1], ['--force'])

    def test_failed_updater_backoff_and_force(self):
        self.updater(exit_code=3)
        self.assertFalse(config_manager.refresh())
        attempt = json.loads((self.cache / '.omarchy-attempt').read_text())
        self.assertLess(abs(time.time() - attempt['at']), 2)
        self.assertIs(attempt['ok'], False)
        self.assertFalse(config_manager.refresh())
        self.assertEqual(self.calls(), [[]])
        self.assertFalse(config_manager.refresh(force=True))
        self.assertEqual(self.calls(), [[], ['--force']])

    def test_updater_backoff_stamp_boundaries_and_invalid_value(self):
        self.updater()
        self.cache.mkdir(parents=True)
        stamp = self.cache / '.omarchy-attempt'
        for value in ('invalid', '1060', json.dumps({'at': 1061, 'ok': False}),
                      json.dumps({'at': 1000, 'ok': False})):
            with self.subTest(value=value):
                stamp.write_text(value)
                with patch.object(config_manager.time, 'time', return_value=1060):
                    self.assertTrue(config_manager.refresh())
        self.assertEqual(self.calls(), [[], [], [], []])

    def test_successful_updater_cooldown_preserves_result(self):
        self.updater()
        self.assertTrue(config_manager.refresh_omarchy([], False))
        self.assertTrue(config_manager.refresh_omarchy([], False))
        self.assertIs(json.loads((self.cache / '.omarchy-attempt').read_text())['ok'], True)
        self.assertEqual(self.calls(), [[]])

    def test_update_lock_does_not_block_collector(self):
        self.updater()
        self.cache.mkdir(parents=True)
        attempt = self.cache / '.omarchy-attempt'
        account = {'id': 'example', 'name': 'Example', 'provider': 'command',
                   'command': [sys.executable, '-c', 'print("{}")']}
        with (self.cache / '.omarchy-update.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            for ok in (False, True):
                attempt.write_text(json.dumps({'at': time.time() - 120, 'ok': ok}))
                script = 'import config_manager; print(config_manager.refresh_omarchy([], True))'
                result = subprocess.run([sys.executable, '-c', script], cwd=ROOT, env=self.env,
                                        capture_output=True, text=True, timeout=3, check=True)
                self.assertEqual(result.stdout.strip(), str(ok))
            script = 'import config_manager, json; print(config_manager.collect(json.loads(' + repr(json.dumps(account)) + ')))'
            result = subprocess.run([sys.executable, '-c', script], cwd=ROOT, env=self.env,
                                    capture_output=True, text=True, timeout=3, check=True)
            self.assertEqual(result.stdout.strip(), 'True')
        self.assertEqual(self.calls(), [])

    def test_collector_lock_does_not_block_updater(self):
        self.updater()
        self.cache.mkdir(parents=True)
        with (self.cache / '.collector.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            script = 'import config_manager; print(config_manager.refresh_omarchy([], True))'
            result = subprocess.run([sys.executable, '-c', script], cwd=ROOT, env=self.env,
                                    capture_output=True, text=True, timeout=3, check=True)
            self.assertEqual(result.stdout.strip(), 'True')
        self.assertEqual(self.calls(), [['--force']])

    def test_invalid_excluded_ids_are_not_passed_to_updater(self):
        self.updater()
        with patch.object(config_manager, 'disabled_omarchy_agents',
                          return_value={'--force', 'a b', 'valid-id_2', 'Upper', 'a' * 65}):
            self.assertTrue(config_manager.refresh_omarchy([], False))
        self.assertEqual(self.calls(), [['--except', 'valid-id_2']])

    def test_updater_excludes_agy_for_team_premium_command_account(self):
        self.updater()
        self.executable('omarchy-agent-usage-agy', 'pass\n')
        team = {'id': 'gemini-team-premium', 'name': 'Gemini Team Premium',
                'provider': 'command', 'command': ['true']}
        for accounts, excluded in (
            ([team], ['--except', 'agy']),
            ([], []),
            ([{**team, 'id': 'another-command'}], []),
            ([{**team, 'provider': 'claude', 'dir': '/one'}], ['--except', 'claude']),
        ):
            with self.subTest(accounts=accounts):
                self.accounts(accounts)
                previous_calls = len(self.calls())
                with patch.object(config_manager, 'collect', return_value=True):
                    self.assertTrue(config_manager.refresh(force=True))
                self.assertEqual(self.calls()[previous_calls:], [['--force', *excluded]])

    def test_updater_oserror_backoff_and_force(self):
        self.updater()
        with patch.object(config_manager.subprocess, 'Popen', side_effect=OSError) as popen:
            self.assertFalse(config_manager.refresh())
            self.assertFalse(config_manager.refresh())
            self.assertEqual(popen.call_count, 1)
            self.assertFalse(config_manager.refresh(force=True))
            self.assertEqual(popen.call_count, 2)

    def test_future_record_is_stale(self):
        self.updater()
        self.record(-120)
        self.assertTrue(config_manager.refresh())
        self.assertEqual(self.calls(), [[]])

    def test_missing_collector_record_runs_updater(self):
        self.updater()
        self.executable('omarchy-agent-usage-two', 'pass\n')
        self.record(1)
        self.assertTrue(config_manager.refresh())
        self.assertEqual(self.calls(), [[]])
        self.record(1, 'two.json')
        self.assertTrue(config_manager.refresh())
        self.assertEqual(self.calls(), [[]])

    def test_excluded_collectors_do_not_affect_freshness(self):
        self.updater()
        self.executable('omarchy-agent-usage-claude', 'pass\n')
        self.executable('omarchy-agent-usage-gemini', 'pass\n')
        self.record(1)
        self.record(120, 'claude.json')
        accounts = [{'provider': 'claude'}]
        with patch.object(config_manager, 'disabled_omarchy_agents', return_value={'gemini'}):
            self.assertTrue(config_manager.refresh_omarchy(accounts, False))
            self.assertEqual(self.calls(), [])
            self.record(120)
            self.assertTrue(config_manager.refresh_omarchy(accounts, False))
        self.assertEqual(self.calls(), [['--except', 'claude', '--except', 'gemini']])

    def test_no_eligible_collectors_skips_even_when_forced(self):
        self.updater()
        (self.bin / 'omarchy-agent-usage-one').chmod(0o644)
        (self.bin / 'omarchy-agent-usage-directory').mkdir()
        self.assertTrue(config_manager.refresh(force=True))
        self.assertEqual(self.calls(), [])

    def test_excludes_distinct_providers_and_disabled_agents(self):
        self.updater()
        self.accounts([{'id': 'c1', 'name': 'C1', 'provider': 'claude', 'dir': '/one'},
                       {'id': 'c2', 'name': 'C2', 'provider': 'claude', 'dir': '/two'},
                       {'id': 'x', 'name': 'X', 'provider': 'codex', 'dir': '/three'},
                       {'id': 'cmd', 'name': 'Cmd', 'provider': 'command', 'command': ['true']}])
        shell = self.root / 'config/omarchy/shell.json'
        shell.parent.mkdir(parents=True)
        shell.write_text(json.dumps({'plugins': [{'id': 'other', 'settings': {'providers': {'wrong': {'enabled': False}}}},
            {'id': 'omarchy.agents', 'settings': {'providers': {'gemini': {'enabled': False},
                'codex': {'enabled': False}, 'active': {'enabled': True}, 'default': {}}}}]}))
        with patch.object(config_manager, 'collect', return_value=True):
            self.assertTrue(config_manager.refresh(force=True))
        self.assertEqual(self.calls(), [['--force', '--except', 'claude', '--except', 'codex', '--except', 'gemini']])
        shell.write_text('{broken')
        self.assertEqual(config_manager.disabled_omarchy_agents(), set())

    def test_missing_updater_is_noop(self):
        self.assertTrue(config_manager.refresh(force=True))
        self.assertEqual(self.calls(), [])

    def test_updater_failure_and_account_failure_rules(self):
        self.updater(exit_code=3)
        self.assertFalse(config_manager.refresh())
        account = {'id': 'one', 'name': 'One', 'provider': 'command', 'command': ['true']}
        self.accounts([account])
        with patch.object(config_manager, 'collect', return_value=True):
            self.assertTrue(config_manager.refresh())
        with patch.object(config_manager, 'collect', return_value=False):
            self.assertFalse(config_manager.refresh())
        self.updater(exit_code=0)
        with patch.object(config_manager, 'collect', return_value=False):
            self.assertFalse(config_manager.refresh())

    def test_timeout_kills_updater_process_group(self):
        self.executable('omarchy-agent-usage-one', 'pass\n')
        self.executable('omarchy-agent-usage-update',
                        'import os, subprocess, sys, time\n'
                        'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])\n'
                        'with open(os.environ["TEST_LOG"], "w") as f: f.write(f"{os.getpid()} {child.pid}")\n'
                        'time.sleep(60)\n')
        with patch.object(config_manager, 'UPDATER_TIMEOUT', 1):
            self.assertFalse(config_manager.refresh())
            self.assertFalse(config_manager.refresh())
        pids = [int(pid) for pid in self.log.read_text().split()]
        self.assertEqual(len(pids), 2)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            alive = []
            for pid in pids:
                try:
                    state = Path(f'/proc/{pid}/stat').read_text().split(') ', 1)[1][0]
                    if state != 'Z': alive.append(pid)
                except FileNotFoundError:
                    pass
            if not alive: break
            time.sleep(.05)
        self.assertEqual(alive, [])

    def test_termination_kills_updater_process_group(self):
        self.executable('omarchy-agent-usage-one', 'pass\n')
        self.executable('omarchy-agent-usage-update',
                        'import os, subprocess, sys, time\n'
                        'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])\n'
                        'with open(os.environ["TEST_LOG"], "w") as f: f.write(f"{os.getpid()} {child.pid}")\n'
                        'time.sleep(60)\n')
        proc = subprocess.Popen([sys.executable, str(Path(config_manager.__file__)), 'refresh'], env=self.env)
        try:
            deadline = time.monotonic() + 5
            while not self.log.exists() and time.monotonic() < deadline: time.sleep(.05)
            self.assertTrue(self.log.exists())
            pids = [int(pid) for pid in self.log.read_text().split()]
            self.assertEqual(len(pids), 2)
            proc.send_signal(signal.SIGTERM)
            self.assertEqual(proc.wait(timeout=5), 128 + signal.SIGTERM)
            for pid in pids:
                self.assertTrue(wait_for_exit(pid, timeout=2))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()


if __name__ == '__main__':
    unittest.main()
