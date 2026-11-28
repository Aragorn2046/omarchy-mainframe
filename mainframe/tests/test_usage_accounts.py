import datetime
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('account_collector', Path(__file__).resolve().parents[1] / 'collect.py')
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)


class AccountScanTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.cache = self.home / 'cache'
        self.now = datetime.datetime.now(datetime.timezone.utc).replace(minute=45, second=0, microsecond=0)
        self.env = patch.dict(os.environ, {'HOME': str(self.home)}, clear=True)
        self.env.start()
        self.addCleanup(self.env.stop)

    def path(self, name):
        path = self.home / name
        path.parent.mkdir(parents=True, exist_ok=True)
        return path

    def stamp(self, minutes):
        return (self.now + datetime.timedelta(minutes=minutes)).isoformat().replace('+00:00', 'Z')

    def line(self, ident, session, minutes, count=10):
        return {'type': 'assistant', 'sessionId': session, 'timestamp': self.stamp(minutes),
                'message': {'id': ident, 'model': 'test', 'usage': {'input_tokens': count}}}

    def write(self, path, rows):
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows))

    def identity(self, directory, value):
        self.path(directory + '/.claude.json').write_text(json.dumps({'oauthAccount': {'accountUuid': value}}))

    def event(self, session, minutes, account=None, provider='claude'):
        result = {'v': 1, 'ts': self.stamp(minutes), 'event': 'start', 'provider': provider, 'session_id': session}
        if account is not None: result['account_id'] = account
        return result

    def log(self, rows):
        path = self.path('.local/state/mainframe/account-log.jsonl')
        self.write(path, rows)
        path.chmod(0o600)
        return path

    def scan(self):
        return c.usage_scan(self.home, str(self.cache), now=self.now)

    def key(self, value):
        return c._usage_account_key('claude', 'id', value)

    def total(self, result, key):
        return sum(counts.get('input', 0) for accounts in result['accounts'].values() for name, counts in accounts.items() if name == key)

    def test_shared_folder_switch_and_unknown(self):
        self.identity('.claude', 'first-private-uuid')
        self.identity('.claude-accounts/a', 'second-private-uuid')
        path = self.path('.claude/projects/a.jsonl')
        (self.home / '.claude-accounts/a/projects').symlink_to(path.parent, target_is_directory=True)
        self.write(path, [self.line('one', 'private-session', -40), self.line('two', 'private-session', -20), self.line('three', 'private-session', -5)])
        self.log([self.event('private-session', -25, 'first-private-uuid'), self.event('private-session', -5, 'second-private-uuid')])
        result = self.scan()
        self.assertEqual([self.total(result, key) for key in ('claude:unknown', self.key('first-private-uuid'), self.key('second-private-uuid'))], [10, 10, 10])
        output = json.dumps(result)
        for secret in ('first-private-uuid', 'second-private-uuid', 'private-session', str(self.home)):
            self.assertNotIn(secret, output)

    def test_separate_folders_override_and_late_evidence(self):
        self.identity('.claude', 'a')
        self.identity('.claude-accounts/b', 'b')
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('a', 's', -20), self.line('b', 's', -5)])
        self.write(self.path('.claude-accounts/b/projects/b.jsonl'), [self.line('c', 't', -5)])
        self.log([self.event('s', -10, 'c')])
        result = self.scan()
        self.assertEqual([self.total(result, self.key(k)) for k in ('a', 'b', 'c')], [10, 10, 10])
        self.assertEqual(result['accounts_meta']['log'], 'ok')

    def test_late_log_without_transcript_change(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('x', 's', -5)])
        before = self.scan()
        self.assertEqual(self.total(before, 'claude:unknown'), 10)
        self.log([self.event('s', -10, 'a')])
        after = self.scan()
        self.assertEqual(self.total(after, self.key('a')), 10)
        self.assertEqual(before['days'], after['days'])

    def test_dedupe_codex_and_totals(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('same', 's', -5)])
        self.write(self.path('.claude/projects/b.jsonl'), [self.line('same', 's', -5)])
        codex = [{'type': 'session_meta', 'payload': {'id': 'codex-session'}},
                 {'type': 'event_msg', 'timestamp': self.stamp(-5), 'payload': {'type': 'token_count', 'info': {'total_token_usage': {'input_tokens': 17, 'cached_input_tokens': 4}}}}]
        self.write(self.path('.codex/sessions/a.jsonl'), codex)
        result = self.scan()
        expected = {}
        for bucket, models in result['days'].items():
            for model, counts in models.items():
                for field, value in counts.items(): expected[(bucket[:13], model.split('/')[0], field)] = expected.get((bucket[:13], model.split('/')[0], field), 0) + value
        actual = {}
        for hour, accounts in result['accounts'].items():
            for key, counts in accounts.items():
                for field, value in counts.items(): actual[(hour, key.split(':')[0], field)] = actual.get((hour, key.split(':')[0], field), 0) + value
        self.assertEqual({k:v for k,v in expected.items() if v}, actual)
        self.assertIn(c._usage_account_key('codex', 'dir', '~/.codex'), next(iter(result['accounts'].values())))

    def test_log_hardening_unknown_and_conflicts(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('a', 's', -35), self.line('b', 's', -20), self.line('c', 's', -5)])
        path = self.log([self.event('s', -40, 'a'), self.event('s', -25), self.event('s', -10, 'a'), self.event('s', -10, 'b')])
        with path.open('a') as out: out.write('x' * 5000 + '\n{bad json}\n')
        result = self.scan()
        self.assertEqual(result['accounts_meta']['log_events'], 4)
        self.assertEqual(self.total(result, self.key('a')), 10)
        self.assertEqual(self.total(result, 'claude:unknown'), 20)
        path.chmod(0o666)
        self.assertEqual(self.scan()['accounts_meta']['log'], 'unsafe')
        path.unlink()
        path.symlink_to(self.path('target'))
        self.assertIn(self.scan()['accounts_meta']['log'], ('unsafe', 'absent'))
        override = self.path('override.jsonl')
        self.write(override, [self.event('s', -50, 'a')])
        override.chmod(0o600)
        with patch.dict(os.environ, {'MAINFRAME_ACCOUNT_LOG': str(override)}):
            self.assertEqual(self.scan()['accounts_meta']['log_events'], 1)

    def test_rotated_log_unknown_overrides_folder_and_recovers(self):
        self.identity('.claude', 'folder')
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('a', 's', -35), self.line('b', 's', -20), self.line('c', 's', -5)])
        path = self.log([self.event('s', -25), self.event('s', -10, 'later')])
        rotated = Path(str(path) + '.1')
        self.write(rotated, [self.event('s', -40, 'first')])
        rotated.chmod(0o600)
        result = self.scan()
        self.assertEqual(result['accounts_meta']['log_events'], 3)
        self.assertEqual(self.total(result, self.key('first')), 10)
        self.assertEqual(self.total(result, 'claude:unknown'), 10)
        self.assertEqual(self.total(result, self.key('later')), 10)
        self.assertEqual(self.total(result, self.key('folder')), 0)

    def test_migration_invalid_index_and_cap(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('a', 's', -5), self.line('b', 't', -5)])
        with patch.object(c, '_USAGE_ACCOUNT_LIMIT', 1): result = self.scan()
        self.assertTrue(result['accounts_meta']['truncated'])
        self.assertEqual(self.total(result, 'claude:unknown'), 20)
        path = self.cache / 'usage-index-v9.json'
        for change in ('old', 'invalid'):
            index = json.loads(path.read_text())
            if change == 'old': index['version'] = 8
            else: index['acct'] = {'bad': []}
            path.write_text(json.dumps(index))
            result = self.scan()
            self.assertEqual(self.total(result, 'claude:unknown'), 20)
            self.assertEqual(json.loads(path.read_text())['version'], 9)

    def owner(self, account, session='s'):
        return {'type': 'session-owner', 'accountUuid': account, 'sessionId': session}

    def test_positional_owner_incremental_switch_and_disagreement(self):
        path = self.path('.claude/projects/a.jsonl')
        self.log([self.event('s', -40, 'log')])
        self.write(path, [self.owner('first'), self.line('a', 's', -30)])
        before = self.scan()
        self.assertEqual(self.total(before, self.key('first')), 10)
        with path.open('a') as out:
            for row in [self.line('b', 's', -20), self.owner('second'), self.line('c', 's', -10)]:
                out.write(json.dumps(row) + '\n')
        result = self.scan()
        self.assertEqual(self.total(result, self.key('first')), 20)
        self.assertEqual(self.total(result, self.key('second')), 10)
        self.assertEqual(result['accounts_meta']['sources']['owner'], 30)
        self.assertEqual(result['accounts_meta']['disagreements'], 30)
        self.assertEqual(self.scan()['accounts_meta']['sources']['owner'], 30)
        index = json.loads((self.cache / 'usage-index-v9.json').read_text())
        self.assertEqual(index['files'][str(path)]['owner'], self.key('second'))
        self.assertEqual(len(index['owner_spans']['claude|s']), 2)

    def test_owner_pending_and_subagent_span(self):
        path = self.path('.claude/projects/p/s.jsonl')
        self.write(path, [self.owner('a')])
        self.scan()
        with path.open('a') as out:
            out.write('{"type":"user","time\\u0073tamp":' + json.dumps(self.stamp(-20)) + '}\n')
        self.write(self.path('.claude/projects/p/s/subagents/agent-a.jsonl'), [self.line('sub', 's', -10)])
        result = self.scan()
        self.assertEqual(self.total(result, self.key('a')), 10)
        self.assertEqual(result['accounts_meta']['sources']['span'], 10)

    def test_late_evidence_uses_token_bounds(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.line('a', 's', -44), self.line('b', 's', -34), self.line('c', 'other', -30)])
        before = self.scan()
        self.log([self.event('s', -35, 'a'), self.event('other', -35, 'a')])
        result = self.scan()
        self.assertEqual(self.total(result, 'claude:unknown'), 20)
        self.assertEqual(self.total(result, self.key('a')), 10)
        self.assertEqual(before['days'], result['days'])

    def test_late_evidence_preserves_fractional_token_time(self):
        row = self.line('a', 's', -5)
        row['timestamp'] = row['timestamp'].replace('Z', '.800000Z')
        self.write(self.path('.claude/projects/a.jsonl'), [row])
        self.scan()
        event = self.event('s', -5, 'a')
        event['ts'] = event['ts'].replace('Z', '.36Z')
        self.log([event])
        self.assertEqual(self.total(self.scan(), self.key('a')), 10)

    def test_exclusive_real_config_folders(self):
        self.identity('.claude', 'a')
        self.identity('.claude-accounts/b', 'a')
        transcript = self.path('.claude/projects/a.jsonl')
        self.write(transcript, [self.line('a', 's', -5)])
        (self.home / '.claude-accounts/b/projects').symlink_to(transcript.parent, target_is_directory=True)
        self.assertEqual(self.total(self.scan(), 'claude:unknown'), 10)
        other = self.path('.claude-accounts/b/projects')
        other.unlink()
        (self.home / '.claude-accounts/b/.claude.json').unlink()
        (self.home / '.claude-accounts/b').rmdir()
        (self.home / '.claude-accounts/b').symlink_to(self.home / '.claude', target_is_directory=True)
        # Rebuild the index because existing segments preserve their original folder evidence.
        (self.cache / 'usage-index-v9.json').unlink()
        self.assertEqual(self.total(self.scan(), self.key('a')), 10)

    def test_fractional_log_timestamps_and_separate_v8_index(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.line('a', 's', -5)])
        self.cache.mkdir()
        old = self.cache / 'usage-index.json'
        old.write_text('{"version":8,"sentinel":true}')
        events = [self.event('s', -10, 'a'), self.event('other', -10, 'b')]
        events[0]['ts'] = events[0]['ts'].replace('Z', '.36Z')
        events[1]['ts'] = events[1]['ts'].replace('Z', '.1Z')
        self.log(events)
        result = self.scan()
        self.assertEqual(result['accounts_meta']['log_events'], 2)
        self.assertEqual(self.total(result, self.key('a')), 10)
        self.assertEqual(old.read_text(), '{"version":8,"sentinel":true}')

    def test_lock_open_failures_fall_back_and_write_failure_is_partial(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('a', 's', -5)])
        self.cache.mkdir()
        (self.cache / 'usage-index-v9.lock').symlink_to(self.home / 'elsewhere')
        self.assertEqual(self.total(self.scan(), 'claude:unknown'), 10)
        original_open = c.os.open
        def denied(path, flags, *args, **kwargs):
            if str(path).endswith('usage-index-v9.lock'): raise PermissionError('read only')
            return original_open(path, flags, *args, **kwargs)
        with patch.object(c.os, 'open', side_effect=denied), patch.object(c, '_usage_write', side_effect=PermissionError('read only')):
            with self.path('.claude/projects/a.jsonl').open('a') as out:
                out.write(json.dumps(self.line('b', 's', -4)) + '\n')
            result = self.scan()
        self.assertEqual(self.total(result, 'claude:unknown'), 20)
        self.assertTrue(result['partial'])
        self.assertEqual(result['reason'], 'index write failed')

    def test_collapse_is_bounded_and_truncation_recovers(self):
        rows = [self.line(str(n), 's' + str(n), -5) for n in range(10)]
        self.write(self.path('.claude/projects/a.jsonl'), rows)
        with patch.object(c, '_USAGE_ACCOUNT_LIMIT', 2):
            result = self.scan()
            self.assertTrue(result['accounts_meta']['truncated'])
            index = json.loads((self.cache / 'usage-index-v9.json').read_text())
            segments = next(iter(index['acct'].values()))
            self.assertLessEqual(len(segments), 3)
            self.assertEqual(self.total(result, 'claude:unknown'), 100)
        self.assertFalse(self.scan()['accounts_meta']['truncated'])

    def test_max_segments_with_long_session_ids_fit_index(self):
        bucket = self.now.strftime('%Y-%m-%dT%H')
        record = {'fields': {'input': 1}, 'min_ts': 1, 'max_ts': 1, 'min_us': 0, 'max_us': 0}
        segments = {f"claude|{n:0128d}|claude:id:0123456789abcdef|claude:id:0123456789abcdef": record
                    for n in range(c._USAGE_ACCOUNT_LIMIT)}
        index = c._usage_empty()
        index['acct'][bucket] = segments
        self.assertLess(len(json.dumps(index, separators=(',', ':')).encode()), c._USAGE_INDEX_LIMIT)

    def test_invalid_owner_spans_discard_index(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.owner('a'), self.line('a', 's', -5)])
        self.scan()
        path = self.cache / 'usage-index-v9.json'
        index = json.loads(path.read_text())
        index['owner_spans'] = {'claude|s': [[1, 'raw-account']]}
        path.write_text(json.dumps(index))
        self.assertEqual(self.total(self.scan(), self.key('a')), 10)
        self.assertNotIn('raw-account', path.read_text())

    def test_lock_busy_does_not_write(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('a', 's', -5)])
        before = self.scan()
        index = self.cache / 'usage-index-v9.json'
        data = index.read_bytes()
        with (self.cache / 'usage-index-v9.lock').open('r+') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with patch.object(c.time, 'monotonic', side_effect=[0, 61]): result = self.scan()
        self.assertTrue(result['partial'])
        self.assertEqual(result['reason'], 'index busy')
        self.assertEqual(result['days'], before['days'])
        self.assertEqual(index.read_bytes(), data)


if __name__ == '__main__':
    unittest.main()
