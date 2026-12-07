import datetime
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import random
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('jev_collect', ROOT / 'collect.py')
c = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(c)
UTC = datetime.timezone.utc
NOW = datetime.datetime(2026, 3, 3, 12, 0, tzinfo=UTC)
KEYS = {'v', 'present', 'status', 'scanned_at', 'day_utc', 'month_utc', 'complete',
        'monthly_cap_usd', 'cap_source', 'month_to_date_usd', 'today', 'days', 'error', 'skipped_lines', 'incomplete_reason'}


def reference(rows, now):
    """Independent Jev-style --since summary for each UTC day and month."""
    dates = [(now.date() - datetime.timedelta(days=i)).isoformat() for i in range(6, -1, -1)]
    daily = {date: {'groups': set(), 'cached': set(), 'denied': set(), 'calls': 0, 'cost': []} for date in dates}
    monthly = []
    for index, row in enumerate(rows):
        try:
            if not isinstance(row['ts'], str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})', row['ts']):
                continue
            value = re.sub(r'(\.\d{6})\d+', r'\1', row['ts']).replace('Z', '+0000')
            stamp = datetime.datetime.strptime(value, '%Y-%m-%dT%H:%M:%S.%f%z' if '.' in value else '%Y-%m-%dT%H:%M:%S%z').astimezone(UTC)
        except (KeyError, ValueError, TypeError):
            continue
        try:
            cost = row.get('cost_usd', 0)
            if type(cost) not in (int, float) or not math.isfinite(cost) or cost < 0:
                cost = None
        except (ValueError, TypeError, OverflowError):
            cost = None
        if stamp.year == now.year and stamp.month == now.month and row.get('mock') is False and cost is not None and cost >= 0:
            monthly.append(cost)
        day = daily.get(stamp.date().isoformat())
        if day is None:
            continue
        group = row.get('decision_group')
        key = ('group', group) if 'n_calls' in row and group else ('row', index)
        day['groups'].add(key)
        if row.get('status') in ('cached', 'denied'):
            day[row['status']].add(key)
        try:
            day['calls'] += max(0, int(row['n_calls'])) if 'n_calls' in row else 1
        except (ValueError, TypeError, OverflowError):
            pass
        if cost is not None:
            day['cost'].append(cost)
    current = daily[dates[-1]]
    return {'month_to_date_usd': round(math.fsum(monthly), 9),
            'today': {'decisions': len(current['groups']), 'provider_calls': current['calls'],
                      'cached': len(current['cached']), 'denied': len(current['denied']),
                      'cost_usd': round(math.fsum(current['cost']), 9)},
            'days': [{'date': date, 'decisions': len(daily[date]['groups'])} for date in dates]}


class JevProbe(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.env = {'HOME': str(self.home), 'XDG_CONFIG_HOME': str(self.home / 'config'), 'PATH': ''}
        self.manifest = self.home / 'config/mainframe/jev.json'
        self.state = self.home / 'state'
        self.ledger = self.state / 'ledger.jsonl'

    def file(self, path, text=''):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')
        path.chmod(0o600)
        return path

    def manifest_data(self, data):
        self.file(self.manifest, json.dumps(data))

    def rows(self, rows, partial=None):
        text = ''.join(json.dumps(row, separators=(',', ':')) + '\n' for row in rows)
        if partial is not None:
            text += partial
        self.file(self.ledger, text)
        self.env['JEV_STATE_DIR'] = str(self.state)

    def discover(self):
        return c.jev_discover(home=self.home, env=self.env)

    def scan(self):
        return c.jev_scan(now=NOW, home=self.home, env=self.env)

    def test_shared_record_fixtures(self):
        fixtures = json.loads((ROOT / 'tests/fixtures/jev/records.json').read_text(encoding='utf-8'))
        for case in fixtures:
            with self.subTest(case=case['name']):
                self.assertEqual(c._jev_valid_record(case['record']), case['valid'])

    def test_discovery_precedence_and_home_expansion(self):
        paths = [self.home / name for name in ('env.jsonl', 'manifest.jsonl', 'env-state/ledger.jsonl', 'manifest-state/ledger.jsonl')]
        for path in paths:
            self.file(path)
        self.manifest_data({'ledger': '~/manifest.jsonl', 'state_dir': '~/manifest-state'})
        self.env.update(JEV_LEDGER='~/env.jsonl', JEV_STATE_DIR='~/env-state')
        self.assertEqual(self.discover()['ledger'], str(paths[0]))
        self.assertEqual(c.jev_discover(env=self.env)['ledger'], str(paths[0]))
        del self.env['JEV_LEDGER']
        self.assertEqual(self.discover()['ledger'], str(paths[1]))
        self.manifest_data({'state_dir': '~/manifest-state'})
        self.assertEqual(self.discover()['ledger'], str(paths[2]))
        del self.env['JEV_STATE_DIR']
        self.assertEqual(self.discover()['ledger'], str(paths[3]))

    def test_invalid_path_forms_are_unset(self):
        for value in ('relative', '~', '~other/file', '$HOME/file', '/tmp/$VAR/file', '', 'x' * 4097, '/x\0y'):
            with self.subTest(value=value[:25]):
                self.env['JEV_LEDGER'] = value
                self.assertEqual(self.discover()['status'], 'absent')
        self.env['JEV_STATE_DIR'] = 'relative'
        self.assertEqual(self.discover()['status'], 'absent')

    def test_manifest_unsafe_or_invalid(self):
        for text, mode in (('{}', 0o620), ('[]', 0o600), ('{' + ' ' * 65536 + '}', 0o600),
                           ('{"x":' + '[' * 129 + '0' + ']' * 129 + '}', 0o600)):
            with self.subTest(length=len(text), mode=mode):
                self.file(self.manifest, text).chmod(mode)
                result = self.discover()
                self.assertEqual((result['status'], result['error']), ('error', 'manifest_invalid'))
        self.file(self.manifest, '{}')
        original = c.os.stat
        def foreign(path, *args, **kwargs):
            info = original(path, *args, **kwargs)
            if os.fspath(path) == str(self.manifest):
                fields = list(info)
                fields[4] = os.getuid() + 1
                return os.stat_result(fields)
            return info
        with mock.patch.object(c.os, 'stat', side_effect=foreign):
            self.assertEqual(self.discover()['error'], 'manifest_invalid')
        self.file(self.ledger)
        self.env['JEV_LEDGER'] = str(self.ledger)
        self.manifest.chmod(0o666)
        self.assertEqual(self.discover()['status'], 'ok')

    def test_ledger_safety_and_symlink_swap(self):
        self.file(self.ledger)
        link = self.home / 'link'
        link.symlink_to(self.ledger)
        self.env['JEV_LEDGER'] = str(link)
        self.assertEqual(self.discover()['status'], 'ok')
        self.ledger.chmod(0o620)
        self.assertEqual(self.discover()['error'], 'ledger_unsafe')
        self.ledger.chmod(0o600)
        original = c.os.fstat
        def swapped(fd):
            info = original(fd)
            fields = list(info)
            fields[1] += 1
            return os.stat_result(fields)
        with mock.patch.object(c.os, 'fstat', side_effect=swapped):
            self.assertEqual(self.discover()['error'], 'ledger_unsafe')
        self.env['JEV_LEDGER'] = str(self.home / 'missing')
        self.assertEqual(self.discover()['error'], 'ledger_unreadable')
        self.env['JEV_LEDGER'] = str(self.state)
        self.assertEqual(self.discover()['error'], 'ledger_unsafe')

    def test_fifo_swap_does_not_block(self):
        self.file(self.ledger)
        fifo = self.state / 'replacement'
        os.mkfifo(fifo, 0o600)
        original_open = os.open
        def swap(path, flags, *args):
            self.assertTrue(flags & os.O_NONBLOCK)
            os.replace(fifo, self.ledger)
            return original_open(path, flags, *args)
        with mock.patch.object(c.os, 'open', side_effect=swap):
            self.assertEqual(c._jev_open(str(self.ledger)), (None, 'ledger_unsafe'))
        self.assertEqual(c._jev_open(str(self.ledger)), (None, 'ledger_unsafe'))
        self.file(self.home / 'regular')
        fd, error = c._jev_open(str(self.home / 'regular'))
        try:
            self.assertIsNone(error)
            self.assertFalse(c.fcntl.fcntl(fd, c.fcntl.F_GETFL) & os.O_NONBLOCK)
        finally:
            os.close(fd)

    def test_absent_and_cli_only(self):
        self.assertEqual(self.scan(), {'v': 1, 'present': False, 'status': 'absent'})
        cli = self.file(self.home / '.local/bin/jev')
        self.assertEqual(self.scan()['status'], 'absent')
        cli.chmod(0o700)
        result = self.scan()
        self.assertEqual(result['status'], 'unconfigured')
        self.assertEqual(set(result), KEYS)
        self.assertIsNone(result['today'])
        self.assertEqual(self.discover()['status'], 'unconfigured')

    def test_cli_must_be_an_executable_regular_file(self):
        cli = self.home / 'custom/jev'
        cli.mkdir(parents=True)
        self.env['PATH'] = str(cli.parent)
        self.assertEqual(c._jev_presence(self.home, self.env), ('absent', None))
        cli.rmdir()
        self.file(cli).chmod(0o600)
        self.assertEqual(c._jev_presence(self.home, self.env), ('absent', None))
        cli.chmod(0o700)
        self.assertEqual(c._jev_presence(self.home, self.env), ('unconfigured', None))

    def test_cli_ignores_empty_and_relative_path_entries(self):
        self.file(self.home / 'jev').chmod(0o700)
        self.file(self.home / 'relative/jev').chmod(0o700)
        original_cwd = os.getcwd()
        self.addCleanup(os.chdir, original_cwd)
        os.chdir(self.home)
        isfile = os.path.isfile
        # Do not depend on whether this machine happens to have /usr/bin/jev.
        with mock.patch.object(c.os.path, 'isfile', side_effect=lambda path: path != '/usr/bin/jev' and isfile(path)):
            for path in (':/usr/bin', 'relative:/usr/bin', '.:/usr/bin'):
                with self.subTest(path=path):
                    self.env['PATH'] = path
                    self.assertFalse(c._jev_cli_exists(self.home, self.env))
                    self.assertEqual(c._jev_presence(self.home, self.env), ('absent', None))
                    self.assertEqual(self.discover()['status'], 'absent')

    def test_cap_precedence_and_invalid_values(self):
        self.file(self.ledger)
        self.file(self.state / 'config.json', '{"monthly_cap_usd": 30}')
        self.env.update(JEV_STATE_DIR=str(self.state), JEV_MONTHLY_CAP_USD='40')
        self.manifest_data({'state_dir': str(self.state), 'monthly_cap_usd': 20})
        self.assertEqual((self.scan()['monthly_cap_usd'], self.scan()['cap_source']), (40.0, 'env'))
        del self.env['JEV_MONTHLY_CAP_USD']
        self.assertEqual((self.scan()['monthly_cap_usd'], self.scan()['cap_source']), (30.0, 'config'))
        self.file(self.state / 'config.json', '{}')
        self.assertEqual((self.scan()['monthly_cap_usd'], self.scan()['cap_source']), (20.0, 'manifest'))
        self.manifest_data({})
        self.file(self.state / 'config.json', '{"monthly_cap_usd": 30}')
        self.assertEqual((self.scan()['monthly_cap_usd'], self.scan()['cap_source']), (30.0, 'config'))
        self.file(self.state / 'config.json', '{}')
        self.assertEqual((self.scan()['monthly_cap_usd'], self.scan()['cap_source']), (10.0, 'default'))
        self.manifest_data({'state_dir': str(self.state), 'monthly_cap_usd': 10})
        self.assertEqual((self.scan()['monthly_cap_usd'], self.scan()['cap_source']), (10.0, 'manifest'))
        self.manifest_data({})
        self.env.pop('JEV_STATE_DIR')
        self.env['JEV_LEDGER'] = str(self.ledger)
        self.assertIsNone(self.scan()['monthly_cap_usd'])
        for value in ('-1', 'NaN', 'Infinity', '', 'oops', '1e10000'):
            self.env['JEV_MONTHLY_CAP_USD'] = value
            self.assertIsNone(self.scan()['monthly_cap_usd'])
        self.env.pop('JEV_MONTHLY_CAP_USD')
        self.manifest_data({'monthly_cap_usd': True})
        self.assertIsNone(self.scan()['monthly_cap_usd'])
        self.manifest_data({})
        self.env['JEV_STATE_DIR'] = str(self.state)
        self.file(self.state / 'config.json', 'bad')
        self.assertIsNone(self.scan()['monthly_cap_usd'])
        self.file(self.state / 'config.json', '{"monthly_cap_usd": 30}').chmod(0o622)
        self.assertIsNone(self.scan()['monthly_cap_usd'])

    def test_counting_utc_group_legacy_and_mock(self):
        rows = [
            {'ts': '2026-03-03T01:00:00Z', 'decision_group': 'secret-group', 'n_calls': 2, 'status': 'cached', 'cost_usd': 1, 'mock': False},
            {'ts': '2026-03-03T02:00:00Z', 'decision_group': 'secret-group', 'n_calls': 3, 'status': 'cached', 'cost_usd': 2, 'mock': True},
            {'ts': '2026-03-03T03:00:00Z', 'decision_group': 'secret-group', 'n_calls': -1, 'status': 'denied', 'cost_usd': 3, 'mock': False},
            {'ts': '2026-03-03T04:00:00Z', 'decision_group': 'secret-group', 'status': 'denied', 'cost_usd': 4, 'mock': False},
            {'ts': '2026-03-03T05:00:00Z', 'n_calls': 'bad', 'status': 'cached', 'cost_usd': 5, 'mock': False},
            {'ts': '2026-03-03T06:00:00Z', 'decision_group': '', 'n_calls': 2, 'status': 'denied', 'cost_usd': 6, 'mock': None},
            {'ts': '2026-03-04T00:30:00+02:00', 'n_calls': 1, 'cost_usd': 7, 'mock': False},
            {'ts': '2026-03-01T00:30:00+02:00', 'n_calls': 1, 'cost_usd': 8, 'mock': False},
            {'ts': 'bad', 'n_calls': 100, 'cost_usd': 1000, 'mock': False},
        ]
        self.rows(rows)
        result = self.scan()
        self.assertFalse(result['complete'])
        self.assertEqual(result['skipped_lines'], 1)
        self.assertEqual(result['today'], {'decisions': 5, 'provider_calls': 9, 'cached': 2, 'denied': 3, 'cost_usd': 28.0})
        self.assertEqual(result['month_to_date_usd'], 20.0)
        self.assertEqual(result['days'][-4]['date'], '2026-02-28')
        self.assertEqual(result['days'][-4]['decisions'], 1)
        self.assertEqual(set(result), KEYS)
        self.assertNotIn('secret-group', json.dumps(result))
        self.assertNotIn(str(self.home), json.dumps(result))

    def test_invalid_costs_and_exact_false(self):
        rows = [{'ts': '2026-03-03T00:00:00Z', 'mock': False, 'cost_usd': -1},
                {'ts': '2026-03-03T00:00:00Z', 'mock': False, 'cost_usd': 'Infinity'},
                {'ts': '2026-03-03T00:00:00Z', 'mock': False, 'cost_usd': 'bad'},
                {'ts': '2026-03-03T00:00:00Z', 'mock': 0, 'cost_usd': 5},
                {'ts': '2026-03-03T00:00:00Z', 'mock': False, 'cost_usd': 0.1}]
        self.rows(rows)
        result = self.scan()
        self.assertFalse(result['complete'])
        self.assertEqual(result['month_to_date_usd'], 0.1)
        self.assertEqual(result['today']['cost_usd'], 5.1)
        self.assertEqual(result['skipped_lines'], 3)
        json.dumps(result, allow_nan=False)

    def test_each_bad_cost_marks_a_single_relevant_row_incomplete(self):
        for value in (-1, 'bad', '1.0', None, True):
            with self.subTest(value=value):
                self.rows([{'ts': '2026-03-03T00:00:00Z', 'mock': False, 'cost_usd': value}])
                result = self.scan()
                self.assertFalse(result['complete'])
                self.assertEqual(result['skipped_lines'], 1)
                self.assertEqual(result['today']['decisions'], 1)
                self.assertEqual(result['today']['cost_usd'], 0)
                self.assertEqual(result['month_to_date_usd'], 0)
        self.file(self.ledger, '{"ts":"2026-03-03T00:00:00Z","mock":false,"cost_usd":1e309}\n')
        result = self.scan()
        self.assertFalse(result['complete'])
        self.assertEqual(result['skipped_lines'], 1)

    def test_bad_cost_on_uncounted_mock_row_does_not_invalidate_scan(self):
        now = datetime.datetime(2026, 3, 20, 12, 0, tzinfo=UTC)
        row = {'ts': '2026-03-01T00:00:00Z', 'mock': True, 'cost_usd': 'bad'}
        self.rows([row])
        result = c.jev_scan(now=now, home=self.home, env=self.env)
        self.assertTrue(result['complete'])
        self.assertEqual(result['skipped_lines'], 0)
        self.rows([dict(row, mock=False)])
        result = c.jev_scan(now=now, home=self.home, env=self.env)
        self.assertFalse(result['complete'])
        self.assertEqual(result['skipped_lines'], 1)

    def test_timestamp_variants_and_bad_or_missing_timestamps_match_reference(self):
        stamps = ['2026-03-03T00:00:00Z', '2026-03-03T00:00:00.1Z',
                  '2026-03-03T00:00:00.123456Z', '2026-03-03T00:00:00.123456789Z',
                  '2026-03-03T00:00:00+0000', '2026-03-03T01:00:00+01:00',
                  '2026-03-02T23:00:00-0100']
        rows = [{'ts': stamp, 'n_calls': 1, 'mock': False, 'cost_usd': 0.1} for stamp in stamps]
        rows += [{'ts': 'bad'}, {'n_calls': 8}, {'ts': '2026-02-30T00:00:00Z'},
                 {'ts': '2026-03-03T00:00:00'}, {'ts': '2026-03-03T00:00:00.1234567890Z'},
                 {'ts': '2026-03-03T00:00:00+2460'}]
        random.Random(913).shuffle(rows)
        self.rows(rows)
        result = self.scan()
        self.assertFalse(result['complete'])
        self.assertEqual(result['skipped_lines'], 6)
        for key, value in reference(rows, NOW).items():
            self.assertEqual(result[key], value, key)
        for stamp in stamps:
            self.assertIsNotNone(c._jev_timestamp(stamp), stamp)
        for stamp in stamps + ['2020-02-30T00:00:00Z', '2020-01-01X00:00:00Z',
                               '2020-01-01T00:00:00.1234567890Z', '2020-01-01T00:00:00+12:60',
                               '2020-01-01T00:00:00-00:00', '2020-01-01T00:00:00.123456789+0000']:
            self.assertEqual(c._jev_prefix_timestamp(stamp.encode('ascii')), c._jev_timestamp(stamp), stamp)

    def test_corruption_requires_adjacent_timestamp_in_margin(self):
        current = json.dumps({'ts': '2026-03-03T00:00:00Z'})
        margin = json.dumps({'ts': '2026-02-24T00:00:00Z'})
        old = json.dumps({'ts': '2020-01-01T00:00:00Z'})
        corrupt = ['bad', '[]', json.dumps([{'ts': '2026-03-03T00:00:00Z'}]),
                   '{"ts":"bad","bad":}', 'x' * 200]
        cases = [([old] + corrupt + [old], 1), ([old] + corrupt + [current], 5),
                 ([current] + corrupt + [old], 5), (corrupt + [margin], 5),
                 ([margin] + corrupt, 5), (corrupt + [old], 1), ([old] + corrupt, 1),
                 (corrupt, 5)]
        self.env['JEV_STATE_DIR'] = str(self.state)
        for lines, skipped in cases:
            with self.subTest(lines=[line[:20] for line in lines]):
                self.file(self.ledger, '\n'.join(lines) + '\n')
                with mock.patch.object(c, '_JEV_LINE_LIMIT', 128), mock.patch.object(c, '_JEV_CHUNK_SIZE', 31):
                    result = self.scan()
                self.assertEqual(result['skipped_lines'], skipped)
                self.assertEqual(result['complete'], skipped == 0)

    def test_unreadable_timestamp_prefixes_and_neighbours(self):
        old = '{"ts":"2020-01-01T00:00:00Z"}'
        current = '{"ts":"2026-03-03T00:00:00Z"}'
        malformed_current = '{"ts":"2026-03-03T00:00:00Z","bad":}'
        reordered_current = '{"extra":1,"ts":"2026-03-03T00:00:00Z","bad":}'
        invalid = '{"ts":"not-a-time"}'
        cases = [([malformed_current], 1), ([old, malformed_current, malformed_current], 2),
                 ([old, invalid, old], 0), ([current, invalid, current], 1),
                 ([old, malformed_current, old], 1), ([old, reordered_current, old], 1), ([invalid], 1)]
        self.env['JEV_STATE_DIR'] = str(self.state)
        for lines, skipped in cases:
            with self.subTest(lines=lines):
                self.file(self.ledger, '\n'.join(lines) + '\n')
                result = self.scan()
                self.assertEqual(result['skipped_lines'], skipped)
                self.assertEqual(result['complete'], skipped == 0)

    def test_old_prefix_skips_json_and_syntax_checks(self):
        old_lines = [b'{"ts":"2020-01-01T00:00:00Z","value":1}',
                     b'{"ts":"2020-01-01T00:00:00Z","broken":}',
                     b'{"ts":"2020-01-01T00:00:00Z"',
                     b'{"ts":"2026-02-23T23:59:59.999999Z","bad":"\xff"}']
        checked_lines = [b'[{"ts":"2020-01-01T00:00:00Z"}]',
                         b'{"nested":{"ts":"2020-01-01T00:00:00Z"},"ts":"2026-03-03T00:00:00Z"}',
                         b'{"value":1,"ts":"2026-03-03T00:00:00Z"}',
                         b'{"ts":"2020-01-01T00:00:00Z","ts":"2026-03-03T00:00:00Z"}',
                         b'{"message":"\\"ts\\":\\"2020-01-01T00:00:00Z\\"","ts":"2026-03-03T00:00:00Z"}',
                         b'{"ts":"2026-02-24T01:00:00+01:00"}',
                         b'{"ts":"2026-03-03T00:00:00Z"}',
                         b'{"ts":"bad"}', b'{"no_ts":1}',
                         b'{"ts":"2026-03-03T00:00:00Z","broken":}',
                         b'{"padding":"' + b'x' * 260 + b'","ts":"2020-01-01T00:00:00Z"}']
        data = b'\n'.join(old_lines + checked_lines) + b'\n'
        state = {'complete': True, 'skipped_lines': 0}
        cutoff = datetime.datetime(2026, 2, 24, tzinfo=UTC)
        with mock.patch.object(c.json, 'loads', wraps=c.json.loads) as loads, \
                mock.patch.object(c, '_usage_json_depth_ok', wraps=c._usage_json_depth_ok) as depth:
            rows = list(c._jev_rows(io.BytesIO(data), len(data), cutoff, state))
        checked_text = [line.decode('utf-8') for line in checked_lines]
        self.assertEqual([call.args[0] for call in loads.call_args_list], checked_text)
        self.assertEqual([call.args[0] for call in depth.call_args_list], checked_text)
        self.assertEqual([row['ts'] for _, row, _ in rows],
                         ['2026-03-03T00:00:00Z'] * 4 + ['2026-02-24T01:00:00+01:00', '2026-03-03T00:00:00Z'])
        self.assertEqual(state, {'complete': False, 'skipped_lines': 4, 'incomplete_reason': 'unreadable_lines'})

    def test_oversized_old_prefixes_follow_readable_neighbours(self):
        current = b'{"ts":"2026-03-03T00:00:00Z"}'
        old = b'{"ts":"2020-01-01T00:00:00Z","broken":"' + b'x' * 400
        late_old = b' ' * 135 + b'{"ts":"2020-01-01T00:00:00Z","broken":"' + b'x' * 400
        oversized_corrupt = b'x' * 400
        data = b'\n'.join([current, old, late_old, current, oversized_corrupt, current]) + b'\n'
        state = {'complete': True, 'skipped_lines': 0}
        cutoff = datetime.datetime(2026, 2, 24, tzinfo=UTC)
        with mock.patch.object(c, '_JEV_LINE_LIMIT', 128), mock.patch.object(c, '_JEV_CHUNK_SIZE', 31), \
                mock.patch.object(c.json, 'loads', wraps=c.json.loads) as loads:
            rows = list(c._jev_rows(io.BytesIO(data), len(data), cutoff, state))
        self.assertEqual(loads.call_count, 3)
        self.assertTrue(all(call.args[0] == current.decode('ascii') for call in loads.call_args_list))
        self.assertEqual(len(rows), 3)
        self.assertEqual(state, {'complete': False, 'skipped_lines': 3, 'incomplete_reason': 'unreadable_lines'})

    def test_skipped_old_prefix_breaks_corrupt_neighbour_runs(self):
        current = '{"ts":"2026-03-03T00:00:00Z"}'
        old = '{"ts":"2020-01-01T00:00:00Z"}'
        old_broken = '{"ts":"2020-01-01T00:00:00Z","bad":}'
        cases = [([current, 'bad', old_broken, 'bad', old], 1),
                 ([old, 'bad', old_broken, 'bad', current], 1),
                 ([current, old_broken, 'bad', old], 0),
                 ([old, 'bad', old_broken, current], 0)]
        self.env['JEV_STATE_DIR'] = str(self.state)
        for lines, skipped in cases:
            with self.subTest(lines=lines):
                self.file(self.ledger, '\n'.join(lines) + '\n')
                result = self.scan()
                self.assertEqual(result['skipped_lines'], skipped)
                self.assertEqual(result['complete'], skipped == 0)

    def test_partial_trailing_line_and_out_of_order(self):
        rows = [{'ts': '2026-02-23T23:59:59Z', 'n_calls': 1},
                {'ts': '2026-02-25T01:00:00Z', 'n_calls': 1},
                {'ts': '2026-02-24T23:00:00Z', 'n_calls': 1},
                {'ts': '2026-02-26T01:00:00Z', 'n_calls': 1},
                {'ts': '2026-02-25T23:00:00Z', 'n_calls': 1},
                {'ts': '2026-03-03T01:00:00Z', 'n_calls': 1}]
        self.rows(rows, partial='{"ts":"2026-03-03T01:00:00Z","n_calls":55}')
        with mock.patch.object(c, '_JEV_CHUNK_SIZE', 37):
            result = self.scan()
        self.assertTrue(result['complete'])
        self.assertEqual(result['days'][1]['decisions'], 1)
        self.assertEqual(result['today']['provider_calls'], 1)

    def test_old_row_between_current_rows_and_consecutive_old_cutoff(self):
        current = {'ts': '2026-03-03T01:00:00Z', 'n_calls': 1, 'mock': False, 'cost_usd': 1}
        old = {'ts': '2020-01-01T00:00:00Z', 'n_calls': 1}
        self.rows([current, old, current])
        with mock.patch.object(c, '_JEV_CHUNK_SIZE', 31):
            result = self.scan()
        self.assertEqual(result['today']['decisions'], 2)
        self.assertEqual(result['month_to_date_usd'], 2)
        rows = [current] + [old] * 2000 + [current]
        self.rows(rows)
        result = self.scan()
        self.assertTrue(result['complete'])
        for key, value in reference(rows, NOW).items():
            self.assertEqual(result[key], value, key)
        self.assertEqual(result['today']['decisions'], 2)

    def test_corrupt_lines_and_unfinished_tail(self):
        current = {'ts': '2026-03-03T01:00:00Z', 'n_calls': 1}
        self.rows([current], partial='{"private":')
        result = self.scan()
        self.assertTrue(result['complete'])
        self.assertEqual(result['skipped_lines'], 0)
        with self.ledger.open('a', encoding='utf-8') as stream:
            stream.write('\n[]\n{"cost_usd":NaN}\n{"ts":"bad"}\n' + json.dumps(current) + '\n{"partial":')
        with mock.patch.object(c, '_JEV_CHUNK_SIZE', 11):
            result = self.scan()
        self.assertFalse(result['complete'])
        self.assertEqual(result['skipped_lines'], 4)
        self.assertEqual(result['incomplete_reason'], 'unreadable_lines')
        self.assertEqual(result['today']['decisions'], 2)
        self.assertNotIn('private', json.dumps(result))
        self.assertTrue(c._jev_valid_record(result))
        self.assertFalse(c._jev_valid_record(dict(result, complete=True)))
        for invalid in (-1, True, 1.5, None):
            self.assertFalse(c._jev_valid_record(dict(result, skipped_lines=invalid)))
        self.rows([current], partial='x' * 200)
        with mock.patch.object(c, '_JEV_LINE_LIMIT', 128), mock.patch.object(c, '_JEV_CHUNK_SIZE', 47):
            result = self.scan()
        self.assertTrue(result['complete'])
        self.assertEqual(result['skipped_lines'], 0)

    def test_scan_stops_at_captured_eof(self):
        first = {'ts': '2026-03-03T00:00:00Z', 'n_calls': 1}
        trailing = json.dumps({'ts': '2026-03-03T01:00:00Z', 'n_calls': 8})
        self.rows([first], partial=trailing)
        lines = c._jev_lines
        def append_after_snapshot(stream, eof, state):
            with self.ledger.open('a', encoding='utf-8') as output:
                output.write('\n' + json.dumps(first) + '\n')
            return lines(stream, eof, state)
        with mock.patch.object(c, '_jev_lines', side_effect=append_after_snapshot):
            result = self.scan()
        self.assertEqual(result['today']['provider_calls'], 1)
        self.assertEqual(self.scan()['today']['provider_calls'], 10)

    def test_each_bound_marks_incomplete(self):
        rows = [{'ts': '2026-03-03T00:00:00Z', 'decision_group': str(i), 'n_calls': 1} for i in range(12)]
        self.rows(rows)
        with mock.patch.object(c, '_JEV_GROUP_LIMIT', 2):
            result = self.scan()
            self.assertFalse(result['complete'])
            self.assertEqual(result['incomplete_reason'], 'group_limit')
            self.assertEqual(result['today']['decisions'], 2)
            self.assertEqual(result['today']['provider_calls'], 12)
        with mock.patch.object(c, '_JEV_READ_LIMIT', 256):
            result = self.scan()
            self.assertFalse(result['complete'])
            self.assertEqual(result['incomplete_reason'], 'truncated')
            self.assertGreater(result['today']['decisions'], 0)
        self.rows([rows[0], dict(rows[1], padding='x' * 300), rows[2]])
        with mock.patch.object(c, '_JEV_LINE_LIMIT', 128), mock.patch.object(c, '_JEV_CHUNK_SIZE', 47):
            result = self.scan()
            self.assertFalse(result['complete'])
            self.assertEqual(result['incomplete_reason'], 'unreadable_lines')
            self.assertEqual(result['today']['decisions'], 2)

    def test_read_limit_always_marks_discarded_bytes_incomplete(self):
        old = {'ts': '2020-01-01T00:00:00Z', 'padding': 'x' * 40}
        recent = {'ts': '2026-03-03T00:00:00Z', 'n_calls': 3, 'mock': False, 'cost_usd': 2}
        old_line = json.dumps(old, separators=(',', ':')) + '\n'
        recent_line = json.dumps(recent, separators=(',', ':')) + '\n'
        # A current row before the cut may precede older rows in the ledger.
        self.rows([recent] + [old] * 5 + [recent])
        with mock.patch.object(c, '_JEV_READ_LIMIT', len(old_line) + len(recent_line) + 10):
            result = self.scan()
        self.assertFalse(result['complete'])
        self.assertEqual(result['incomplete_reason'], 'truncated')
        self.assertEqual(result['today']['provider_calls'], 3)
        self.assertEqual(result['month_to_date_usd'], 2)
        self.rows([old] * 5 + [recent, recent, recent])
        with mock.patch.object(c, '_JEV_READ_LIMIT', len(recent_line) * 2 + 5):
            result = self.scan()
        self.assertFalse(result['complete'])
        self.assertEqual(result['incomplete_reason'], 'truncated')
        self.assertEqual(result['today']['provider_calls'], 6)
        self.assertEqual(result['month_to_date_usd'], 4)

        self.rows([recent])
        with mock.patch.object(c, '_JEV_READ_LIMIT', len(recent_line)):
            self.assertTrue(self.scan()['complete'])
        with mock.patch.object(c, '_JEV_READ_LIMIT', len(recent_line) - 1):
            self.assertEqual(self.scan()['incomplete_reason'], 'truncated')

    def test_incomplete_reason_precedence(self):
        large = {'ts': '2026-03-03T00:00:00Z', 'decision_group': 'a', 'n_calls': 1,
                 'mock': False, 'cost_usd': 1e308}
        other = dict(large, decision_group='b')
        invalid = dict(large, decision_group='c', cost_usd='bad')
        self.rows([large, other, invalid])
        result = self.scan()
        self.assertEqual(result['incomplete_reason'], 'overflow')
        self.assertEqual(result['skipped_lines'], 1)
        with mock.patch.object(c, '_JEV_GROUP_LIMIT', 1):
            result = self.scan()
        self.assertEqual(result['incomplete_reason'], 'group_limit')
        self.assertEqual(result['skipped_lines'], 1)

        prefix = {'ts': '2020-01-01T00:00:00Z', 'padding': 'x' * 200}
        self.rows([prefix, large, other, invalid])
        read_limit = self.ledger.stat().st_size - 10
        with mock.patch.object(c, '_JEV_READ_LIMIT', read_limit), mock.patch.object(c, '_JEV_GROUP_LIMIT', 1):
            result = self.scan()
        self.assertFalse(result['complete'])
        self.assertEqual(result['incomplete_reason'], 'truncated')
        self.assertEqual(result['skipped_lines'], 1)
        self.assertTrue(c._jev_valid_record(result))

        self.rows([dict(large, cost_usd=1)])
        self.assertIsNone(self.scan()['incomplete_reason'])
    def test_large_stream_matches_full_scan(self):
        old = {'ts': '2026-01-01T00:00:00Z', 'padding': 'x' * 250}
        recent = [{'ts': '2026-02-26T01:00:00Z', 'decision_group': 'a', 'n_calls': 1, 'mock': False, 'cost_usd': 0.3},
                  {'ts': '2026-03-03T01:00:00Z', 'decision_group': 'b', 'n_calls': 1, 'mock': False, 'cost_usd': 0.4}]
        self.rows([old] * 10000 + recent)
        result = self.scan()
        self.assertTrue(result['complete'])
        for key, value in reference([old] * 10000 + recent, NOW).items():
            self.assertEqual(result[key], value)
        with mock.patch.object(c, '_jev_parse_line', wraps=c._jev_parse_line) as parse:
            self.scan()
        self.assertEqual(parse.call_count, len(recent))

    def test_randomized_reference(self):
        rng = random.Random(7281)
        rows = []
        for _ in range(1500):
            stamp = NOW - datetime.timedelta(hours=rng.randrange(24 * 7))
            row = {'ts': stamp.isoformat(), 'status': rng.choice(['cached', 'denied', 'ok']),
                   'decision_group': rng.choice(['a', 'b', 'c', '', None]),
                   'cost_usd': rng.randrange(100) / 1000, 'mock': rng.choice([False, True, None])}
            if rng.randrange(5):
                row['n_calls'] = rng.choice([0, 1, 2, -3, 'invalid'])
            rows.append(row)
        rng.shuffle(rows)
        self.rows(rows)
        result = self.scan()
        self.assertTrue(result['complete'])
        for key, value in reference(rows, NOW).items():
            self.assertEqual(result[key], value, key)

    def test_randomized_chunk_boundaries(self):
        rng = random.Random(418)
        rows = [{'ts': (NOW - datetime.timedelta(hours=rng.randrange(24 * 7))).isoformat(),
                 'decision_group': rng.choice(['a', 'b', '', None]), 'n_calls': rng.randrange(3),
                 'status': rng.choice(['cached', 'denied', 'ok']), 'mock': rng.choice([False, True]),
                 'cost_usd': rng.randrange(100) / 100} for _ in range(150)]
        self.rows(rows, partial='{"ts":"2026-03-03T00:00:00Z"}')
        expected = reference(rows, NOW)
        for size in (7, 31, 127, 1024):
            with self.subTest(chunk_size=size), mock.patch.object(c, '_JEV_CHUNK_SIZE', size):
                result = self.scan()
                self.assertTrue(result['complete'])
                for key, value in expected.items():
                    self.assertEqual(result[key], value, key)

    def test_helper_real_subprocess_and_failure_paths(self):
        now = datetime.datetime.now(UTC).isoformat()
        self.rows([{'ts': now, 'n_calls': 2, 'mock': False, 'cost_usd': 0.4}])
        with mock.patch.dict(os.environ, self.env, clear=True):
            result = c.jev_probe()
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['today']['provider_calls'], 2)
        with mock.patch.object(c, '_jev_presence', return_value=('absent', None)), mock.patch.object(c, '_run_tracked') as run:
            self.assertEqual(c.jev_probe()['status'], 'absent')
            run.assert_not_called()
        with mock.patch.object(c, '_jev_presence', return_value=('unconfigured', None)), mock.patch.object(c, '_run_tracked') as run:
            self.assertEqual(c.jev_probe()['status'], 'unconfigured')
            run.assert_not_called()
        for output in ('garbage', '{"private":"ledger content"}', 'x' * (16 * 1024 + 1), '{"v":NaN}'):
            with mock.patch.object(c, '_jev_presence', return_value=('scan', None)), mock.patch.object(c, '_run_tracked', return_value=output):
                self.assertEqual(c.jev_probe()['error'], 'scan_failed')
        with mock.patch.object(c, '_jev_presence', return_value=('scan', None)), mock.patch.object(c, '_run_tracked', side_effect=subprocess.TimeoutExpired('helper', 60)):
            self.assertEqual(c.jev_probe()['error'], 'scan_timeout')
        response = json.dumps(c._jev_record('ok', NOW))
        with mock.patch.object(c, '_jev_presence', return_value=('scan', None)), \
                mock.patch.object(c, '_run_tracked', side_effect=[subprocess.TimeoutExpired('helper', 60), response]) as run:
            self.assertEqual(c.jev_probe()['error'], 'scan_timeout')
            self.assertEqual(c.jev_probe()['status'], 'ok')
            self.assertEqual(run.call_count, 2)

    def test_parent_discovery_uses_metadata_only_and_errors_do_not_start_helper(self):
        self.manifest_data({'state_dir': str(self.state)})
        response = json.dumps(c._jev_record('error', NOW, 'manifest_invalid'))
        with mock.patch.dict(os.environ, self.env, clear=True), \
                mock.patch.object(c, '_jev_json_file', side_effect=AssertionError('parent read')), \
                mock.patch.object(c, '_jev_open', side_effect=AssertionError('parent opened file')), \
                mock.patch.object(c, '_run_tracked', return_value=response) as run:
            self.assertEqual(c.jev_probe()['error'], 'manifest_invalid')
            run.assert_called_once()
        self.env['JEV_LEDGER'] = str(self.home / 'missing')
        with mock.patch.dict(os.environ, self.env, clear=True), mock.patch.object(c, '_run_tracked') as run:
            self.assertEqual(c.jev_probe()['error'], 'ledger_unreadable')
            run.assert_not_called()
        self.file(self.ledger).chmod(0o622)
        self.env['JEV_LEDGER'] = str(self.ledger)
        with mock.patch.dict(os.environ, self.env, clear=True), mock.patch.object(c, '_run_tracked') as run:
            self.assertEqual(c.jev_probe()['error'], 'ledger_unsafe')
            run.assert_not_called()

    def test_helper_uses_isolated_python_and_only_trusted_ionice(self):
        response = json.dumps(c._jev_record('error', NOW, 'scan_failed'))
        for available in ('/usr/bin/ionice', '/bin/ionice', None):
            with self.subTest(available=available), \
                    mock.patch.object(c.sys, 'platform', 'linux'), \
                    mock.patch.object(c, '_jev_presence', return_value=('scan', None)), \
                    mock.patch.object(c.os.path, 'isfile', side_effect=lambda path: path == available), \
                    mock.patch.object(c.os, 'access', return_value=True), \
                    mock.patch.object(c, '_run_tracked', return_value=response) as run:
                c.jev_probe()
                command = run.call_args.args[0]
                self.assertEqual(command[-5:], [sys.executable, '-I', '-u', '-', '--jev-scan'])
                self.assertEqual(command[:-5], [available, '-c', '3'] if available else [])

    def test_emitter_sends_absence_only_after_present(self):
        emitter = c._UsageEmitter()
        absent = c._jev_record('absent')
        present = c._jev_record('error', NOW, 'scan_failed')
        self.assertNotIn('jev', emitter.filter({'jev': absent, '_jev_generation': 1}))
        self.assertNotIn('jev', emitter.filter({'jev': absent, '_jev_generation': 1}))
        self.assertEqual(emitter.filter({'jev': present, '_jev_generation': 2})['jev'], present)
        self.assertNotIn('jev', emitter.filter({'jev': present, '_jev_generation': 2}))
        self.assertEqual(emitter.filter({'jev': absent, '_jev_generation': 3})['jev'], absent)
        self.assertNotIn('jev', emitter.filter({'jev': absent, '_jev_generation': 3}))
        self.assertNotIn('jev', emitter.filter({'jev': absent, '_jev_generation': 4}))
        filtered = emitter.filter({'jev': present, '_jev_generation': 5})
        self.assertEqual(filtered['jev'], present)
        state = {'jev': present, 'jev_generation': 2}
        with mock.patch.object(c, '_probe', state):
            c._background_probe('jev', lambda: absent)
            first_generation = state['jev_generation']
            c._background_probe('jev', lambda: absent)
        self.assertEqual(state['jev_generation'], first_generation)

    def test_once_sample_omits_absent_jev_and_private_fields(self):
        sample = {'jev': c._jev_record('absent'), '_jev_generation': 1,
                  'usage': None, '_usage_generation': 0}
        with mock.patch.object(c, 'collect_sample', return_value=sample), mock.patch.object(c, 'emit_sample') as emit:
            c.emit(True)
        self.assertEqual(emit.call_args.args[0], {'usage': None, '_usage_generation': 0})

    def test_scheduler_enabled_disabled_and_background_failure(self):
        for enabled in (True, False):
            state = {'jev': None, 'jev_at': 0, 'jev_busy': False, 'storage': [], 'storage_at': 5,
                     'windows': None, 'windows_at': 5, 'usage': None}
            env = {'MAINFRAME_JEV_SCAN': '1' if enabled else '0', 'MAINFRAME_AGENTS_SCAN': '0', 'MAINFRAME_USAGE_SCAN': '0'}
            with mock.patch.object(c, '_probe', state), mock.patch.object(c.time, 'monotonic', return_value=5), \
                    mock.patch.object(c.threading, 'Thread') as thread, mock.patch.dict(os.environ, env, clear=True):
                sample = c.slow_probes({})
            self.assertEqual(thread.called, enabled)
            self.assertIsNone(sample['jev'])
            if enabled:
                self.assertEqual(thread.call_args.kwargs['args'], ('jev', c.jev_probe))
                self.assertTrue(state['jev_busy'])
        state = {'jev': c._jev_record('absent'), 'jev_snapshot': (c._jev_record('absent'), 1),
                 'storage': [], 'storage_at': 5, 'windows': None, 'windows_at': 5, 'usage': None}
        with mock.patch.object(c, '_probe', state), mock.patch.object(c.time, 'monotonic', return_value=5), \
                mock.patch.dict(os.environ, {'MAINFRAME_JEV_SCAN': '0', 'MAINFRAME_AGENTS_SCAN': '0',
                                             'MAINFRAME_USAGE_SCAN': '0'}, clear=True):
            self.assertNotIn('jev', c._UsageEmitter().filter(c.slow_probes({})))
        state = {'jev': None}
        def fail():
            raise RuntimeError('private error')
        with mock.patch.object(c, '_probe', state):
            c._background_probe('jev', fail)
        self.assertEqual(state['jev']['error'], 'scan_failed')
        self.assertNotIn('private error', json.dumps(state['jev']))

    def test_once_cli_absent_and_configured(self):
        self.rows([{'ts': datetime.datetime.now(UTC).isoformat(), 'n_calls': 3}])
        result = subprocess.run([sys.executable, str(ROOT / 'collect.py'), '--jev-once'], env=self.env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True)
        self.assertEqual(len(result.stdout.splitlines()), 1)
        self.assertEqual(json.loads(result.stdout)['today']['provider_calls'], 3)
        self.env.pop('JEV_STATE_DIR')
        result = subprocess.run([sys.executable, str(ROOT / 'collect.py'), '--jev-once'], env=self.env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True)
        self.assertEqual(json.loads(result.stdout), {'v': 1, 'present': False, 'status': 'absent'})


if __name__ == '__main__':
    unittest.main()
