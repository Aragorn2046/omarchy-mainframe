import datetime
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


MAINFRAME = Path(__file__).resolve().parents[1]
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
