import datetime
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo


MAINFRAME = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MAINFRAME))
import gemini_team_plan as plan

READER = MAINFRAME / 'gemini_team_plan.py'
ACCOUNT = {'id': 'gemini-team-premium', 'name': 'Gemini Team Premium',
           'provider': 'command', 'command': [sys.executable, str(READER)]}
FALLBACK = 'No fresh quota reading is available.'


class GeminiTeamPlanTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'),
                        XDG_CACHE_HOME=str(root / 'cache'), XDG_CONFIG_HOME=str(root / 'config'))
        self.agy = root / 'state/omarchy/agents/usage/agy.json'
        self.agy.parent.mkdir(parents=True)
        self.now = datetime.datetime.now(datetime.timezone.utc)
        self.fleet = root / plan.FLEET_PATH
        self.quota = root / plan.QUOTA_PATH
        self.fleet.parent.mkdir(parents=True)
        self.usage = {
            'schema': 1, 'timezone': plan.FLEET_ZONE, 'generated_at': self.now.isoformat(),
            'days': [{'date': self.now.astimezone(ZoneInfo(plan.FLEET_ZONE)).date().isoformat(),
                      'tokens': 123, 'input': 100, 'output': 23}],
            'partial': False, 'missing': [], 'cost_usd': 0.12,
        }
        self.reset = (self.now + datetime.timedelta(hours=1)).isoformat()
        self.latest = {'ts': self.now.isoformat(), 'state': 'ok', 'weekly_used': 4.346,
                       'pace': 50.3, 'five_hour_used': 0, 'reset': self.after(days=4),
                       'five_hour_reset': self.reset}
        self.snapshot = {'version': 1, 'latest': self.latest}
        self.display = {
            'id': 'agy', 'tierLabel': '  GEMINI  Team Premium  ', 'ready': True,
            'limitsFetchedAt': int((self.now - datetime.timedelta(minutes=1)).timestamp() * 1000),
            'limitsStale': False,
            'limits': [{'label': 'Session (5-hour)', 'title': 'Session', 'percent': 0.0025,
                        'resetsAt': self.reset, 'extra': 'private'}],
        }

    def read(self, record):
        self.agy.write_text(json.dumps(record))
        return self.run_script(READER)

    def after(self, **delta):
        return (self.now + datetime.timedelta(**delta)).isoformat()

    def snapshot_report(self, **latest):
        return plan.report(None, self.now, {'version': 1, 'latest': {**self.latest, **latest}})

    def write_private(self, path, value):
        path.write_text(json.dumps(value))
        path.chmod(0o600)

    def run_script(self, script, *args, **kwargs):
        result = subprocess.run([sys.executable, str(script), *args], env=self.env,
                                check=True, capture_output=True, text=True, timeout=5, **kwargs)
        return json.loads(result.stdout)

    def assert_fallback(self, result):
        self.assertEqual(result['limits'], [])
        self.assertEqual(result['authHelpText'], FALLBACK)
        self.assertTrue(result['ready'])
        self.assertFalse(result['hasLocalStats'])
        self.assertNotIn('limitsFetchedAt', result)
        self.assertNotIn('limitsStale', result)
        self.assertNotIn('geminiUsage', result)

    def test_default_reads_only_private_bounded_local_files(self):
        with patch.dict(os.environ, self.env), patch.object(plan, 'read_cache_ssh') as ssh:
            for index, (path, value) in enumerate(((self.fleet, self.usage), (self.quota, self.snapshot))):
                with self.subTest(path=path.name):
                    self.assertIsNone(plan.read_sources(None)[index])
                    self.write_private(path, value)
                    path.chmod(0o644)
                    self.assertIsNone(plan.read_sources(None)[index])
                    path.chmod(0o600)
                    self.assertEqual(plan.read_sources(None)[index], value)
                    path.write_bytes(b' ' * (plan.MAX_BYTES + 1))
                    self.assertIsNone(plan.read_sources(None)[index])
                    path.unlink()
                    os.mkfifo(path, 0o600)
                    self.assertIsNone(plan.read_sources(None)[index])
            ssh.assert_not_called()

    def test_one_ssh_call_fetches_both_parts_into_the_normal_account_cache(self):
        alias = 'usage-peer'
        remote_home = Path(self.env['HOME']) / 'remote'
        remote_fleet = remote_home / plan.FLEET_PATH
        remote_quota = remote_home / plan.QUOTA_PATH
        remote_fleet.parent.mkdir(parents=True)
        ssh = self.fleet.parent / 'ssh'
        args = ssh.with_suffix('.args')
        ssh.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" >> "{args}"\n'
                       'for arg in "$@"; do remote=$arg; done\n'
                       f'HOME="{remote_home}" exec /bin/sh -c "$remote"\n')
        ssh.chmod(0o700)
        self.env['PATH'] = str(ssh.parent) + os.pathsep + self.env['PATH']
        self.write_private(self.fleet, self.usage)
        self.write_private(self.quota, self.snapshot)
        remote_latest = {**self.latest, 'ts': self.after(hours=-3), 'weekly_used': 77}
        remote_snapshot = {'version': 1, 'latest': remote_latest}
        self.write_private(remote_quota, {**remote_snapshot, 'extra': 'private quota detail'})
        remote_usage = {**self.usage, 'partial': True, 'missing': ['cli', 'host'],
                        'days': [{'date': self.usage['days'][0]['date'], 'tokens': 456}]}
        remote_fleet.write_text(json.dumps({**remote_usage, 'partial': False,
                                           'missing': ['cli', 'private collector detail', 'host'],
                                           'days': [{**remote_usage['days'][0], 'extra': 'private day detail'}],
                                           'extra': {'text': 'private export detail'}}))
        remote_fleet.chmod(0o600)
        with patch.dict(os.environ, self.env):
            stdout = plan.read_cache_ssh(alias)
        clean_quota = {'version': 1, 'latest': {key: value for key, value in remote_latest.items() if key != 'pace'}}
        self.assertEqual(json.loads(stdout), {'usage': remote_usage, 'quota': clean_quota})
        self.assertNotIn(b'private', stdout)
        args.unlink()
        account = {**ACCOUNT, 'command': ACCOUNT['command'] + ['--tars-ssh', alias]}
        config = Path(self.env['XDG_CONFIG_HOME']) / 'mainframe/accounts.json'
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({'accounts': [account]}))
        self.assertEqual(self.run_script(MAINFRAME / 'config_manager.py', 'test-account',
                                        input=json.dumps(account)), {'ok': True})
        wrapped = json.loads(next(item['raw'] for item in self.run_script(MAINFRAME / 'agents_usage.py')
                                  if item.get('mainframe')))
        self.assertEqual(wrapped['geminiUsage'], remote_usage)
        self.assertEqual([limit['percent'] for limit in wrapped['limits']], [0, 77])
        self.assertIs(wrapped['limitsStale'], True)
        self.assertNotIn('authHelpText', wrapped)
        argv = args.read_text().splitlines()
        self.assertEqual(argv.count(alias), 1)
        self.assertIn('BatchMode=yes', argv)
        self.assertIn('StrictHostKeyChecking=yes', argv)
        self.assertIn(plan.FLEET_PATH, args.read_text())
        self.assertIn(plan.QUOTA_PATH, args.read_text())
        expected_limits = self.snapshot_report(**remote_latest)['limits']
        remote_fleet.chmod(0o644)
        quota_only = self.run_script(READER, '--tars-ssh', alias)
        self.assertNotIn('geminiUsage', quota_only)
        self.assertEqual(quota_only['limits'], expected_limits)
        remote_fleet.chmod(0o600)
        remote_fleet.write_bytes(b' ' * (plan.MAX_BYTES + 1))
        self.assertEqual(self.run_script(READER, '--tars-ssh', alias)['limits'], expected_limits)
        remote_fleet.unlink()
        self.assertEqual(self.run_script(READER, '--tars-ssh', alias)['limits'], expected_limits)
        self.write_private(remote_fleet, remote_usage)
        remote_quota.write_text('{')
        usage_only = self.run_script(READER, '--tars-ssh', alias)
        self.assertEqual(usage_only['geminiUsage'], remote_usage)
        self.assertEqual(usage_only['authHelpText'], FALLBACK)
        remote_quota.unlink()
        self.assertEqual(self.run_script(READER, '--tars-ssh', alias)['limits'], [])
        remote_fleet.unlink()
        self.assert_fallback(self.run_script(READER, '--tars-ssh', alias))

    def test_rejects_symlinked_cache_paths_locally_and_remotely(self):
        self.write_private(self.fleet, self.usage)
        self.write_private(self.quota, self.snapshot)
        for path in (self.fleet, self.quota, self.fleet.parent, self.fleet.parent.parent):
            with self.subTest(path=path.name):
                target = path.with_suffix('.real')
                path.rename(target)
                path.symlink_to(target.name, target_is_directory=target.is_dir())
                result = self.run_script(READER)
                self.assertEqual('geminiUsage' in result, path == self.quota)
                self.assertEqual(bool(result['limits']), path == self.fleet)
                remote = subprocess.run(['/bin/sh', '-c', plan.remote_cache_command()], env=self.env,
                                        check=True, capture_output=True, timeout=5)
                parts = json.loads(remote.stdout)
                self.assertEqual(parts['usage'] is not None, path == self.quota)
                self.assertEqual(parts['quota'] is not None, path == self.fleet)
                path.unlink()
                target.rename(path)

    def test_requires_reading_user_to_own_each_cache_component(self):
        self.write_private(self.fleet, self.usage)
        self.write_private(self.quota, self.snapshot)
        fstat = os.fstat
        for path in (self.fleet, self.quota, self.fleet.parent, self.fleet.parent.parent):
            with self.subTest(path=path.name):
                inode = path.stat().st_ino

                def foreign_owner(fd):
                    info = fstat(fd)
                    if info.st_ino == inode:
                        return SimpleNamespace(st_uid=os.geteuid() + 1, st_mode=info.st_mode, st_size=info.st_size)
                    return info

                with patch.dict(os.environ, self.env), patch.object(os, 'fstat', side_effect=foreign_owner):
                    usage, quota = plan.read_sources(None)
                    self.assertEqual(usage is not None, path == self.quota)
                    self.assertEqual(quota is not None, path == self.fleet)

    def test_command_defaults_to_local_even_with_ssh_config(self):
        config = Path(self.env['HOME']) / '.ssh/config'
        config.parent.mkdir()
        config.write_text('Host usage-peer\n')
        self.fleet.write_text(json.dumps(self.usage))
        self.fleet.chmod(0o600)
        self.assertEqual(self.run_script(READER)['geminiUsage'], self.usage)

    def test_local_usage_and_quota_reach_one_record_with_display_priority(self):
        self.write_private(self.fleet, self.usage)
        self.write_private(self.quota, self.snapshot)
        result = self.read({'tierLabel': '', 'limits': []})
        self.assertEqual(result['geminiUsage'], self.usage)
        self.assertEqual(result['limits'], [
            {'label': 'Session (5-hour)', 'percent': 0, 'resetsAt': self.reset},
            {'label': 'Weekly (7-day)', 'percent': 4.35, 'resetsAt': self.latest['reset']},
        ])
        self.assertEqual(result['limitsFetchedAt'], int(self.now.timestamp() * 1000))
        self.assertIs(type(result['limitsFetchedAt']), int)
        self.assertNotIn('authHelpText', result)
        self.assertNotIn('limitsStale', result)
        displayed = self.read(self.display)
        self.assertEqual(displayed['limits'], [
            {'label': 'Session (5-hour)', 'percent': 0.25, 'resetsAt': self.reset},
        ])
        self.assertEqual(displayed['limitsFetchedAt'], self.display['limitsFetchedAt'])
        self.assertNotIn('authHelpText', displayed)
        self.assertEqual(self.read({**self.display, 'limitsStale': True})['limits'], result['limits'])

    def test_snapshot_keeps_only_open_windows(self):
        for reset in (self.now.isoformat(), self.after(seconds=-1)):
            with self.subTest(reset=reset):
                result = self.snapshot_report(five_hour_reset=reset)
                self.assertEqual([limit['label'] for limit in result['limits']], ['Weekly (7-day)'])
                result = self.snapshot_report(reset=reset, five_hour_used=100)
                self.assertEqual([limit['label'] for limit in result['limits']], ['Session (5-hour)'])
                self.assertEqual(result['limits'][0]['percent'], 100)
                self.assert_fallback(self.snapshot_report(reset=reset, five_hour_reset=reset))

    def test_snapshot_without_session_reset_expires_at_five_hours(self):
        ts = self.after(hours=-5, microseconds=1)
        latest = {key: value for key, value in self.latest.items() if key != 'five_hour_reset'}
        for result in (self.snapshot_report(ts=ts, five_hour_reset=None),
                       plan.report(None, self.now, {'version': 1, 'latest': {**latest, 'ts': ts}})):
            self.assertEqual(result['limits'][0], {'label': 'Session (5-hour)', 'percent': 0})
            self.assertIs(result['limitsStale'], True)
        for ts in (self.after(hours=-5), self.after(hours=-6)):
            self.assertEqual([limit['label'] for limit in self.snapshot_report(
                ts=ts, five_hour_reset=None)['limits']], ['Weekly (7-day)'])
        self.assertEqual(len(self.snapshot_report(ts=self.after(hours=-6))['limits']), 2)

    def test_snapshot_bounds_on_reading_age_and_weekly_reset(self):
        for override in (
            {'ts': self.after(minutes=5, microseconds=1)},
            {'ts': self.after(days=-7, microseconds=-1), 'reset': self.after(seconds=-1)},
            {'reset': self.after(days=7, microseconds=1)}, {'reset': None},
        ):
            with self.subTest(override=override):
                self.assert_fallback(self.snapshot_report(**override))
        self.assertIn('limitsFetchedAt', self.snapshot_report(ts=self.after(minutes=5)))
        self.assertIn('limitsFetchedAt', self.snapshot_report(reset=self.after(days=7)))
        self.assertIn('limitsFetchedAt', self.snapshot_report(ts=self.after(days=-7), reset=self.now.isoformat()))
        latest = {key: value for key, value in self.latest.items() if key != 'reset'}
        self.assert_fallback(plan.report(None, self.now, {'version': 1, 'latest': latest}))

    def test_snapshot_is_marked_stale_after_two_hours(self):
        result = self.snapshot_report(ts=self.after(hours=-2))
        self.assertNotIn('limitsStale', result)
        older = self.snapshot_report(ts=self.after(hours=-2, microseconds=-1), five_hour_reset=self.now.isoformat())
        self.assertIs(older['limitsStale'], True)
        self.assertEqual([limit['label'] for limit in older['limits']], ['Weekly (7-day)'])
        self.assertNotIn('authHelpText', older)

    def test_invalid_quota_snapshot_gives_no_limits(self):
        for key in ('weekly_used', 'five_hour_used'):
            for value in (True, None, '4.34', {}, -1, 101, float('nan'), float('inf'), -float('inf')):
                with self.subTest(key=key, value=value):
                    self.assert_fallback(self.snapshot_report(**{key: value}))
        for override in (
            {'state': 'signed_out', 'weekly_used': None, 'five_hour_used': None},
            {'state': 'unreadable', 'weekly_used': None, 'five_hour_used': None},
            {'state': True}, {'ts': '2026-02-31T12:00:00Z'}, {'ts': 123},
            {'reset': 'tomorrow'}, {'five_hour_reset': ''}, {'five_hour_reset': False},
            {'pace': True}, {'pace': '50.3'},
        ):
            with self.subTest(override=override):
                self.assert_fallback(self.snapshot_report(**override))
        for snapshot in (None, [], {}, {'version': 1, 'latest': []},
                         *({**self.snapshot, 'version': version} for version in (True, '1', 1.0, 2))):
            with self.subTest(snapshot=snapshot):
                self.assert_fallback(plan.report(None, self.now, snapshot))

    def test_invalid_quota_json_keeps_local_usage(self):
        self.write_private(self.fleet, self.usage)
        self.write_private(self.quota, self.snapshot)
        data = self.quota.read_bytes()
        for raw in (b'{', b'\xff', b'[' * 2000, data.replace(b'"version":', b'"version": 1, "version":'),
                    data.replace(b'"weekly_used":', b'"weekly_used": 0, "weekly_used":'),
                    data.replace(b'4.346', b'1e9999')):
            with self.subTest(raw=raw[:64]):
                self.quota.write_bytes(raw)
                result = self.run_script(READER)
                self.assertEqual(result.pop('geminiUsage'), self.usage)
                self.assert_fallback(result)

    def test_invalid_fleet_payload_cannot_create_usage(self):
        date = self.usage['days'][0]['date']
        for invalid in (
            {'schema': True}, {'generated_at': '2026-02-31T12:00:00Z'}, {'timezone': 'UTC'},
            {'days': [{'date': date, 'tokens': True}]}, {'days': [{'date': date, 'tokens': -1}]},
            {'days': self.usage['days'] * 2}, {'days': [{'date': '2999-01-01', 'tokens': 0}]},
            {'days': [{'date': '2000-01-01', 'tokens': 0}]},
            {'days': [{'date': date, 'tokens': 123, 'output': 124}]},
            {'cost_usd': float('nan')}, {'missing': [{}]}, {'missing': ['cli'] * 8},
            {'missing': 'cli'}, {'partial': 'false'}, {'days': {}}, {'days': [None]},
        ):
            with self.subTest(invalid=invalid):
                self.assertIsNone(plan.fleet_usage({**self.usage, **invalid}, self.now))

    def test_remote_and_desktop_reject_incompatible_shapes_before_caching(self):
        invalid = {**self.usage, 'missing': [{'text': 'private collector detail'}]}
        self.write_private(self.fleet, invalid)
        remote = subprocess.run(['/bin/sh', '-c', plan.remote_cache_command()], env=self.env,
                                check=True, capture_output=True, timeout=5)
        self.assertEqual(json.loads(remote.stdout), {'usage': None, 'quota': None})

        ssh = self.fleet.parent / 'ssh'
        ssh.write_text(f'#!/bin/sh\ncat "{self.fleet}"\n')
        ssh.chmod(0o700)
        self.env['PATH'] = str(ssh.parent) + os.pathsep + self.env['PATH']
        self.write_private(self.fleet, {'usage': invalid, 'quota': self.snapshot})
        result = self.run_script(READER, '--tars-ssh', 'usage-peer')
        self.assertNotIn('geminiUsage', result)
        self.assertEqual(result['limits'], self.snapshot_report()['limits'])
        usage = {**self.usage, 'missing': ['api', 'private detail'], 'extra': 'private'}
        payload = json.dumps({'usage': usage, 'quota': self.snapshot})
        for invalid in (
            payload.replace('"weekly_used":', '"weekly_used": 0, "weekly_used":'),
            payload.replace('"quota":', '"quota": null, "quota":'),
            payload.replace('4.346', '9' * 5000),
        ):
            self.fleet.write_text(invalid)
            result = self.run_script(READER, '--tars-ssh', 'usage-peer')
            self.assertEqual(result['geminiUsage'], {**self.usage, 'partial': True, 'missing': ['api']})
            self.assertEqual(result['limits'], [])
            self.assertEqual(result['authHelpText'], FALLBACK)

    def test_command_wrapper_and_linux_reader_use_percent_and_drop_private_fields(self):
        self.display.update(accountName='private@example.test', usageStatusText='private status',
                            authHelpText='private help', modelUsage={'private': {'inputTokens': 10}})
        self.agy.write_text(json.dumps(self.display))
        self.assertEqual(self.run_script(MAINFRAME / 'config_manager.py', 'test-account',
                                        input=json.dumps(ACCOUNT)), {'ok': True})
        config = Path(self.env['XDG_CONFIG_HOME']) / 'mainframe/accounts.json'
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(json.dumps({'accounts': [ACCOUNT]}))
        reports = self.run_script(MAINFRAME / 'agents_usage.py')
        wrapped = json.loads(next(item['raw'] for item in reports if item.get('mainframe')))
        self.assertEqual({key: wrapped[key] for key in ('id', 'name', 'provider')},
                         {key: ACCOUNT[key] for key in ('id', 'name', 'provider')})
        self.assertEqual(wrapped['collectorProvider'], 'gemini')
        self.assertEqual(wrapped['category'], 'llm')
        self.assertEqual(wrapped['billing'], 'subscription')
        self.assertEqual(wrapped['limitsFetchedAt'], self.display['limitsFetchedAt'])
        self.assertEqual(wrapped['limits'][0]['percent'], 0.25)
        self.assertEqual(wrapped['limits'][0]['resetsAt'], self.reset)
        for field in ('tierLabel', 'accountName', 'usageStatusText', 'modelUsage', 'authHelpText'):
            self.assertNotIn(field, wrapped)
        self.assertNotIn('extra', wrapped['limits'][0])
        self.assertGreaterEqual(datetime.datetime.fromisoformat(wrapped['updatedAt']), self.now)

    def test_only_live_gemini_windows_with_valid_fractions(self):
        report = self.read({**self.display, 'tierLabel': ' Team Premium ',
                            'limitsFetchedAt': self.now.isoformat(), 'limits': [
            {'label': 'Session (5-hour)', 'percent': 0.9, 'resetsAt': self.now.isoformat()},
            *({'label': 'Session (5-hour)', 'percent': value}
              for value in (True, '0.5', -0.1, 1.01, float('nan'), float('inf'), None)),
            {'label': 'Claude/GPT Weekly', 'title': 'Weekly', 'percent': 0.9},
            {'label': 'arbitrary text', 'percent': 0.8},
            {'label': 'Weekly (7-day)', 'title': 'Weekly', 'percent': 0.9, 'resetsAt': 'tomorrow'},
            {'label': 'Weekly (7-day)', 'title': 'Weekly', 'percent': 0},
        ]})
        self.assertEqual(report['limits'], [{'label': 'Weekly (7-day)', 'percent': 0}])

    def test_quota_reset_accepts_producer_timestamps_and_empty_values(self):
        meter = self.display['limits'][0]
        reset = (self.now + datetime.timedelta(hours=1)).strftime('%Y-%m-%dt%H:%M:%S.123456789z')
        report = self.read({**self.display, 'limits': [{**meter, 'resetsAt': reset}]})
        self.assertEqual(report['limits'], [{'label': 'Session (5-hour)', 'percent': 0.25,
                                             'resetsAt': reset.upper()}])
        for empty in ('', None):
            with self.subTest(reset=empty):
                report = self.read({**self.display, 'limits': [{**meter, 'resetsAt': empty}]})
                self.assertEqual(report['limits'], [{'label': 'Session (5-hour)', 'percent': 0.25}])
        for invalid in ('2026-02-31T12:00:00Z', ' ', False, 0):
            with self.subTest(reset=invalid):
                self.assert_fallback(self.read({**self.display, 'limits': [{**meter, 'resetsAt': invalid}]}))

    def test_unverified_display_records_fall_back(self):
        old = int((self.now - datetime.timedelta(hours=2, seconds=1)).timestamp() * 1000)
        future = int((self.now + datetime.timedelta(hours=1)).timestamp() * 1000)
        records = [
            {}, {'limits': [], 'tierLabel': '', 'limitsFetchedAt': 0},
            *({**self.display, 'tierLabel': tier}
              for tier in ('Free', 'Pro', 'Gemini Team', 'Team Premium trial', '')),
            *({**self.display, 'limitsFetchedAt': stamp}
              for stamp in (old, future, 0, True, None, float('nan'), '2026-02-31T12:00:00Z')),
            {**self.display, 'limitsStale': True},
            {**self.display, 'ready': False},
            {**self.display, 'limits': []},
            {**self.display, 'limits': [{'label': 'Weekly (7-day)', 'percent': 0.5,
                                         'resetsAt': self.now.isoformat()}]},
        ]
        for record in records:
            with self.subTest(record=record):
                self.assert_fallback(self.read(record))

    def test_reads_only_a_bounded_regular_display_file(self):
        (self.agy.parent / 'other.json').write_text(json.dumps(self.display))
        self.assert_fallback(self.run_script(READER))
        self.agy.symlink_to('other.json')
        self.assert_fallback(self.run_script(READER))
        self.agy.unlink()
        os.mkfifo(self.agy)
        self.assert_fallback(self.run_script(READER))
        self.agy.unlink()
        for raw in (b'{', b'\xff', b'[' * 2000, json.dumps(self.display).encode() + b' ' * (256 * 1024)):
            with self.subTest(length=len(raw)):
                self.agy.write_bytes(raw)
                self.assert_fallback(self.run_script(READER))

    def test_defaults_to_the_home_state_directory(self):
        self.env['XDG_STATE_HOME'] = ''
        self.agy = Path(self.env['HOME']) / '.local/state/omarchy/agents/usage/agy.json'
        self.agy.parent.mkdir(parents=True)
        self.assertEqual(self.read(self.display)['limits'][0]['percent'], 0.25)

    def test_team_opt_out_and_legacy_retirement_follow_valid_config_and_keep_cache_files(self):
        cache = Path(self.env['XDG_CACHE_HOME']) / 'mainframe/agents'
        cache.mkdir(parents=True)
        config = Path(self.env['XDG_CONFIG_HOME']) / 'mainframe/accounts.json'
        config.parent.mkdir(parents=True)
        legacy = {'gemini-shelby', 'gemini-google'}
        for ident in legacy | {'gemini-other'}:
            record = {'id': ident, 'name': ident, 'provider': 'command', 'updatedAt': self.now.isoformat(),
                      'limits': [{'label': 'Monthly', 'percent': 23}]}
            (cache / (ident + '.json')).write_text(json.dumps(record))
        team_cache = cache / (ACCOUNT['id'] + '.json')
        team_cache.write_text(json.dumps({'id': ACCOUNT['id'], 'provider': 'command', 'limits': []}))
        (cache / 'different-name.json').write_text(json.dumps({'id': 'gemini-shelby', 'provider': 'command'}))
        (self.agy.parent / 'gemini-google.json').write_text(json.dumps({'id': 'gemini-google', 'provider': 'agy'}))
        self.agy.write_text(json.dumps({'id': 'agy', 'tierLabel': 'Free'}))
        before = {path.name: path.read_bytes() for path in cache.iterdir()}

        def shown():
            return {(item['file'], item.get('mainframe', False)) for item in self.run_script(MAINFRAME / 'agents_usage.py')}

        other = {('agy.json', False), ('gemini-google.json', False), ('gemini-other.json', True),
                 ('different-name.json', True)}
        all_cards = other | {(ident + '.json', True) for ident in legacy}
        team_card = {(team_cache.name, True)}
        self.assertEqual(shown(), all_cards)
        history = Path(self.env['XDG_STATE_HOME']) / 'mainframe/usage-history.json'
        saved_history = history.read_bytes()
        for data in ('{', json.dumps({'accounts': [ACCOUNT, {}]}),
                     json.dumps({'accounts': [{**ACCOUNT, 'command': []}]}),
                     json.dumps({'accounts': [{**ACCOUNT, 'provider': 'codex', 'dir': '/example'}]})):
            config.write_text(data)
            self.assertEqual(shown(), all_cards)
        config.write_text(json.dumps({'accounts': [ACCOUNT]}))
        self.assertEqual(shown(), other | team_card)
        for ident in legacy:
            config.write_text(json.dumps({'accounts': [ACCOUNT, {**ACCOUNT, 'id': ident}]}))
            self.assertEqual(shown(), other | team_card | {(ident + '.json', True)})
        config.write_text(json.dumps({'accounts': []}))
        self.assertEqual(shown(), all_cards)
        self.assertEqual({path.name: path.read_bytes() for path in cache.iterdir()}, before)
        self.assertEqual(history.read_bytes(), saved_history)

        config.write_text(json.dumps({'accounts': [ACCOUNT]}))
        (cache / 'gemini-shelby.json').write_text(json.dumps({'id': 'gemini-shelby', 'provider': 'agy'}))
        (cache / 'gemini-google.json').write_text(json.dumps({'id': 'reused', 'provider': 'command'}))
        self.assertEqual(shown(), all_cards | team_card)

        config.write_text(json.dumps({'accounts': []}))
        for record in ({'id': ACCOUNT['id'], 'provider': 'agy'}, {'id': 'reused-team', 'provider': 'command'}):
            with self.subTest(record=record):
                team_cache.write_text(json.dumps(record))
                self.assertEqual(shown(), all_cards | team_card)
