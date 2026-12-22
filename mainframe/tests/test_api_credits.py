import datetime
import json
import os
from pathlib import Path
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
        self.cache.parent.mkdir(parents=True)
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
        self.assertEqual(credits.snapshot(), {'source': 'local', 'status': 'missing'})
        self.write_cache([self.missing, {**self.good, 'extra': '<ignored>'}])
        result = subprocess.run([sys.executable, MAINFRAME / 'api_credits.py'], capture_output=True, check=True, timeout=5)
        self.assertEqual(json.loads(result.stdout), {'source': 'local', 'status': 'ok', 'api_credits': [self.good, self.missing]})
        self.assertEqual(result.stderr, b'')
        self.cache.chmod(0o400)
        self.assertEqual(credits.snapshot()['status'], 'ok')

    def test_rejects_shared_files_symlinks_fifos_and_large_payloads(self):
        self.write_cache([self.good])
        bad = {'source': 'local', 'status': 'unavailable'}
        invalid = {'source': 'invalid', 'status': 'unavailable'}
        self.cache.chmod(0o640)
        self.assertEqual(credits.snapshot(), invalid)
        self.cache.chmod(0o600)
        self.cache.parent.chmod(0o770)
        self.assertEqual(credits.snapshot(), invalid)
        self.cache.parent.chmod(0o700)
        self.cache.write_bytes(b' ' * credits.MAX_BYTES + b'[]')
        self.assertEqual(credits.snapshot(), invalid)
        target = self.cache.with_suffix('.target')
        self.cache.rename(target)
        self.cache.symlink_to(target)
        self.assertEqual(credits.snapshot(), bad)
        self.cache.unlink()
        os.mkfifo(self.cache, 0o600)
        self.assertEqual(credits.snapshot(), invalid)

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
        self.assertEqual(credits.snapshot(), {'source': 'local', 'status': 'missing'})
        self.write_cache([])
        self.assertEqual(credits.snapshot(), {'source': 'local', 'status': 'ok', 'api_credits': []})
        for cache in ([None, {'pool': 'unknown', 'status': 'unavailable'}], None, {'pool': 'claude-1'}):
            self.write_cache(cache)
            self.assertEqual(credits.snapshot(), {'source': 'invalid', 'status': 'unavailable'})

    def test_selects_only_one_existing_active_host(self):
        with patch.object(credits, 'read_remote_cache') as ssh:
            for alias, hosts in (('other', [self.host]), ('-credit-source', [self.host]),
                                 ('credit-source', [self.host, self.host]),
                                 ('credit-source', [{**self.host, 'os': 'windows'}]),
                                 ('credit-source', [{**self.host, 'pending': True}])):
                with self.subTest(alias=alias, hosts=hosts), patch.object(credits, 'read_state', return_value={}):
                    self.configure(alias, hosts)
                    self.assertEqual(credits.snapshot(), {'source': 'invalid', 'status': 'unavailable'})
            ssh.assert_not_called()

    def test_ssh_uses_configured_options_and_filters_before_transfer(self):
        self.configure('credit-source', [self.host, {'name': 'Other', 'ssh': 'other'}])
        self.write_cache([self.missing, {**self.good, 'extra': '<ignored>'}])
        self.fake_ssh('Path.home().joinpath("ssh-args").write_text(json.dumps(sys.argv[1:]))\n'
                      'os.environ["SSH_CONNECTION"] = "192.0.2.1 12345 192.0.2.2 2233"\n'
                      'os.execv(sys.executable, [sys.executable, "-I", "-"])\n')
        wire = credits.read_remote_cache(self.host)
        self.assertEqual(json.loads(wire)['api_credits'], [self.good, self.missing])
        self.assertNotIn(b'192.0.2.', wire)
        argv = json.loads((self.home / 'ssh-args').read_text())
        for option in ('StrictHostKeyChecking=yes', 'BatchMode=yes', 'ClearAllForwardings=yes', 'UpdateHostKeys=no'):
            self.assertIn(option, argv)
        self.assertEqual(argv[-13:], ['-p', '2233', '-l', 'reader', '-i', '~/.ssh/fixture-key', '-o', 'IdentitiesOnly=yes',
                       '--', 'credit-source', 'python3', '-I', '-'])
        self.assertEqual(credits.snapshot()['api_credits'], [self.good, self.missing])
        self.cache.chmod(0o644)
        self.assertEqual(credits.snapshot(), {'source': 'invalid', 'status': 'unavailable'})

    def test_ssh_source_tracks_the_connected_endpoint_and_requires_proof(self):
        self.configure('credit-source', [self.host])
        self.write_cache([self.good])
        self.fake_ssh('os.environ["SSH_CONNECTION"] = Path.home().joinpath("endpoint").read_text()\n'
                      'os.execv(sys.executable, [sys.executable, "-I", "-"])\n')
        endpoint = self.home / 'endpoint'
        endpoint.write_text('192.0.2.1 12345 192.0.2.2 2233')
        first = credits.snapshot()
        self.assertRegex(first['source'], r'^ssh:[0-9a-f]{64}$')
        endpoint.write_text('192.0.2.1 54321 192.0.2.2 2233')
        self.assertEqual(credits.snapshot(), first)
        endpoint.write_text('192.0.2.1 54321 192.0.2.3 2233')
        second = credits.snapshot()
        self.assertNotEqual(second['source'], first['source'])
        self.cache.unlink()
        self.assertEqual(credits.snapshot(), {'source': second['source'], 'status': 'missing'})
        endpoint.write_text('')
        self.assertEqual(credits.snapshot(), {'source': 'invalid', 'status': 'unavailable'})

    def test_remote_output_and_runtime_are_bounded(self):
        self.configure('credit-source', [self.host])
        self.fake_ssh(f'os.write(1, b"x" * {credits.MAX_BYTES + 1})\n')
        failure = {'source': 'invalid', 'status': 'unavailable'}
        self.assertEqual(credits.snapshot(), failure)
        self.fake_ssh('os.write(1, b"[]")\ntime.sleep(10)\n')
        with patch.object(credits, 'SSH_TIMEOUT', 0.25):
            start = time.monotonic()
            self.assertEqual(credits.snapshot(), failure)
            self.assertLess(time.monotonic() - start, 3)

    def test_ssh_timeout_kills_descendant_holding_stdout_after_leader_exits(self):
        self.configure('credit-source', [self.host])
        self.fake_ssh('pid = os.fork()\n'
                      'if pid == 0:\n'
                      '    time.sleep(10)\n'
                      '    os._exit(0)\n'
                      'Path.home().joinpath("ssh-child").write_text(str(pid))\n'
                      'os._exit(0)\n')
        with subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(10)']) as peer:
            try:
                with patch.object(credits, 'SSH_TIMEOUT', 0.5):
                    start = time.monotonic()
                    self.assertEqual(credits.snapshot(), {'source': 'invalid', 'status': 'unavailable'})
                    self.assertLess(time.monotonic() - start, 3)
                self.assertIsNone(peer.poll())
                pid = int((self.home / 'ssh-child').read_text())
                stat_file = Path(f'/proc/{pid}/stat')
                deadline = time.monotonic() + 1
                while True:
                    try:
                        if stat_file.read_text().rsplit(')', 1)[1].split()[0] == 'Z':
                            break
                    except FileNotFoundError:
                        break
                    self.assertLess(time.monotonic(), deadline, 'SSH descendant is still running')
                    time.sleep(0.01)
            finally:
                peer.terminate()
