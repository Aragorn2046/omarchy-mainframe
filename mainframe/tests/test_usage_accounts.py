import datetime
import errno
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
        clock = patch.object(c.time, 'time', return_value=(self.now + datetime.timedelta(hours=2)).timestamp())
        clock.start()
        self.addCleanup(clock.stop)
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
        self.assertEqual([self.total(result, self.key(k)) for k in ('a', 'b', 'c')], [0, 0, 10])
        self.assertEqual(self.total(result, 'claude:unknown'), 20)
        self.assertEqual(result['accounts_meta']['log'], 'ok')

    def test_late_log_without_transcript_change(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('x', 's', -5)])
        before = self.scan()
        self.assertEqual(self.total(before, 'claude:unknown'), 10)
        self.log([self.event('s', -10, 'a')])
        after = self.scan()
        self.assertEqual(self.total(after, 'claude:unknown'), 10)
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
        target = self.path('target')
        target.touch()
        path.symlink_to(target)
        self.assertEqual(self.scan()['accounts_meta']['log'], 'unsafe')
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

    def owner(self, account, session='s'):
        return {'type': 'session-owner', 'accountUuid': account, 'sessionId': session}

    def test_positional_owner_incremental_switch_and_disagreement(self):
        path = self.path('.claude/projects/a.jsonl')
        self.log([self.event('s', -40, 'first'), self.event('s', -15, 'log')])
        self.write(path, [self.owner('first'), self.line('a', 's', -30)])
        before = self.scan()
        self.assertEqual(self.total(before, self.key('first')), 10)
        with path.open('a') as out:
            for row in [self.line('b', 's', -20), self.owner('second'), self.line('c', 's', -10)]:
                out.write(json.dumps(row) + '\n')
        result = self.scan()
        self.assertEqual(self.total(result, self.key('first')), 20)
        self.assertEqual(self.total(result, self.key('log')), 10)
        self.assertEqual(result['accounts_meta']['sources_at_scan']['log'], 30)
        self.assertEqual(result['accounts_meta']['disagreements'], 10)
        self.assertEqual(self.scan()['accounts_meta']['sources_at_scan']['log'], 30)
        index = json.loads((self.cache / 'usage-index-v9.json').read_text())
        self.assertEqual(index['files'][str(path)]['owner'], self.key('second'))
        self.assertEqual(len(index['owner_spans']['claude|s']['spans']), 2)

    def test_owner_pending_and_subagent_span(self):
        path = self.path('.claude/projects/p/s.jsonl')
        self.write(path, [self.owner('a')])
        self.scan()
        with path.open('a') as out:
            out.write('{"type":"user","time\\u0073tamp":' + json.dumps(self.stamp(-20)) + '}\n')
        self.write(self.path('.claude/projects/p/s/subagents/agent-a.jsonl'), [self.line('sub', 's', -10)])
        result = self.scan()
        self.assertEqual(self.total(result, self.key('a')), 10)
        self.assertEqual(result['accounts_meta']['sources_at_scan']['span'], 10)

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
        self.assertEqual(self.total(self.scan(), 'claude:unknown'), 10)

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

    def test_lock_failures_are_read_only(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.line('a', 's', -5)])
        before = self.scan()
        index = self.cache / 'usage-index-v9.json'
        original = index.read_bytes()
        with path.open('a') as out: out.write(json.dumps(self.line('b', 's', -4)) + '\n')
        lock = self.cache / 'usage-index-v9.lock'
        lock.unlink()
        lock.symlink_to(self.home / 'elsewhere')
        result = self.scan()
        self.assertEqual(result['days'][self.stamp(-5)[:13] + ':30']['claude/test']['input'], 20)
        self.assertTrue(result['partial'])
        self.assertEqual(result['reason'], 'lock unavailable')
        self.assertEqual(index.read_bytes(), original)
        lock.unlink()
        lock.mkdir()
        result = self.scan()
        self.assertEqual(result['reason'], 'lock unavailable')
        self.assertEqual(index.read_bytes(), original)
        lock.rmdir()
        for error in (OSError('failure'), RuntimeError('failure')):
            with patch.object(c.fcntl, 'flock', side_effect=error):
                result = self.scan()
            self.assertEqual(result['reason'], 'lock unavailable')
            self.assertEqual(sum(v['claude/test']['input'] for v in result['days'].values()), 20)
            self.assertEqual(index.read_bytes(), original)
        lock.unlink()
        os.mkfifo(lock)
        self.assertEqual(self.scan()['reason'], 'lock unavailable')
        self.assertEqual(index.read_bytes(), original)

    def test_reconcile_missing_and_inflated_account_data(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.owner('a'), self.line('a', 's', -5)])
        self.scan()
        path = self.cache / 'usage-index-v9.json'
        original = json.loads(path.read_text())
        missing = json.loads(json.dumps(original))
        missing['acct'] = {}
        path.write_text(json.dumps(missing))
        result = self.scan()
        self.assertEqual(self.total(result, 'claude:unknown'), 10)
        self.assertEqual(result['accounts_meta']['reconciled'], 10)
        inflated = json.loads(json.dumps(original))
        next(iter(next(iter(inflated['acct'].values())).values()))['input'] = 100
        path.write_text(json.dumps(inflated))
        result = self.scan()
        self.assertEqual(self.total(result, 'claude:unknown'), 10)
        self.assertEqual(self.total(result, self.key('a')), 0)
        self.assertGreater(result['accounts_meta']['reconciled'], 0)

    def test_folder_identity_observation_and_reset(self):
        self.identity('.claude-accounts/b', 'first')
        path = self.path('.claude-accounts/b/projects/b.jsonl')
        self.write(path, [self.line('history', 's', -5)])
        first = self.scan()
        self.assertEqual(self.total(first, 'claude:unknown'), 10)
        index = json.loads((self.cache / 'usage-index-v9.json').read_text())
        self.assertEqual(len(index['folder_seen']), 1)
        self.assertNotIn(str(path.parent), json.dumps(index['folder_seen']))
        with path.open('a') as out: out.write(json.dumps(self.line('new', 's', 1)) + '\n')
        self.now += datetime.timedelta(minutes=2)
        self.assertEqual(self.total(self.scan(), self.key('first')), 10)
        self.identity('.claude-accounts/b', 'second')
        with path.open('a') as out: out.write(json.dumps(self.line('before-reset', 's', -1)) + '\n')
        changed = self.scan()
        self.assertEqual(self.total(changed, self.key('second')), 0)
        self.assertEqual(self.total(changed, 'claude:unknown'), 20)
        with path.open('a') as out: out.write(json.dumps(self.line('after-reset', 's', 1)) + '\n')
        self.now += datetime.timedelta(minutes=2)
        self.assertEqual(self.total(self.scan(), self.key('second')), 10)

    def test_positional_owner_requires_matching_session(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.owner('a', 's'), self.line('other', 'other', -5)])
        result = self.scan()
        self.assertEqual(self.total(result, 'claude:unknown'), 10)
        self.assertEqual(result['accounts_meta']['sources_at_scan']['owner'], 0)

    def test_interleaved_positional_owners_survive_incremental_scan(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.owner('a', 's'), self.owner('b', 'other')])
        self.scan()
        with path.open('a') as out:
            out.write(json.dumps(self.line('a', 's', -5)) + '\n')
        result = self.scan()
        self.assertEqual(self.total(result, self.key('a')), 10)
        self.assertEqual(result['accounts_meta']['sources_at_scan']['owner'], 10)

    def test_non_id_log_disagreement_not_counted(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.owner('a'), self.line('a', 's', -5)])
        event = self.event('s', -10)
        event['account'] = 'some label'
        self.log([event])
        self.assertEqual(self.scan()['accounts_meta']['disagreements'], 0)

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
            with patch.object(c, '_USAGE_LOCK_WAIT', 0): result = self.scan()
        self.assertTrue(result['partial'])
        self.assertEqual(result['reason'], 'index busy')
        self.assertEqual(result['days'], before['days'])
        self.assertEqual(index.read_bytes(), data)

    def test_positional_owner_without_log_and_final_attribution(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.owner('a'), self.line('one', 's', -20),
                          self.owner('b'), self.line('two', 's', -10)])
        before = self.scan()
        self.assertEqual(self.total(before, self.key('a')), 10)
        self.assertEqual(self.total(before, self.key('b')), 10)
        self.log([self.event('s', -30, 'c')])
        self.assertEqual(self.scan()['accounts'], before['accounts'])

    def test_log_unknown_and_conflict_override_owner(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.owner('a'),
            self.line('a', 's', -35), self.line('b', 's', -20), self.line('c', 's', -5)])
        self.log([self.event('s', -40, 'a'), self.event('s', -25),
                  self.event('s', -10, 'a'), self.event('s', -10, 'b')])
        result = self.scan()
        self.assertEqual(self.total(result, self.key('a')), 10)
        self.assertEqual(self.total(result, 'claude:unknown'), 20)
        self.assertEqual(result['accounts_meta']['sources_at_scan']['log'], 30)

    def test_undiscovered_claude_alias_disables_folder(self):
        self.identity('.claude', 'a')
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [])
        self.path('.claude-work/projects').symlink_to(path.parent, target_is_directory=True)
        self.scan()
        self.now += datetime.timedelta(minutes=1)
        self.write(path, [self.line('a', 's', 0)])
        self.assertEqual(self.total(self.scan(), 'claude:unknown'), 10)

    def test_shared_codex_sessions_disables_folder(self):
        path = self.path('.codex/sessions/a.jsonl')
        self.write(path, [{'type': 'session_meta', 'payload': {'id': 's'}},
            {'type': 'event_msg', 'timestamp': self.stamp(-5), 'payload': {'type': 'token_count',
             'info': {'total_token_usage': {'input_tokens': 10}}}}])
        alias = self.path('other-codex/sessions')
        alias.symlink_to(path.parent, target_is_directory=True)
        with patch.dict(os.environ, {'CODEX_HOME': str(alias.parent)}): result = self.scan()
        self.assertEqual(self.total(result, 'codex:unknown'), 10)

    def test_identity_failure_preserves_first_observation(self):
        self.identity('.claude', 'a')
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [])
        self.scan()
        index_path = self.cache / 'usage-index-v9.json'
        original = json.loads(index_path.read_text())['folder_seen']
        identity = self.home / '.claude/.claude.json'
        identity.write_text('{invalid')
        self.now += datetime.timedelta(minutes=1)
        self.scan()
        self.assertEqual(json.loads(index_path.read_text())['folder_seen'], original)
        self.identity('.claude', 'a')
        self.write(path, [self.line('a', 's', 0)])
        self.assertEqual(self.total(self.scan(), self.key('a')), 10)

    def test_enolck_saves_progress_across_scans(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [])
        for number in range(3):
            with path.open('a') as out:
                out.write(json.dumps(self.line(str(number), 's', -5, 10)) + '\n')
            with patch.object(c.fcntl, 'flock', side_effect=OSError(errno.ENOLCK, 'no locks')):
                result = self.scan()
            self.assertFalse(result['partial'])
            self.assertEqual(result['reason'], 'lock unsupported')
            self.assertEqual(self.total(result, 'claude:unknown'), (number + 1) * 10)
            self.assertTrue((self.cache / 'usage-index-v9.json').exists())

    def test_snapshot_defers_new_log_and_usage_until_next_scan(self):
        for provider in ('claude', 'codex'):
            with self.subTest(provider=provider):
                self.cache = self.home / ('cache-' + provider)
                path = self.path(('.claude/projects/' if provider == 'claude' else '.codex/sessions/') + 'snapshot.jsonl')
                if provider == 'claude':
                    old, new = self.line('old', 's', -10), self.line('new', 's', -1)
                else:
                    old = {'type': 'event_msg', 'timestamp': self.stamp(-10), 'payload': {'type': 'token_count', 'info': {'total_token_usage': {'input_tokens': 10}}}}
                    new = {'type': 'event_msg', 'timestamp': self.stamp(-1), 'payload': {'type': 'token_count', 'info': {'total_token_usage': {'input_tokens': 20}}}}
                initial = [old] if provider == 'claude' else [{'type': 'session_meta', 'payload': {'id': 's'}}, old]
                self.write(path, initial)
                log = self.log([self.event('s', -20, 'a', provider)])
                read_log = c._usage_account_log
                def inject(home):
                    result = read_log(home)
                    with log.open('a') as out: out.write(json.dumps(self.event('s', -2, 'b', provider)) + '\n')
                    with path.open('a') as out: out.write(json.dumps(new) + '\n')
                    return result
                with patch.object(c.time, 'time', return_value=(self.now - datetime.timedelta(minutes=3)).timestamp()), patch.object(c, '_usage_account_log', side_effect=inject):
                    first = self.scan()
                key = lambda account: c._usage_account_key(provider, 'id', account)
                self.assertEqual(self.total(first, key('a')), 10)
                self.assertEqual(self.total(first, key('b')), 0)
                index = json.loads((self.cache / 'usage-index-v9.json').read_text())
                self.assertEqual(index['files'][str(path)]['offset'], len(''.join(json.dumps(row) + '\n' for row in initial).encode()))
                with patch.object(c.time, 'time', return_value=self.now.timestamp()):
                    second = self.scan()
                self.assertEqual(self.total(second, key('a')), 10)
                self.assertEqual(self.total(second, key('b')), 10)
                for result, expected in ((first, 10), (second, 20)):
                    self.assertEqual(sum(counts.get('input', 0) for accounts in result['accounts'].values() for name, counts in accounts.items() if name.startswith(provider + ':')), expected)
                    self.assertEqual(sum(counts.get('input', 0) for models in result['days'].values() for name, counts in models.items() if name.startswith(provider + '/')), expected)
                path.unlink()

    def test_latest_log_survives_rotation(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.line('a', 's', -20)])
        log = self.log([self.event('s', -30, 'a'), self.event('s', -15, 'b')])
        self.scan()
        log.unlink()
        with path.open('a') as out: out.write(json.dumps(self.line('b', 's', -5)) + '\n')
        result = self.scan()
        self.assertEqual(self.total(result, self.key('a')), 10)
        self.assertEqual(self.total(result, self.key('b')), 10)
        self.assertIsNone(result['accounts_meta']['log_since'])

    def test_folder_check_counts_unrelated_home_entries(self):
        self.identity('.claude', 'a')
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [])
        for n in range(2001): (self.home / ('unrelated%d' % n)).touch()
        self.assertEqual(self.scan()['accounts_meta']['folder_check'], 'incomplete')
        self.now += datetime.timedelta(minutes=1)
        self.write(path, [self.line('a', 's', 0)])
        self.assertEqual(self.total(self.scan(), 'claude:unknown'), 10)

    def test_folder_check_unreadable_directory(self):
        self.identity('.claude', 'a')
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.line('a', 's', -5)])
        self.path('.config/unused').mkdir()
        original = c.os.scandir
        def denied(directory):
            if str(directory) == str(self.home / '.config'): raise PermissionError('denied')
            return original(directory)
        with patch.object(c.os, 'scandir', side_effect=denied): result = self.scan()
        self.assertEqual(result['accounts_meta']['folder_check'], 'incomplete')
        self.assertEqual(result['accounts_meta']['folder_skipped'], 1)
        self.assertEqual(self.total(result, 'claude:unknown'), 10)

    def test_log_metadata_and_eviction_caps(self):
        self.log([self.event('s', -20, 'a'), self.event('t', -10, 'b')])
        with patch.object(c, '_USAGE_LOG_LAST_LIMIT', 1): result = self.scan()
        self.assertTrue(result['accounts_meta']['truncated'])
        self.assertEqual(result['accounts_meta']['log_since'], (self.now - datetime.timedelta(minutes=20)).isoformat())
        index = json.loads((self.cache / 'usage-index-v9.json').read_text())
        self.assertEqual(list(index['log_last']), ['claude|t'])

    def test_log_event_and_tail_caps_report_truncation(self):
        events = [self.event('s', -30, 'a'), self.event('s', -20, 'b'), self.event('s', -10, 'c')]
        self.log(events)
        with patch.object(c, '_USAGE_LOG_EVENT_LIMIT', 2): result = self.scan()
        self.assertTrue(result['accounts_meta']['truncated'])
        self.assertEqual(result['accounts_meta']['log_events'], 2)
        self.assertEqual(result['accounts_meta']['log_since'], (self.now - datetime.timedelta(minutes=30)).isoformat())
        with patch.object(c, '_USAGE_LOG_TAIL_LIMIT', len(json.dumps(events[-1])) + 2): result = self.scan()
        self.assertTrue(result['accounts_meta']['truncated'])
        self.assertEqual(result['accounts_meta']['log_events'], 1)

    def test_log_last_keeps_active_session_and_prunes_inactive(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.line('a', 's', -5)])
        log = self.log([self.event('s', -10, 'a'), self.event('inactive', -10, 'b')])
        self.scan()
        log.unlink()
        self.now += datetime.timedelta(days=15)
        with path.open('a') as out: out.write(json.dumps(self.line('b', 's', -5)) + '\n')
        with patch.object(c.time, 'time', return_value=self.now.timestamp()): self.scan()
        self.now += datetime.timedelta(days=2)
        with path.open('a') as out: out.write(json.dumps(self.line('c', 's', -5)) + '\n')
        with patch.object(c.time, 'time', return_value=self.now.timestamp()): result = self.scan()
        self.assertEqual(self.total(result, self.key('a')), 20)
        index = json.loads((self.cache / 'usage-index-v9.json').read_text())
        self.assertIn('claude|s', index['log_last'])
        self.assertNotIn('claude|inactive', index['log_last'])

    def test_folder_candidate_cap_disables_attribution(self):
        self.identity('.claude', 'a')
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.line('a', 's', -5)])
        self.path('other/projects').mkdir()
        with patch.object(c, '_USAGE_FOLDER_LIMIT', 2): result = self.scan()
        self.assertEqual(result['accounts_meta']['folder_check'], 'incomplete')
        self.assertEqual(self.total(result, 'claude:unknown'), 10)

    def test_owner_map_bounded_and_truncated(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.owner('a', 's%d' % n) for n in range(65)])
        result = self.scan()
        self.assertTrue(result['accounts_meta']['truncated'])
        index = json.loads((self.cache / 'usage-index-v9.json').read_text())
        owners = index['files'][str(path)]['owners']
        self.assertEqual(len(owners), 64)
        self.assertNotIn('s0', owners)
        self.assertIn('s64', owners)

    def test_fractional_timestamp_helpers_and_attribution(self):
        for fraction in ('12', '12345'):
            timestamp = '2026-11-28T12:34:56.' + fraction + 'Z'
            self.assertEqual(c._usage_hour(timestamp), '2026-11-28T12:30')
            self.assertAlmostEqual(c._usage_epoch(timestamp), datetime.datetime.fromisoformat(
                timestamp[:-1] + '+00:00').timestamp())
        row = self.line('a', 's', -5)
        row['timestamp'] = row['timestamp'].replace('Z', '.12345Z')
        self.write(self.path('.claude/projects/a.jsonl'), [row])
        event = self.event('s', -5, 'a')
        event['ts'] = event['ts'].replace('Z', '.12Z')
        self.log([event])
        self.assertEqual(self.total(self.scan(), self.key('a')), 10)

    def test_owner_span_retention_and_global_cap(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.owner('a'), self.line('a', 's', -30)])
        self.scan()
        index_path = self.cache / 'usage-index-v9.json'
        index = json.loads(index_path.read_text())
        index['owner_spans']['claude|s']['spans'][0][0] = (self.now - datetime.timedelta(days=20)).timestamp()
        index['owner_spans']['claude|s']['last_used'] = (self.now - datetime.timedelta(days=1)).timestamp()
        index_path.write_text(json.dumps(index))
        with path.open('a') as out: out.write(json.dumps(self.line('b', 's', -5)) + '\n')
        self.scan()
        index = json.loads(index_path.read_text())
        self.assertEqual(index['owner_spans']['claude|s']['last_used'], (self.now - datetime.timedelta(minutes=5)).timestamp())
        for n in range(4):
            self.write(self.path('.claude/projects/z%d.jsonl' % n), [self.owner('a', 's%d' % n), self.line('z%d' % n, 's%d' % n, -4)])
        with patch.object(c, '_USAGE_OWNER_SPAN_LIMIT', 3): self.scan()
        index = json.loads(index_path.read_text())
        self.assertLessEqual(sum(len(v['spans']) for v in index['owner_spans'].values()), 3)

    def test_combined_maximum_index_size(self):
        index = c._usage_empty()
        stamp = self.now.timestamp()
        spans = [[stamp, 'claude:id:0123456789abcdef'] for _ in range(4)]
        index['owner_spans'] = {'claude|' + str(n).zfill(128): {'spans': spans, 'last_used': stamp} for n in range(50000)}
        index['seen'] = {str(n).zfill(12): ['2026-11-28', 1, 2, 3, 4, 5] for n in range(c._USAGE_SEEN_LIMIT)}
        index['files'] = {'/home/user/.claude/projects/project/session%d.jsonl' % n: {'offset': 123, 'pending': '', 'head': 'a' * 64, 'model': 'model'} for n in range(1000)}
        index['hours'] = {(self.now - datetime.timedelta(minutes=15*n)).strftime('%Y-%m-%dT%H:%M'): {'claude/model': {'input': 10}} for n in range(35 * 96)}
        index['acct'] = {(self.now - datetime.timedelta(hours=n)).strftime('%Y-%m-%dT%H'): {'claude:unknown': {'input': 10}} for n in range(16 * 24)}
        self.assertTrue(c._usage_owner_valid(index['owner_spans']))
        self.assertLess(len(json.dumps(index, separators=(',', ':')).encode()), c._USAGE_INDEX_LIMIT)

    def test_maximum_file_owners_force_documented_reset(self):
        # Count the exact compact JSON size without allocating a multi-gigabyte string.
        index = c._usage_empty()
        stamp = self.now.timestamp()
        owners = {'s%d' % n: 'claude:id:0123456789abcdef' for n in range(64)}
        state = {'owners': owners, 'offset': 123, 'pending': '', 'head': 'a' * 64, 'model': 'model'}
        spans = [[stamp, 'claude:id:0123456789abcdef'] for _ in range(4)]
        index['owner_spans'] = {'claude|' + str(n): {'spans': spans, 'last_used': stamp} for n in range(50000)}
        index['log_last'] = {'claude|' + str(n): [stamp, 'claude:id:0123456789abcdef'] for n in range(c._USAGE_LOG_LAST_LIMIT)}
        index['folder_seen'] = {'claude|%016x' % n: ['claude:id:0123456789abcdef', stamp] for n in range(64)}
        index['hours'] = {(self.now - datetime.timedelta(minutes=15*n)).strftime('%Y-%m-%dT%H:%M'):
                          {'claude/model%d' % m: {'input': 10, 'output': 5} for m in range(4)} for n in range(35 * 96)}
        index['acct'] = {(self.now - datetime.timedelta(hours=n)).strftime('%Y-%m-%dT%H'):
                         {'claude:id:%016x' % m: {'input': 10, 'output': 5} for m in range(4)} for n in range(16 * 24)}
        self.assertTrue(c._usage_owner_valid(index['owner_spans']))
        self.assertTrue(c._usage_log_last_valid(index['log_last']))
        self.assertTrue(c._usage_folder_seen_valid(index['folder_seen']))
        fixed_size = len(json.dumps(index, separators=(',', ':')).encode())
        value_size = len(json.dumps(state, separators=(',', ':')).encode())
        files_size = sum(len(json.dumps('/home/user/session%d.jsonl' % n).encode()) + 1 + value_size
                         for n in range(c._USAGE_FILE_LIMIT)) + c._USAGE_FILE_LIMIT - 1
        self.assertGreater(fixed_size + files_size, c._USAGE_INDEX_LIMIT)
        # This prefix already exceeds the real limit after optional entries are evicted.
        index['files'] = {'/home/user/session%d.jsonl' % n: state for n in range(30000)}
        self.cache.mkdir(exist_ok=True)
        self.assertEqual(c._usage_write(str(self.cache / 'max-index.json'), index), 'reset')
        self.assertEqual(json.loads((self.cache / 'max-index.json').read_text()), c._usage_empty())

    def test_index_reset_is_reported_by_scan(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('a', 's', -5)])
        with patch.object(c, '_USAGE_INDEX_LIMIT', 512):
            result = self.scan()
        self.assertTrue(result['partial'])
        self.assertEqual(result['reason'], 'index too large')

    def test_multiday_per_hour_invariant_and_privacy(self):
        records = []
        for n, minutes in enumerate((-2*1440, -1440, -60, -10)):
            row = self.line('msg%d' % n, 'private-session', minutes, n + 1)
            row['message']['usage'].update(output_tokens=2*(n+1), cache_read_input_tokens=3*(n+1),
                cache_creation={'ephemeral_5m_input_tokens': 4*(n+1), 'ephemeral_1h_input_tokens': 5*(n+1)})
            records.append(row)
        self.write(self.path('.claude/projects/a.jsonl'), records)
        self.log([self.event('private-session', -3000, 'private-uuid'), self.event('private-session', -30, 'second-private')])
        self.write(self.path('.codex/sessions/a.jsonl'), [
            {'type': 'session_meta', 'payload': {'id': 'codex-private-session'}},
            {'type': 'event_msg', 'timestamp': self.stamp(-1440), 'payload': {'type': 'token_count', 'info': {'total_token_usage': {'input_tokens': 8, 'output_tokens': 2, 'cached_input_tokens': 3}}}},
            {'type': 'event_msg', 'timestamp': self.stamp(-10), 'payload': {'type': 'token_count', 'info': {'total_token_usage': {'input_tokens': 20, 'output_tokens': 6, 'cached_input_tokens': 7}}}}])
        result = self.scan()
        expected, actual = {}, {}
        for bucket, models in result['days'].items():
            if bucket[:10] < result['accounts_meta']['since']: continue
            for model, counts in models.items():
                for field, count in counts.items():
                    if count: expected[(bucket[:13], model.split('/')[0], field)] = expected.get((bucket[:13], model.split('/')[0], field), 0) + count
        for hour, accounts in result['accounts'].items():
            for key, counts in accounts.items():
                for field, count in counts.items(): actual[(hour, key.split(':')[0], field)] = actual.get((hour, key.split(':')[0], field), 0) + count
        self.assertEqual(expected, actual)
        def claude_counts(n):
            return {'input': n, 'output': 2*n, 'cache_read': 3*n, 'cache_write_5m': 4*n, 'cache_write_1h': 5*n}
        codex = c._usage_account_key('codex', 'dir', '~/.codex')
        expected_accounts = {}
        for n, minutes in enumerate((-2*1440, -1440, -60, -10)):
            hour = self.stamp(minutes)[:13]
            key = self.key('second-private' if n == 3 else 'private-uuid')
            expected_accounts.setdefault(hour, {})[key] = claude_counts(n + 1)
        expected_accounts[self.stamp(-1440)[:13]][codex] = {'input': 8, 'output': 2, 'cached_input': 3}
        expected_accounts[self.stamp(-10)[:13]][codex] = {'input': 12, 'output': 4, 'cached_input': 4}
        self.assertEqual(result['accounts'], expected_accounts)
        self.assertEqual(result['accounts_meta']['reconciled'], 0)
        for secret in ('private-uuid', 'private-session', 'codex-private-session', str(self.home), '@'):
            self.assertNotIn(secret, json.dumps(result))
        self.assertFalse(result['accounts_meta']['truncated'])

    def test_strict_account_validation(self):
        for value in ({'2026-99-99T33': {'claude:unknown': {'input': 1}}},
                      {'2026-11-28T12': {'claude:raw': {'input': 1}}},
                      {'2026-11-28T12': {'claude:unknown': {'input': -1}}},
                      {'2026-11-28T12': {'claude:unknown': {'input': True}}}):
            self.assertFalse(c._usage_account_valid(value))

    def test_invalid_accounts_discard_index(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.line('a', 's', -5)])
        self.scan()
        index_path = self.cache / 'usage-index-v9.json'
        baseline = json.loads(index_path.read_text())
        invalid = ['claude:id:' + 'g' * 16, 'claude:id:abcd',
                   'other:id:' + 'a' * 16]
        cases = [{key: {'input': 999}} for key in invalid]
        cases += [{'claude:unknown': {'unexpected': 999}},
                  {'claude:id:%016x' % n: {'input': 1}
                   for n in range(c._USAGE_ACCOUNT_KEYS_LIMIT + 1)}]
        for accounts in cases:
            with self.subTest(example=next(iter(accounts))):
                index = dict(baseline)
                index['acct'] = {self.now.strftime('%Y-%m-%dT%H'): accounts}
                index_path.write_text(json.dumps(index))
                result = self.scan()
                self.assertEqual(self.total(result, 'claude:unknown'), 10)
                self.assertEqual(result['accounts_meta']['reconciled'], 0)
                self.assertNotEqual(json.loads(index_path.read_text())['acct'], index['acct'])

    def test_snapshot_bounded_skew_and_other_file(self):
        snapshot = self.now - datetime.timedelta(minutes=10)
        first = self.path('.claude/projects/a.jsonl')
        second = self.path('.claude/projects/b.jsonl')
        deferred = self.line('deferred', 's', -9)
        self.write(first, [deferred])
        self.write(second, [self.line('skew', 's', -4)])
        self.log([self.event('s', -20, 'a')])
        with patch.object(c.time, 'time', return_value=snapshot.timestamp()):
            result = self.scan()
        self.assertEqual(self.total(result, self.key('a')), 10)
        index = json.loads((self.cache / 'usage-index-v9.json').read_text())
        self.assertEqual(index['files'][str(first)]['offset'], 0)
        self.assertEqual(index['files'][str(second)]['offset'], second.stat().st_size)
        with patch.object(c.time, 'time', return_value=self.now.timestamp()):
            result = self.scan()
        self.assertEqual(self.total(result, self.key('a')), 20)
        self.assertEqual(result['accounts_meta']['reconciled'], 0)

    def test_snapshot_boundary_is_inclusive(self):
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.line('boundary', 's', -5)])
        with patch.object(c.time, 'time', return_value=(self.now - datetime.timedelta(minutes=10)).timestamp()):
            self.assertEqual(self.total(self.scan(), 'claude:unknown'), 0)

    def test_folder_discovery_stops_consuming_entries_at_cap(self):
        original = c.os.scandir
        consumed = []
        class Entries:
            def __enter__(self):
                self.iterator = original(self.home).__enter__()
                return self
            def __exit__(self, *args):
                self.iterator.close()
            def __iter__(self): return self
            def __next__(self):
                entry = next(self.iterator)
                consumed.append(entry.name)
                return entry
        for number in range(12): self.path('unused%d' % number).touch()
        wrapper = Entries()
        wrapper.home = self.home
        with patch.object(c.os, 'scandir', return_value=wrapper), patch.object(c, '_USAGE_FOLDER_LIMIT', 5):
            _, status, _ = c._usage_folder_keys([], str(self.home))
        self.assertEqual(status, 'incomplete')
        self.assertEqual(len(consumed), 5)

    def test_folder_first_seen_applies_only_to_new_tokens(self):
        self.identity('.claude', 'folder')
        path = self.path('.claude/projects/a.jsonl')
        self.write(path, [self.line('old', 's', -5)])
        first = self.scan()
        self.assertEqual(self.total(first, 'claude:unknown'), 10)
        self.now += datetime.timedelta(minutes=1)
        with path.open('a') as out:
            out.write(json.dumps(self.line('new', 's', 0, 7)) + '\n')
        result = self.scan()
        self.assertEqual(self.total(result, 'claude:unknown'), 10)
        self.assertEqual(self.total(result, self.key('folder')), 7)
        self.assertEqual(result['accounts_meta']['reconciled'], 0)

    def test_backfill_appended_and_replaced_rotation(self):
        transcript = self.path('.claude/projects/a.jsonl')
        self.write(transcript, [self.line('old', 's', -50), self.line('middle', 's', -30), self.line('new', 's', -10)])
        log = self.log([self.event('s', -20, 'live')])
        with log.open('a') as out:
            out.write(json.dumps(dict(self.event('s', -40, 'backfill'), source='backfill')) + '\n')
        rotated = Path(str(log) + '.1')
        self.write(rotated, [self.event('s', -100, 'stale')])
        older = self.path('older-history')
        self.write(older, [self.event('s', -60, 'older')])
        os.replace(older, rotated)
        result = self.scan()
        self.assertEqual([self.total(result, self.key(k)) for k in ('older', 'backfill', 'live', 'stale')], [10, 10, 10, 0])
        self.assertEqual(result['accounts_meta']['reconciled'], 0)

    def test_window_edge_and_email_privacy(self):
        since = (self.now.date() - datetime.timedelta(days=14))
        boundary = datetime.datetime.combine(since, datetime.time(), tzinfo=datetime.timezone.utc)
        rows = [self.line('before', 's', -1, 3), self.line('edge', 's', -1, 7)]
        rows[0]['timestamp'] = (boundary - datetime.timedelta(seconds=1)).isoformat().replace('+00:00', 'Z')
        rows[1]['timestamp'] = boundary.isoformat().replace('+00:00', 'Z')
        self.path('.claude/.claude.json').write_text(json.dumps({'oauthAccount': {'emailAddress': 'folder.private@example.test'}}))
        self.write(self.path('.claude/projects/a.jsonl'), rows)
        event = self.event('s', -1)
        event.update(ts=(boundary - datetime.timedelta(days=1)).isoformat().replace('+00:00', 'Z'), account='log.private@example.test')
        self.log([event])
        result = self.scan()
        key = c._usage_account_key('claude', 'email', 'log.private@example.test')
        self.assertEqual(result['accounts'], {boundary.strftime('%Y-%m-%dT%H'): {key: {'input': 7}}})
        self.assertEqual(result['accounts_meta']['reconciled'], 0)
        output = json.dumps(result)
        for private in ('@', 'folder.private', 'log.private'):
            self.assertNotIn(private, output)

    def test_no_lock_interleaved_old_index_catches_up(self):
        first = self.path('.claude/projects/a.jsonl')
        self.write(first, [self.line('a', 's', -20, 10)])
        self.log([self.event('s', -30, 'a'), self.event('t', -30, 'b')])
        self.scan()
        with first.open('a') as out:
            out.write(json.dumps(self.line('b', 's', -10, 7)) + '\n')
        second = self.home / '.claude/projects/b.jsonl'
        write = c._usage_write
        injected = []
        def interleave(path, index):
            if not injected:
                injected.append(True)
                self.write(second, [self.line('c', 't', -5, 11)])
                self.scan()
            return write(path, index)
        with patch.object(c.fcntl, 'flock', side_effect=OSError(errno.ENOLCK, 'no locks')):
            with patch.object(c, '_usage_write', side_effect=interleave):
                self.scan()
            result = self.scan()
            self.assertEqual(result['reason'], 'lock unsupported')
            self.cache = self.home / 'clean-cache'
            clean = self.scan()
        self.assertEqual(result['days'], clean['days'])
        self.assertEqual(result['accounts'], clean['accounts'])
        self.assertEqual([self.total(result, self.key(k)) for k in ('a', 'b')], [17, 11])
        self.assertEqual(result['accounts_meta']['reconciled'], 0)

    def test_old_v9_segment_index_is_rebuilt(self):
        self.write(self.path('.claude/projects/a.jsonl'), [self.owner('a'), self.line('a', 's', -5)])
        self.scan()
        path = self.cache / 'usage-index-v9.json'
        old = json.loads(path.read_text())
        del old['attribution']
        old['acct'] = {'2026-11-28T12': {'claude|s||': {'fields': {'input': 999}}}}
        path.write_text(json.dumps(old))
        self.assertEqual(self.total(self.scan(), self.key('a')), 10)
        self.assertEqual(json.loads(path.read_text())['attribution'], 2)


if __name__ == '__main__':
    unittest.main()
