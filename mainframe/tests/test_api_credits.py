import datetime
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


MAINFRAME = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MAINFRAME))
import api_credits as credits


class ApiCreditTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cache = self.home / '.cache' / 'mainframe' / credits.CACHE_NAME
        self.cache.parent.parent.mkdir(mode=0o700)
        self.cache.parent.mkdir(mode=0o700)
        self.config = self.home / 'config' / 'mainframe'
        self.config.mkdir(parents=True)
        self.bin = self.home / 'bin'
        self.bin.mkdir()
        self.env = {'HOME': str(self.home), 'XDG_CONFIG_HOME': str(self.config.parent),
                    'PATH': str(self.bin) + os.pathsep + os.environ['PATH']}
        self.enterContext(patch.dict(os.environ, self.env))
        self.enterContext(patch.object(credits, 'CONFIG', self.config))
        self.now = datetime.datetime(2020, 3, 1, tzinfo=datetime.timezone.utc)
        self.reading = {'remaining_cents': 5102, 'total_cents': 9999,
                        'expires_at': '2020-02-29', 'observed_at': '2020-02-29T11:00:00-03:00'}
        self.good = {'pool': 'claude-1', 'status': 'ok', 'reading': self.reading}
        self.missing = {'pool': 'openai-1', 'status': 'sign_in_needed'}
        self.host = {'name': 'Credit Source', 'ssh': 'credit-source', 'port': 2233,
                     'user': 'reader', 'identity': '~/.ssh/fixture-key'}

    def write_cache(self, rows):
        self.cache.write_text(json.dumps(rows))
        self.cache.chmod(0o600)

    def configure(self, host, entries):
        (self.config / 'settings.json').write_text(json.dumps({'apiCreditsHost': host}))
        (self.config / 'hosts.json').write_text(json.dumps({'hosts': entries}))

    def fake_ssh(self, body):
        ssh = self.bin / 'ssh'
        ssh.write_text(f'#!{sys.executable}\nimport json, os, sys, time\nfrom pathlib import Path\n' + body)
        ssh.chmod(0o700)

    def test_local_cli_projects_the_owner_only_cache(self):
        self.assertEqual(credits.snapshot(), {'status': 'missing'})
        self.write_cache([self.missing, {**self.good, 'extra': '<ignored>'}])
        result = subprocess.run([sys.executable, MAINFRAME / 'api_credits.py'], capture_output=True, check=True, timeout=5)
        self.assertEqual(json.loads(result.stdout), {'status': 'ok', 'api_credits': [self.good, self.missing]})
        self.assertEqual(result.stderr, b'')
        self.cache.chmod(0o400)
        self.assertEqual(credits.snapshot()['status'], 'ok')

    def test_rejects_shared_files_symlinks_fifos_and_large_payloads(self):
        self.write_cache([self.good])
        unavailable = {'status': 'unavailable'}
        self.cache.chmod(0o640)
        self.assertEqual(credits.snapshot(), unavailable)
        self.cache.chmod(0o600)
        self.cache.parent.chmod(0o770)
        self.assertEqual(credits.snapshot(), unavailable)
        self.cache.parent.chmod(0o700)
        self.cache.write_bytes(b' ' * credits.MAX_BYTES + b'[]')
        self.assertEqual(credits.snapshot(), unavailable)
        target = self.cache.with_suffix('.target')
        self.cache.rename(target)
        self.cache.symlink_to(target)
        self.assertEqual(credits.snapshot(), unavailable)
        self.cache.unlink()
        os.mkfifo(self.cache, 0o600)
        self.assertEqual(credits.snapshot(), unavailable)

    def test_absence_does_not_require_safe_cache_directories(self):
        directory = self.cache.parent
        directory.chmod(0o770)
        self.assertEqual(credits.snapshot(), {'status': 'missing'})
        directory.rmdir()
        directory.write_text('fixture')
        self.assertEqual(credits.snapshot(), {'status': 'missing'})
        directory.unlink()
        elsewhere = self.home / 'elsewhere'
        elsewhere.mkdir(mode=0o700)
        directory.symlink_to(elsewhere, target_is_directory=True)
        self.assertEqual(credits.snapshot(), {'status': 'missing'})
        self.write_cache([self.good])
        self.assertEqual(credits.snapshot(), {'status': 'unavailable'})

    def test_rejects_malformed_rows_independently(self):
        unavailable = {'pool': 'claude-1', 'status': 'unavailable'}
        for edits in ({'remaining_cents': True}, {'remaining_cents': 10000}, {'total_cents': 100000001},
                      {'total_cents': 0, 'remaining_cents': 0}, {'expires_at': '2020-02-30'},
                      {'expires_at': '2020-02-29T12:00:00'}, {'observed_at': '2020-03-01T01:00:00.001+01:00'},
                      {'observed_at': '2020-03-01T00:00:00.000000001Z'}):
            with self.subTest(edits=edits):
                rows = [self.missing, {**self.good, 'reading': {**self.reading, **edits}}]
                self.assertEqual(credits.project(rows, self.now), [unavailable, self.missing])
        for bad in ({'pool': 'claude-1', 'status': 'ok'}, {**self.good, 'status': 'bogus'},
                    {**self.good, 'reading': None}):
            self.assertEqual(credits.project([bad], self.now), [unavailable])
            self.assertEqual(credits.project([bad, self.good], self.now), [self.good])
        with self.assertRaises(ValueError):
            credits.project([self.good] * 4, self.now)

    def test_missing_and_empty_are_distinct_from_entirely_malformed(self):
        self.assertEqual(credits.snapshot(), {'status': 'missing'})
        self.write_cache([])
        self.assertEqual(credits.snapshot(), {'status': 'ok', 'api_credits': []})
        for cache in ([None, {'pool': 'unknown', 'status': 'unavailable'}], None, {'pool': 'claude-1'}):
            self.write_cache(cache)
            self.assertEqual(credits.snapshot(), {'status': 'unavailable'})

    def test_selects_only_one_existing_active_host(self):
        with patch.object(credits, 'read_remote_cache') as ssh:
            for alias, hosts in (('other', [self.host]), ('-credit-source', [self.host]),
                                 ('credit-source', [self.host, self.host]),
                                 ('credit-source', [{**self.host, 'os': 'windows'}]),
                                 ('credit-source', [{**self.host, 'pending': True}])):
                with self.subTest(alias=alias, hosts=hosts), patch.object(credits, 'read_state', return_value={}):
                    self.configure(alias, hosts)
                    self.assertEqual(credits.snapshot(), {'status': 'unavailable'})
            ssh.assert_not_called()

    def test_ssh_uses_configured_options_and_filters_before_transfer(self):
        self.configure('credit-source', [self.host, {'name': 'Other', 'ssh': 'other'}])
        self.write_cache([self.missing, {**self.good, 'extra': '<ignored>'}])
        self.fake_ssh('Path.home().joinpath("ssh-args").write_text(json.dumps(sys.argv[1:]))\n'
                      'os.environ.pop("SSH_CONNECTION", None)\n'
                      'os.execv(sys.executable, [sys.executable, "-I", "-"])\n')
        wire = credits.read_remote_cache(self.host)
        self.assertEqual(json.loads(wire), {'status': 'ok', 'api_credits': [self.good, self.missing]})
        argv = json.loads((self.home / 'ssh-args').read_text())
        for option in ('StrictHostKeyChecking=yes', 'BatchMode=yes', 'ClearAllForwardings=yes', 'UpdateHostKeys=no',
                       'StdinNull=no', 'ForkAfterAuthentication=no', 'SessionType=default', 'Tunnel=no',
                       'AddKeysToAgent=no'):
            self.assertIn(option, argv[:argv.index('--')])
            self.assertEqual(argv[argv.index(option) - 1], '-o')
        self.assertEqual(argv[-13:], ['-p', '2233', '-l', 'reader', '-i', '~/.ssh/fixture-key', '-o', 'IdentitiesOnly=yes',
                       '--', 'credit-source', 'python3', '-I', '-'])
        self.assertEqual(credits.snapshot()['api_credits'], [self.good, self.missing])
        self.cache.chmod(0o644)
        self.assertEqual(credits.snapshot(), {'status': 'unavailable'})
        self.cache.unlink()
        self.assertEqual(credits.snapshot(), {'status': 'missing'})

    @unittest.skipUnless(shutil.which('ssh'), 'ssh is not installed')
    def test_ssh_overrides_inherited_settings(self):
        # Option: (opposite value in the profile, effective value in the output of ssh -G).
        options = {'RequestTTY': ('force', 'false'), 'BatchMode': ('no', 'yes'), 'ConnectTimeout': ('77', '3'),
                   'StrictHostKeyChecking': ('no', 'true'), 'UpdateHostKeys': ('yes', 'false'),
                   'ClearAllForwardings': ('no', 'yes'), 'ForwardAgent': ('yes', 'no'), 'ForwardX11': ('yes', 'no'),
                   'PermitLocalCommand': ('yes', 'no'), 'ControlMaster': ('yes', 'false'),
                   'ControlPath': ('/fixture/control', 'none'), 'RemoteCommand': ('false', 'none'),
                   'StdinNull': ('yes', 'no'), 'ForkAfterAuthentication': ('yes', 'no'),
                   'SessionType': ('none', 'default'), 'Tunnel': ('yes', 'false'), 'AddKeysToAgent': ('yes', 'false'),
                   'IdentitiesOnly': ('no', 'yes')}
        argv = credits.ssh_argv(self.host)
        passed = {value.split('=')[0] for flag, value in zip(argv, argv[1:]) if flag == '-o'}
        self.assertEqual(passed | {'RequestTTY'}, set(options))
        config = self.home / 'ssh-config'
        config.write_text('Host *\n' + ''.join(f'  {name} {value[0]}\n' for name, value in options.items()))

        def effective(*args):
            result = subprocess.run(['ssh', '-G', '-F', config, *args], capture_output=True, text=True, timeout=5)
            if result.returncode and 'Bad configuration option' in result.stderr:
                self.skipTest('ssh does not support these options')
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = dict(line.split(' ', 1) for line in result.stdout.splitlines() if ' ' in line)
            # ssh -G leaves out ControlPath and RemoteCommand when they are none.
            return {name: lines.get(name.lower(), 'none') for name in options}

        expected = {name: value[1] for name, value in options.items()}
        inherited = effective('credit-source')
        for name in options:
            self.assertNotEqual(inherited[name], expected[name], name)
        self.assertEqual(effective(*argv[1:]), expected)

    def test_remote_failure_does_not_read_the_local_cache(self):
        self.configure('credit-source', [self.host])
        self.write_cache([self.good])
        for output in (None, 'not json', json.dumps({'status': 'missing', 'api_credits': [self.good]})):
            with self.subTest(output=output):
                body = 'sys.exit(1)\n' if output is None else f'print({output!r})\n'
                self.fake_ssh(body)
                self.assertEqual(credits.snapshot(), {'status': 'unavailable'})

    def test_remote_output_and_runtime_are_bounded(self):
        self.configure('credit-source', [self.host])
        self.fake_ssh(f'os.write(1, b"x" * {credits.MAX_BYTES + 1})\n')
        failure = {'status': 'unavailable'}
        self.assertEqual(credits.snapshot(), failure)
        self.fake_ssh('os.write(1, b"[]")\ntime.sleep(10)\n')
        with patch.object(credits, 'SSH_TIMEOUT', 0.25):
            start = time.monotonic()
            self.assertEqual(credits.snapshot(), failure)
            self.assertLess(time.monotonic() - start, 3)

    def fake_ssh_with_child(self, leader, detach_stdout=False):
        close_stdout = '    os.close(1)\n' if detach_stdout else ''
        self.fake_ssh('pid = os.fork()\n'
                      'if pid == 0:\n'
                      + close_stdout +
                      '    time.sleep(10)\n'
                      '    os._exit(0)\n'
                      'Path.home().joinpath("ssh-child").write_text(str(pid))\n' + leader)

    def assert_ssh_child_stopped(self):
        pid = int((self.home / 'ssh-child').read_text())
        stat_file = Path(f'/proc/{pid}/stat')
        deadline = time.monotonic() + 1
        while True:
            try:
                if stat_file.read_text().rsplit(')', 1)[1].split()[0] == 'Z':
                    return
            except FileNotFoundError:
                return
            self.assertLess(time.monotonic(), deadline, 'SSH descendant is still running')
            time.sleep(0.01)

    def test_ssh_timeout_kills_descendant_holding_stdout_after_leader_exits(self):
        self.configure('credit-source', [self.host])
        self.fake_ssh_with_child('os._exit(0)\n')
        with subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(10)']) as peer:
            try:
                with patch.object(credits, 'SSH_TIMEOUT', 0.5):
                    start = time.monotonic()
                    self.assertEqual(credits.snapshot(), {'status': 'unavailable'})
                    self.assertLess(time.monotonic() - start, 3)
                self.assertIsNone(peer.poll())
                self.assert_ssh_child_stopped()
            finally:
                peer.terminate()

    def test_ssh_success_cleans_group_with_detached_stdout(self):
        self.configure('credit-source', [self.host])
        expected = {'status': 'ok', 'api_credits': [self.good]}
        self.fake_ssh_with_child(f'print({json.dumps(expected)!r})\n', detach_stdout=True)
        self.assertEqual(credits.snapshot(), expected)
        self.assert_ssh_child_stopped()

    def test_sigterm_during_ssh_launch_and_cleanup(self):
        self.configure('credit-source', [self.host])
        self.fake_ssh('time.sleep(10)\n')
        popen = subprocess.Popen
        killpg = os.killpg
        ssh = None

        def spawn(*args, **kwargs):
            nonlocal ssh
            ssh = popen(*args, **kwargs)
            # Deliver TERM after the child exists but before the reader can track it.
            signal.raise_signal(signal.SIGTERM)
            return ssh

        def kill_group(pid, sig):
            signal.raise_signal(signal.SIGTERM)
            killpg(pid, sig)

        previous_handler = signal.getsignal(signal.SIGTERM)
        try:
            with (patch('config_manager.CONFIG', self.config),
                  patch.object(subprocess, 'Popen', side_effect=spawn),
                  patch.object(os, 'killpg', side_effect=kill_group) as cleanup):
                with self.assertRaises(SystemExit) as stopped:
                    runpy.run_path(str(MAINFRAME / 'api_credits.py'), run_name='__main__')
            self.assertEqual(stopped.exception.code, 143)
            cleanup.assert_called_once_with(ssh.pid, signal.SIGKILL)
            self.assertEqual(ssh.returncode, -signal.SIGKILL)
            self.assertTrue(ssh.stdout.closed)
        finally:
            signal.signal(signal.SIGTERM, previous_handler)
            if ssh is not None and ssh.returncode is None:
                ssh.kill()
                ssh.stdout.close()
                ssh.wait(timeout=2)

    def test_sigterm_cleans_ssh_group(self):
        self.configure('credit-source', [self.host])
        self.fake_ssh_with_child('time.sleep(10)\n')
        with subprocess.Popen([sys.executable, MAINFRAME / 'api_credits.py']) as reader:
            try:
                child = self.home / 'ssh-child'
                deadline = time.monotonic() + 3
                while not child.exists() or not child.stat().st_size:
                    self.assertLess(time.monotonic(), deadline, 'SSH fixture did not start')
                    time.sleep(0.01)
            finally:
                reader.terminate()
                self.assertEqual(reader.wait(timeout=2), 143)
        self.assert_ssh_child_stopped()
