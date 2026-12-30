import importlib.util
import fcntl
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('host_state_config', ROOT / 'config_manager.py')
config = importlib.util.module_from_spec(spec)
spec.loader.exec_module(config)


class HostStateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.conf = self.root / 'config' / 'mainframe'
        self.state = self.root / 'state' / 'mainframe'
        self.conf.mkdir(parents=True)
        self.hosts = [{'name': 'PC', 'ssh': 'pc', 'os': 'windows', 'pending': True,
                       'user': 'mainframe', 'port': 2222, 'identity': '~/.config/mainframe/ssh/key'}]
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': self.hosts}))
        self.env = dict(os.environ, HOME=str(self.root), XDG_CONFIG_HOME=str(self.root / 'config'),
                        XDG_STATE_HOME=str(self.root / 'state'), XDG_CACHE_HOME=str(self.root / 'cache'))

    def cli(self, *args, data=None):
        return subprocess.run([sys.executable, str(ROOT / 'config_manager.py'), *args], env=self.env,
                              input=json.dumps(data) if data is not None else None, capture_output=True, text=True, timeout=10)

    def test_validate_optional_host_fields(self):
        config.validate('hosts', {'hosts': self.hosts})
        for field, values in {'os': ['linux', None], 'pending': [0, None], 'always_on': [0, None, 'true'], 'user': ['-x', 'x y', '', 'x' * 65],
                              'port': [True, 0, 65536, 1.5, '22'],
                              'identity': ['relative', '~/../key', '/a/../key', '/bad key', '/']}.items():
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    config.validate('hosts', {'hosts': [{**self.hosts[0], field: value}]})
        config.validate('hosts', {'hosts': [self.hosts[0], {'name': 'pC', 'ssh': 'other'}]})

    def test_warning_memory_is_private_and_written_only_when_changed(self):
        saved = {'lastSeen': {'ssh:acorn': 1234567890}}
        path = self.state / 'warnings.json'
        self.assertEqual(self.cli('save-warnings', data={}).returncode, 0)
        self.assertFalse(path.exists())
        first = self.cli('save-warnings', data=saved)
        self.assertEqual(first.returncode, 0, first.stderr + first.stdout)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        before = path.stat().st_ino
        self.assertEqual(self.cli('save-warnings', data=saved).returncode, 0)
        self.assertEqual(path.stat().st_ino, before)
        self.assertEqual(json.loads(self.cli('read').stdout)['warningState'], saved)
        path.write_text('{bad')
        self.assertEqual(json.loads(self.cli('read').stdout)['warningState'], {})
        self.assertEqual(self.cli('save-warnings', data=saved).returncode, 0)
        self.assertEqual(json.loads(self.cli('read').stdout)['warningState'], saved)

    def test_warning_memory_with_an_overflowing_number_is_empty(self):
        self.state.mkdir(parents=True)
        path = self.state / 'warnings.json'
        path.write_text('{"v":1,"memory":{"engine":{"number":1e400}}}')
        path.chmod(0o600)
        result = self.cli('read')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['warningState'], {})

    def test_activate_atomic_private_and_corrupt_recovery(self):
        self.state.mkdir(parents=True)
        path = self.state / 'activated-hosts.json'
        path.write_text('{bad')
        result = self.cli('activate-host', 'pc')
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        first = json.loads(path.read_text())
        self.assertEqual(first['hosts']['pc']['os'], 'windows')
        self.assertGreater(first['hosts']['pc']['at'], 0)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        before = path.stat().st_ino
        self.assertEqual(self.cli('activate-host', 'pc').returncode, 0)
        self.assertEqual(path.stat().st_ino, before)
        self.assertEqual(json.loads(path.read_text()), first)
        self.assertFalse(list(self.state.glob('.activated-hosts.json-*')))
        self.assertNotEqual(self.cli('activate-host', 'unknown').returncode, 0)

    def test_cache_throttle_prune_size_and_private_atomic_replace(self):
        usage = {'days': {'2026-12-10': {'codex/model': {'input': 1}}}, 'accounts': {}}
        with patch.object(config, 'CONFIG', self.conf), patch.object(config, 'STATE', self.state):
            real_replace = os.replace
            observed = []
            def replace(source, target):
                observed.append((Path(source).parent == self.state, stat.S_IMODE(Path(source).stat().st_mode), json.loads(Path(source).read_text())))
                real_replace(source, target)
            with patch.object(config.os, 'replace', side_effect=replace), patch.object(config.time, 'time', return_value=100):
                self.assertTrue(config.update_state('cache-usage', 'pc', usage))
                self.assertFalse(config.update_state('cache-usage', 'pc', usage))
            self.assertEqual(len(observed), 1)
            self.assertTrue(observed[0][0]); self.assertEqual(observed[0][1], 0o600)
            path = self.state / 'usage-cache.json'
            self.assertEqual(json.loads(path.read_text())['hosts']['pc']['usage'], usage)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            with patch.object(config.time, 'time', return_value=161):
                self.assertTrue(config.update_state('cache-usage', 'pc', {'days': {'new': {}}}))
            with patch.object(config.time, 'time', return_value=162):
                self.assertFalse(config.update_state('cache-usage', 'pc', {'days': {'new': {}}, 'scanned_at': 'updated'}))
            with patch.object(config.time, 'time', return_value=461):
                self.assertTrue(config.update_state('cache-usage', 'pc', {'days': {'new': {}}, 'scanned_at': 'updated'}))
            with patch.object(config.time, 'time', return_value=222), self.assertRaises(ValueError):
                config.update_state('cache-usage', 'pc', {'days': {'newer': {}}, 'large': 'x' * (4 * 1024 * 1024)})
            self.assertLessEqual(path.stat().st_size, 4 * 1024 * 1024)
            (self.conf / 'hosts.json').write_text('{"hosts":[]}')
            config.update_state('prune-usage')
            self.assertEqual(json.loads(path.read_text())['hosts'], {})
            self.assertFalse(list(self.state.glob('.usage-cache.json-*')))

    def test_load_prunes_removed_and_changed_os_then_readdition_is_pending(self):
        self.state.mkdir(parents=True)
        path = self.state / 'activated-hosts.json'
        path.write_text(json.dumps({'v': 1, 'hosts': {
            'pc': {'os': 'linux', 'at': 100}, 'gone': {'os': 'linux', 'at': 100}}}))
        data = json.loads(self.cli('read').stdout)
        self.assertEqual(data['activatedHosts'], {})
        self.assertEqual(json.loads(path.read_text())['hosts'], {})
        self.assertEqual(self.cli('activate-host', 'pc', 'windows').returncode, 0)
        (self.conf / 'hosts.json').write_text('{"hosts":[]}')
        self.assertEqual(self.cli('prune-usage').returncode, 0)
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': self.hosts}))
        self.assertEqual(json.loads(self.cli('read').stdout)['activatedHosts'], {})
        self.assertEqual(json.loads(path.read_text())['hosts'], {})
        self.assertNotEqual(self.cli('activate-host', 'pc', 'linux').returncode, 0)

    def test_cache_migrates_by_name_once_and_expires_by_host_type(self):
        now = int(time.time() * 1000)
        self.hosts.append({'name': 'Other', 'ssh': 'other'})
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': self.hosts}))
        self.state.mkdir(parents=True)
        path = self.state / 'usage-cache.json'
        fresh = {'at': now - 1000, 'usage': {'days': {'today': {}}}}
        expired = {'at': now - config.USAGE_MAX_AGE_MS - 10000, 'usage': {'days': {}}}
        path.write_text(json.dumps({'v': 1, 'hosts': {'PC': fresh, 'Other': expired, 'missing': fresh}}))
        result = self.cli('read')
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(json.loads(result.stdout)['usageCache'], {'pc': fresh})
        self.assertEqual(json.loads(path.read_text()), {'v': 2, 'hosts': {'pc': fresh}})
        self.hosts[0]['name'] = 'Renamed'
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': self.hosts}))
        self.assertEqual(json.loads(self.cli('read').stdout)['usageCache'], {'pc': fresh})
        with patch.object(config, 'CONFIG', self.conf), patch.object(config, 'STATE', self.state):
            with patch.object(config.time, 'time', return_value=(now + config.USAGE_HISTORY_MAX_AGE_MS + 1000) / 1000):
                config.update_state('prune-usage')
        self.assertEqual(json.loads(path.read_text())['hosts'], {})
        ambiguous = [{'name': 'Same', 'ssh': 'one'}, {'name': 'same', 'ssh': 'two'}]
        self.assertEqual(config.normalized_cache({'Same': fresh}, 1, ambiguous, now), {})
        collision = [{'name': 'other', 'ssh': 'pc'}, {'name': 'PC', 'ssh': 'other'}]
        self.assertEqual(config.normalized_cache({'PC': fresh}, 1, collision, now), {'other': fresh})
        self.assertEqual(config.normalized_cache({'pc': fresh}, 2, collision, now), {'pc': fresh})

    def test_cache_retains_history_by_alias_and_clamps_future_timestamps(self):
        now = 2_000_000_000_000
        day = 86400000
        usage = {'days': {'2026-12-01': {'codex/model': {'input': 1}}}}
        hosts = [{'name': 'Shared', 'ssh': 'windows', 'os': 'windows'},
                 {'name': 'Shared', 'ssh': 'pending', 'pending': True},
                 {'name': 'Shared', 'ssh': 'active', 'pending': True},
                 {'name': 'Shared', 'ssh': 'live'},
                 {'name': 'Broken', 'ssh': 'excluded', 'excluded': True}]
        activated = {'active': {'os': 'linux', 'at': now}}
        records = {host['ssh']: {'at': now - 9 * day, 'usage': usage} for host in hosts}
        self.assertEqual(set(config.normalized_cache(records, 2, hosts, now, activated)), {'windows', 'pending', 'excluded'})
        for alias in ('windows', 'pending', 'excluded'):
            for age, expected in ((31 * day, True), (31 * day + 1, False)):
                record = {alias: {'at': now - age, 'usage': usage}}
                self.assertEqual(alias in config.normalized_cache(record, 2, hosts, now, activated), expected)
        records['live']['at'] = now + 20 * day
        kept = config.normalized_cache(records, 2, hosts, now, activated)
        self.assertEqual(kept['live']['at'], now)
        self.assertNotIn('live', config.normalized_cache(kept, 2, hosts, now + 8 * day + 1, activated))

    def test_prune_preserves_pending_and_invalid_host_history_until_expiry(self):
        now = 2_000_000_000_000
        hosts = [{'name': 'Pending', 'ssh': 'p', 'pending': True},
                 {'name': 'Bad', 'ssh': 'bad', 'port': 0},
                 {'name': 'Live', 'ssh': 'live'}]
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': hosts}))
        self.state.mkdir(parents=True)
        path = self.state / 'usage-cache.json'
        records = {host['ssh']: {'at': now - 9 * 86400000, 'usage': {'days': {'2026-12-01': {}}}} for host in hosts}
        path.write_text(json.dumps({'v': 2, 'hosts': records}))
        with patch.object(config, 'CONFIG', self.conf), patch.object(config, 'STATE', self.state):
            with patch.object(config.time, 'time', return_value=now / 1000):
                config.update_state('prune-usage')
            self.assertEqual(set(json.loads(path.read_text())['hosts']), {'p', 'bad'})
            with patch.object(config.time, 'time', return_value=(now + 23 * 86400000) / 1000):
                config.update_state('prune-usage')
        self.assertEqual(json.loads(path.read_text())['hosts'], {})

    def test_unknown_os_preserves_state_for_syntactically_valid_aliases(self):
        now = int(time.time() * 1000)
        usage = {'days': {'2026-12-01': {'codex/model': {'input': 1}}}}
        activations = {'win': {'os': 'windows', 'at': 100}, 'lin': {'os': 'linux', 'at': 101},
                       'gone': {'os': 'linux', 'at': 102}}
        cache = {alias: {'at': now - 9 * 86400000, 'usage': usage} for alias in activations}
        self.state.mkdir(parents=True)
        activation_path = self.state / 'activated-hosts.json'
        usage_path = self.state / 'usage-cache.json'
        for bad_os in ('window', 'linux', None, False, 0, [], {}):
            with self.subTest(os=bad_os):
                hosts = [{'name': 'Windows', 'ssh': 'win', 'os': bad_os},
                         {'name': 'Linux', 'ssh': 'lin', 'os': bad_os}]
                (self.conf / 'hosts.json').write_text(json.dumps({'hosts': hosts}))
                activation_path.write_text(json.dumps({'v': 1, 'hosts': activations}))
                usage_path.write_text(json.dumps({'v': 2, 'hosts': cache}))
                with patch.object(config, 'CONFIG', self.conf), patch.object(config, 'STATE', self.state):
                    with patch.object(config.time, 'time', return_value=now / 1000):
                        config.update_state('prune-usage')
                self.assertEqual(json.loads(activation_path.read_text())['hosts'],
                                 {key: activations[key] for key in ('win', 'lin')})
                self.assertEqual(json.loads(usage_path.read_text())['hosts'],
                                 {key: cache[key] for key in ('win', 'lin')})
                data = json.loads(self.cli('read').stdout)
                self.assertEqual(data['hosts']['hosts'], [])
                self.assertIn('invalid host', data['warnings']['hosts'])
                self.assertEqual(set(data['activatedHosts']), {'win', 'lin'})
                self.assertEqual(set(data['usageCache']), {'win', 'lin'})
                # A queued removal must not erase a host that became malformed.
                self.assertNotEqual(self.cli('invalidate-host', 'win').returncode, 0)
                self.assertEqual(json.loads(activation_path.read_text())['hosts']['win'], activations['win'])
        # An invalid entry with a known OS cannot establish an OS change either.
        hosts = [{'name': 'Windows', 'ssh': 'win', 'os': 'windows', 'port': 0},
                 {'name': 'Linux', 'ssh': 'lin', 'os': 'windows', 'port': 0},
                 {'name': 'Linux', 'ssh': 'lin', 'os': 'window'}]
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': hosts}))
        data = json.loads(self.cli('read').stdout)
        self.assertEqual(data['activatedHosts'], {key: activations[key] for key in ('win', 'lin')})
        self.assertEqual(set(data['usageCache']), {'win', 'lin'})
        # A valid duplicate takes precedence, so a real OS change still invalidates activation.
        hosts = [{'name': 'Broken', 'ssh': 'win', 'os': 'window'},
                 {'name': 'Fixed', 'ssh': 'win'}]
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': hosts}))
        data = json.loads(self.cli('read').stdout)
        self.assertNotIn('win', data['activatedHosts'])
        self.assertEqual(data['hosts']['hosts'], [hosts[1]])

    def test_empty_or_error_only_updates_never_replace_cached_days(self):
        usage = {'days': {'2026-12-01': {'codex/model': {'input': 1}}}, 'scanned_at': 'first'}
        with patch.object(config, 'CONFIG', self.conf), patch.object(config, 'STATE', self.state):
            with patch.object(config.time, 'time', return_value=100):
                self.assertTrue(config.update_state('cache-usage', 'pc', usage))
            path = self.state / 'usage-cache.json'
            before = path.read_text()
            for incoming in ({}, {'error': 'scan failed'}, {'days': {}}, {'days': {}, 'error': 'scan failed'}):
                with patch.object(config.time, 'time', return_value=1000):
                    self.assertFalse(config.update_state('cache-usage', 'pc', incoming))
                self.assertEqual(path.read_text(), before)
            with patch.object(config.time, 'time', return_value=1001):
                self.assertTrue(config.update_state('cache-usage', 'pc', {'days': {'2026-12-02': {}}}))
            self.assertEqual(json.loads(path.read_text())['hosts']['pc']['usage']['days'], {'2026-12-02': {}})

    def test_legacy_cache_migrates_unambiguous_names_with_duplicate_names(self):
        now = int(time.time() * 1000)
        hosts = [{'name': 'Same', 'ssh': 'one'}, {'name': 'same', 'ssh': 'two'},
                 {'name': 'Unique', 'ssh': 'three'}]
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': hosts}))
        self.state.mkdir(parents=True)
        fresh = {'at': now, 'usage': {'days': {}}}
        path = self.state / 'usage-cache.json'
        path.write_text(json.dumps({'v': 1, 'hosts': {'Same': fresh, 'Unique': fresh}}))
        result = json.loads(self.cli('read').stdout)
        self.assertNotIn('hosts', result['errors'])
        self.assertEqual(json.loads(path.read_text()), {'v': 2, 'hosts': {'three': fresh}})
        hosts[1]['name'] = 'Renamed'
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': hosts}))
        self.assertEqual(json.loads(self.cli('read').stdout)['usageCache'], {'three': fresh})

    def test_invalid_entries_are_skipped_but_raw_activation_records_survive(self):
        hosts = [{'name': 'Good', 'ssh': 'good', 'pending': True},
                 {'name': 'Bad', 'ssh': 'bad', 'port': 0, 'pending': True},
                 {'name': 'Also Good', 'ssh': 'also', 'pending': True}]
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': hosts}))
        self.state.mkdir(parents=True)
        records = {'good': {'os': 'linux', 'at': 100}, 'bad': {'os': 'linux', 'at': 101},
                   'gone': {'os': 'linux', 'at': 102}}
        path = self.state / 'activated-hosts.json'
        path.write_text(json.dumps({'v': 1, 'hosts': records}))
        data = json.loads(self.cli('read').stdout)
        self.assertNotIn('hosts', data['errors'])
        self.assertIn('Skipped 1', data['warnings']['hosts'])
        self.assertEqual([host['ssh'] for host in data['hosts']['hosts']], ['good', 'also'])
        self.assertEqual(set(data['activatedHosts']), {'good', 'bad'})
        self.assertEqual(set(json.loads(path.read_text())['hosts']), {'good', 'bad'})
        self.assertEqual(self.cli('activate-host', 'also').returncode, 0)
        self.assertEqual(set(json.loads(path.read_text())['hosts']), {'good', 'bad', 'also'})
        hosts[1]['port'] = 22
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': hosts}))
        self.assertIn('bad', json.loads(self.cli('read').stdout)['activatedHosts'])

    def test_invalid_json_reports_only_activation_aliases_present_in_raw_text(self):
        self.state.mkdir(parents=True)
        records = {'pc': {'os': 'windows', 'at': 100}, 'gone': {'os': 'linux', 'at': 101}}
        path = self.state / 'activated-hosts.json'
        path.write_text(json.dumps({'v': 1, 'hosts': records}))
        (self.conf / 'hosts.json').write_text('{"hosts":[{"name":"PC","ssh":"pc"}]')
        data = json.loads(self.cli('read').stdout)
        self.assertIn('hosts', data['errors'])
        self.assertEqual(data['activatedHosts'], {'pc': records['pc']})
        self.assertEqual(json.loads(path.read_text())['hosts'], records)

    def test_missing_hosts_file_does_not_prune_activation_state(self):
        self.state.mkdir(parents=True)
        records = {'pc': {'os': 'windows', 'at': 100}}
        path = self.state / 'activated-hosts.json'
        path.write_text(json.dumps({'v': 1, 'hosts': records}))
        (self.conf / 'hosts.json').unlink()
        data = json.loads(self.cli('read').stdout)
        self.assertFalse(data['hostsAvailable'])
        self.assertEqual(data['activatedHosts'], {})
        self.assertEqual(json.loads(path.read_text())['hosts'], records)
        self.assertNotEqual(self.cli('prune-usage').returncode, 0)
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': self.hosts}))
        self.assertEqual(json.loads(self.cli('read').stdout)['activatedHosts'], records)

    def test_usage_write_is_independent_of_failing_activation_invalidation(self):
        self.state.mkdir(parents=True)
        (self.state / 'activated-hosts.json').write_text(json.dumps({'v': 1, 'hosts': {'pc': {'os': 'windows', 'at': 100}}}))
        original = config.atomic_state
        def write_state(filename, *args, **kwargs):
            if filename == 'activated-hosts.json': raise ValueError('invalidation failed')
            return original(filename, *args, **kwargs)
        with patch.object(config, 'CONFIG', self.conf), patch.object(config, 'STATE', self.state), patch.object(config, 'atomic_state', side_effect=write_state):
            with self.assertRaisesRegex(ValueError, 'invalidation failed'):
                config.update_state('invalidate-host', 'pc')
            self.assertTrue(config.update_state('cache-usage', 'pc', {'days': {}}))
        self.assertIn('pc', json.loads((self.state / 'usage-cache.json').read_text())['hosts'])

    def test_old_state_writer_temps_are_cleaned_on_next_read(self):
        self.state.mkdir(parents=True)
        old = self.state / '.usage-cache.json-old.tmp'
        old_legacy = self.state / '.activated-hosts.json-old'
        fresh = self.state / '.usage-cache.json-fresh.tmp'
        unrelated = self.state / 'other.tmp'
        for path in (old, old_legacy, fresh, unrelated): path.write_text('fixture')
        for path in (old, old_legacy, unrelated): os.utime(path, (time.time() - 3700,) * 2)
        (self.conf / 'hosts.json').write_text('{invalid')
        self.assertEqual(self.cli('read').returncode, 0)
        self.assertFalse(old.exists()); self.assertFalse(old_legacy.exists())
        self.assertTrue(fresh.exists()); self.assertTrue(unrelated.exists())

    def test_state_directory_is_private_owned_and_not_a_symlink(self):
        self.state.mkdir(parents=True, mode=0o755)
        self.state.chmod(0o755)
        self.assertEqual(self.cli('activate-host', 'pc').returncode, 0)
        self.assertEqual(stat.S_IMODE(self.state.stat().st_mode), 0o700)
        with patch.object(config, 'STATE', self.state), patch.object(config.os, 'getuid', return_value=os.getuid() + 1):
            with self.assertRaisesRegex(ValueError, 'owned'):
                config.ensure_state_dir()
        self.state.rename(self.state.with_name('real'))
        self.state.symlink_to(self.state.with_name('real'), target_is_directory=True)
        result = self.cli('activate-host', 'pc')
        self.assertEqual(result.returncode, 1)
        self.assertIn('State directory', json.loads(result.stdout)['error'])

    def test_state_lock_times_out_with_json_error(self):
        self.state.mkdir(parents=True)
        with (self.state / '.host-state.lock').open('w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            start = time.monotonic()
            result = self.cli('activate-host', 'pc')
            elapsed = time.monotonic() - start
        self.assertEqual(result.returncode, 1)
        self.assertIn('timed out', json.loads(result.stdout)['error'])
        self.assertGreaterEqual(elapsed, 1.8)
        self.assertLess(elapsed, 3.0)

    def test_test_host_bad_input_returns_field_without_ssh(self):
        for field, values in {'port': ['abc', '0', '65536', '-1'], 'user': ['', 'bad user', '-x'],
                              'identity': ['relative', '~/../key'], 'os': ['linux', 'unknown']}.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    result = self.cli('test-host', 'pc', '--' + field, value)
                    self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
                    self.assertEqual(json.loads(result.stdout), {'status': 'invalid', 'field': field})
            result = self.cli('test-host', 'pc', '--' + field)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(json.loads(result.stdout), {'status': 'invalid', 'field': field})

    def test_parallel_activations_do_not_lose_updates(self):
        self.hosts.append({'name': 'PC2', 'ssh': 'pc2', 'pending': True})
        (self.conf / 'hosts.json').write_text(json.dumps({'hosts': self.hosts}))
        children = [subprocess.Popen([sys.executable, str(ROOT / 'config_manager.py'), 'activate-host', name],
                                     env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) for name in ('pc', 'pc2')]
        for child in children:
            out, err = child.communicate(timeout=10)
            self.assertEqual(child.returncode, 0, (out, err))
        records = json.loads((self.state / 'activated-hosts.json').read_text())['hosts']
        self.assertEqual(set(records), {'pc', 'pc2'})
        self.assertEqual(records['pc2']['os'], 'linux')

    def test_windows_test_host_uses_configured_options_and_status_json(self):
        bindir = self.root / 'bin'; bindir.mkdir()
        ssh = bindir / 'ssh'
        ssh.write_text('#!/usr/bin/python3\nimport json,os,sys\nopen(os.environ["CAPTURE"],"w").write(json.dumps(sys.argv[1:]))\nprint("noise")\nprint(json.dumps({"status":"ok"}))\n')
        ssh.chmod(0o755)
        self.env['PATH'] = str(bindir) + os.pathsep + os.environ.get('PATH', '')
        self.env['CAPTURE'] = str(self.root / 'args.json')
        result = self.cli('test-host', 'pc')
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual(json.loads(result.stdout)['status'], 'reachable')
        args = json.loads((self.root / 'args.json').read_text())
        self.assertEqual(args[-12:], ['-p', '2222', '-l', 'mainframe', '-i', '~/.config/mainframe/ssh/key',
                                     '-o', 'IdentitiesOnly=yes', '--', 'pc', 'mainframe', 'status'])
        result = self.cli('test-host', 'pc', '--user', 'override', '--port', '2345')
        self.assertEqual(result.returncode, 0)
        args = json.loads((self.root / 'args.json').read_text())
        self.assertIn('override', args); self.assertIn('2345', args)
        ssh.write_text('#!/usr/bin/python3\nprint("x" * 70000)\nprint("{\\"status\\":\\"ok\\"}")\n')
        result = self.cli('test-host', 'pc')
        self.assertEqual(json.loads(result.stdout)['status'], 'unreachable')


if __name__ == '__main__':
    unittest.main()
