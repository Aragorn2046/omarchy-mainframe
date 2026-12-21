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
FALLBACK = ("No fresh quota readings are available. "
            "Google's Antigravity CLI currently omits per-user quota values and reset dates for Team Premium.")


class GeminiTeamPlanTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'),
                        XDG_CACHE_HOME=str(root / 'cache'), XDG_CONFIG_HOME=str(root / 'config'))
        self.agy = root / 'state/omarchy/agents/usage/agy.json'
        self.agy.parent.mkdir(parents=True)
        self.now = datetime.datetime.now(datetime.timezone.utc)
        self.fleet = root / plan.FLEET_PATH
        self.fleet.parent.mkdir(parents=True)
        self.usage = {
            'schema': 1, 'timezone': plan.FLEET_ZONE, 'generated_at': self.now.isoformat(),
            'days': [{'date': self.now.astimezone(ZoneInfo(plan.FLEET_ZONE)).date().isoformat(),
                      'tokens': 123, 'input': 100, 'output': 23}],
            'partial': False, 'missing': [], 'cost_usd': 0.12,
        }
        self.reset = (self.now + datetime.timedelta(hours=1)).isoformat()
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
        self.assertNotIn('geminiUsage', result)

    def test_default_reads_only_the_private_bounded_local_export(self):
        with patch.dict(os.environ, self.env), patch.object(plan, 'read_fleet_ssh') as ssh:
            self.assertIsNone(plan.fleet_source(None))
            self.fleet.write_text(json.dumps(self.usage))
            self.fleet.chmod(0o644)
            self.assertIsNone(plan.fleet_source(None))
            self.fleet.chmod(0o600)
            self.assertEqual(plan.fleet_usage(plan.fleet_source(None), self.now), self.usage)
            self.fleet.write_bytes(b' ' * (plan.MAX_BYTES + 1))
            self.assertIsNone(plan.fleet_source(None))
            other = self.fleet.with_suffix('.other')
            self.fleet.rename(other)
            self.fleet.symlink_to(other.name)
            self.assertIsNone(plan.fleet_source(None))
            self.fleet.unlink()
            os.mkfifo(self.fleet, 0o600)
            self.assertIsNone(plan.fleet_source(None))
            ssh.assert_not_called()

    def test_remote_fleet_payload_reaches_the_normal_account_cache(self):
        alias = 'usage-peer'
        remote_home = Path(self.env['HOME']) / 'remote'
        remote_fleet = remote_home / plan.FLEET_PATH
        remote_fleet.parent.mkdir(parents=True)
        ssh = self.fleet.parent / 'ssh'
        args = ssh.with_suffix('.args')
        ssh.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" >> "{args}"\n'
                       'for arg in "$@"; do remote=$arg; done\n'
                       f'HOME="{remote_home}" exec /bin/sh -c "$remote"\n')
        ssh.chmod(0o700)
        self.env['PATH'] = str(ssh.parent) + os.pathsep + self.env['PATH']
        self.fleet.write_text(json.dumps(self.usage))
        self.fleet.chmod(0o600)
        remote_usage = {**self.usage, 'partial': True, 'missing': ['cli', 'host'],
                        'days': [{'date': self.usage['days'][0]['date'], 'tokens': 456}]}
        remote_fleet.write_text(json.dumps({**remote_usage, 'partial': False,
                                           'missing': ['cli', 'private collector detail', 'host'],
                                           'days': [{**remote_usage['days'][0], 'extra': 'private day detail'}],
                                           'extra': {'text': 'private export detail'}}))
        remote_fleet.chmod(0o600)
        with patch.dict(os.environ, self.env):
            stdout = plan.read_fleet_ssh(alias)
        self.assertEqual(json.loads(stdout), remote_usage)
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
        argv = args.read_text().splitlines()
        self.assertEqual(argv.count(alias), 1)
        self.assertIn('BatchMode=yes', argv)
        self.assertIn('StrictHostKeyChecking=yes', argv)
        self.assertIn(plan.FLEET_PATH, args.read_text())
        remote_fleet.chmod(0o644)
        self.assert_fallback(self.run_script(READER, '--tars-ssh', alias))
        remote_fleet.chmod(0o600)
        remote_fleet.write_bytes(b' ' * (plan.MAX_BYTES + 1))
        self.assert_fallback(self.run_script(READER, '--tars-ssh', alias))
        remote_fleet.unlink()
        self.assert_fallback(self.run_script(READER, '--tars-ssh', alias))

    def test_rejects_symlinked_export_paths_locally_and_remotely(self):
        self.fleet.write_text(json.dumps(self.usage))
        self.fleet.chmod(0o600)
        for path in (self.fleet, self.fleet.parent, self.fleet.parent.parent):
            with self.subTest(path=path.name):
                target = path.with_suffix('.real')
                path.rename(target)
                path.symlink_to(target.name, target_is_directory=target.is_dir())
                self.assert_fallback(self.run_script(READER))
                remote = subprocess.run(['/bin/sh', '-c', plan.remote_fleet_command()], env=self.env,
                                        check=True, capture_output=True, timeout=5)
                self.assertEqual(remote.stdout, b'')
                path.unlink()
                target.rename(path)

    def test_requires_reading_user_to_own_each_cache_component(self):
        self.fleet.write_text(json.dumps(self.usage))
        self.fleet.chmod(0o600)
        fstat = os.fstat
        for path in (self.fleet, self.fleet.parent, self.fleet.parent.parent):
            with self.subTest(path=path.name):
                inode = path.stat().st_ino

                def foreign_owner(fd):
                    info = fstat(fd)
                    if info.st_ino == inode:
                        return SimpleNamespace(st_uid=os.geteuid() + 1, st_mode=info.st_mode, st_size=info.st_size)
                    return info

                with patch.dict(os.environ, self.env), patch.object(os, 'fstat', side_effect=foreign_owner):
                    self.assertIsNone(plan.read_fleet_file())

    def test_command_defaults_to_local_even_with_ssh_config(self):
        config = Path(self.env['HOME']) / '.ssh/config'
        config.parent.mkdir()
        config.write_text('Host usage-peer\n')
        self.fleet.write_text(json.dumps(self.usage))
        self.fleet.chmod(0o600)
        self.assertEqual(self.run_script(READER)['geminiUsage'], self.usage)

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
                self.assertIsNone(plan.fleet_usage(json.dumps({**self.usage, **invalid}).encode(), self.now))

    def test_remote_and_desktop_reject_incompatible_shapes_before_caching(self):
        invalid = {**self.usage, 'missing': [{'text': 'private collector detail'}]}
        self.fleet.write_text(json.dumps(invalid))
        self.fleet.chmod(0o600)
        remote = subprocess.run(['/bin/sh', '-c', plan.remote_fleet_command()], env=self.env,
                                check=True, capture_output=True, timeout=5)
        self.assertEqual(remote.stdout, b'')

        ssh = self.fleet.parent / 'ssh'
        ssh.write_text(f'#!/bin/sh\ncat "{self.fleet}"\n')
        ssh.chmod(0o700)
        self.env['PATH'] = str(ssh.parent) + os.pathsep + self.env['PATH']
        self.assert_fallback(self.run_script(READER, '--tars-ssh', 'usage-peer'))
        self.fleet.write_text(json.dumps({**self.usage, 'missing': ['api', 'private detail'], 'extra': 'private'}))
        result = self.run_script(READER, '--tars-ssh', 'usage-peer')
        self.assertEqual(result['geminiUsage'], {**self.usage, 'partial': True, 'missing': ['api']})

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
        self.assertEqual(wrapped['authHelpText'], FALLBACK)
        for field in ('tierLabel', 'accountName', 'usageStatusText', 'modelUsage'):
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
