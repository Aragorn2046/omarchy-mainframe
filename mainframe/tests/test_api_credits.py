import datetime
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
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
        self.enterContext(patch.dict(os.environ, {'HOME': str(self.home)}))
        self.now = datetime.datetime(2020, 3, 1, tzinfo=datetime.timezone.utc)
        self.reading = {'remaining_cents': 5102, 'total_cents': 9999,
                        'expires_at': '2020-02-29', 'observed_at': '2020-02-29T11:00:00-03:00'}
        self.good = {'pool': 'claude-1', 'status': 'ok', 'reading': self.reading}
        self.missing = {'pool': 'openai-1', 'status': 'sign_in_needed'}

    def write_cache(self, rows):
        self.cache.write_text(json.dumps(rows))
        self.cache.chmod(0o600)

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
