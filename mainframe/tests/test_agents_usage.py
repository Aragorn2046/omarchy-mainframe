import json
import datetime
import hashlib
import itertools
import io
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import sys

SCRIPT = Path(__file__).resolve().parents[1] / 'agents_usage.py'
sys.path.insert(0, str(SCRIPT.parent))
import config_manager

class UsageFilesTest(unittest.TestCase):
    def test_newer_anonymous_omarchy_report_keeps_verified_claude_allowance(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache/mainframe/agents'
            usage = root / 'state/omarchy/agents/usage'
            profile = root / 'profile'
            for path in (cache, usage, profile):
                path.mkdir(parents=True)
            identity = 'fixture-account'
            (profile / '.claude.json').write_text(json.dumps({'oauthAccount': {'accountUuid': identity}}))
            owner = 'claude:id:' + hashlib.sha256(('id\0' + identity).encode()).hexdigest()[:16]
            now = datetime.datetime.now(datetime.timezone.utc)
            old = now - datetime.timedelta(seconds=5)
            (cache / 'claude-team.json').write_text(json.dumps({
                'id': 'claude-team', 'provider': 'claude', 'dir': str(profile), 'accountName': 'First',
                'updatedAt': old.isoformat(), 'limitsFetchedAt': old.isoformat(), 'limits': [{'percent': 0.1}],
                'paidAllowance': {'state': 'off', 'fetched_at': int(old.timestamp() * 1000)}, 'paidOwner': owner}))
            (usage / 'claude-team.json').write_text(json.dumps({
                'id': 'claude-team', 'updatedAt': now.isoformat(), 'limitsFetchedAt': now.isoformat(),
                'limits': [{'percent': 0.9}]}))
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = json.loads(subprocess.check_output([sys.executable, str(SCRIPT)], env=env))
            row = json.loads(result[0]['raw'])
            self.assertEqual(row['paidAllowance']['state'], 'off')
            self.assertEqual(row['limits'][0]['percent'], 10)

    def test_only_a_real_account_file_owns_its_card(self):
        old, new = '2026-12-15T12:00:00Z', '2026-12-15T12:00:05Z'
        def record(ident='acct-a', updated=old, **extra):
            return {'id': ident, 'provider': 'codex', 'name': ident, 'dir': '/fixture/a', 'updatedAt': updated, **extra}
        own, other = {'acct-a.json': record()}, {'acct-b.json': record('acct-b', dir='/fixture/b')}
        parent = {'parent.json': record('parent', dir='/fixture/p', automaticAccounts=[record(), record('acct-c', dir='/fixture/c')])}
        # name: (Mainframe files, Omarchy files, expected (file, id, updatedAt, account) rows)
        cases = {
            'own newest': ({'acct-a.json': record(updated=new)}, {'codex.json': record('codex')},
                           [('acct-a.json', 'acct-a', new, 'acct-a')]),
            'Omarchy newest': ({**own, **other}, {'codex.json': record('codex', new)},
                               [('acct-b.json', 'acct-b', old, 'acct-b'), ('codex.json', 'acct-a', new, 'acct-a')]),
            'own absent': ({}, {'acct-a.json': record()}, [('acct-a.json', 'acct-a', old, None)]),
            # The same id and provider always merge, so an unmerged record has another provider.
            'unmerged': (own, {'acct-a.json': record(updated=new, provider='claude', dir='/fixture/z')},
                         [('acct-a.json', 'acct-a', old, 'acct-a'), ('acct-a.json', 'acct-a', new, None)]),
            'automatic': (parent, {}, [('acct-a.json', 'acct-a', old, None), ('acct-c.json', 'acct-c', old, None),
                                       ('parent.json', 'parent', old, 'parent')]),
            'automatic and own': ({**parent, **own}, {'codex.json': record(updated=new)},
                                  [('acct-a.json', 'acct-a', old, 'acct-a'), ('acct-c.json', 'acct-c', old, None),
                                   ('codex.json', 'acct-a', new, None), ('parent.json', 'parent', old, 'parent')]),
            'other file name': ({'acct-x.json': record()}, {}, [('acct-x.json', 'acct-a', old, None)]),
            'other file name, merged': ({'acct-x.json': record()}, {'acct-a.json': record(updated=new)},
                                        [('acct-a.json', 'acct-a', new, None)]),
            'claimed inside': ({}, {'acct-a.json': record(account='acct-a')}, [('acct-a.json', 'acct-a', old, None)]),
        }
        for name, (mainframe, omarchy, expected) in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                for folder, files in (('cache/mainframe/agents', mainframe), ('state/omarchy/agents/usage', omarchy)):
                    (root / folder).mkdir(parents=True)
                    for file, data in files.items():
                        (root / folder / file).write_text(json.dumps(data))
                env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
                result = json.loads(subprocess.check_output([sys.executable, str(SCRIPT)], env=env))
                rows = [(item['file'], json.loads(item['raw']), item.get('account')) for item in result]
                self.assertEqual(sorted(((file, raw['id'], raw['updatedAt'], account) for file, raw, account in rows), key=str), expected)

    def test_paid_cache_cannot_displace_a_newer_plan_after_login_switch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache/mainframe/agents'
            usage = root / 'state/omarchy/agents/usage'
            cache.mkdir(parents=True)
            usage.mkdir(parents=True)
            old = {'id': 'codex', 'provider': 'codex', 'dir': str(root / '.codex'), 'accountName': 'First',
                   'updatedAt': '2026-12-15T12:00:05Z', 'limitsStale': True, 'limits': [{'percent': 0.1}],
                   'paidAllowance': {'state': 'active', 'balance': '42'}}
            fresh = {**old, 'accountName': 'Second', 'updatedAt': '2026-12-15T12:00:00Z', 'limitsStale': False,
                     'limits': [{'percent': 0.9}], 'limitsFetchedAt': '2026-12-15T12:00:00Z'}
            fresh.pop('paidAllowance')
            (cache / 'codex.json').write_text(json.dumps(old))
            (usage / 'codex.json').write_text(json.dumps(fresh))
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = json.loads(subprocess.check_output([sys.executable, str(SCRIPT)], env=env))
            row = json.loads(result[0]['raw'])
            self.assertEqual(row['limits'][0]['percent'], 90)
            self.assertNotIn('paidAllowance', row)

    def test_explicit_invalid_fetch_time_does_not_create_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = root / 'state/omarchy/agents/usage'
            usage.mkdir(parents=True)
            path = usage / 'sample.json'
            history = root / 'state/mainframe/usage-history.json'
            now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
            previous = now - datetime.timedelta(minutes=1)
            record = {'id':'sample', 'name':'Sample', 'provider':'grok',
                      'updatedAt':previous.isoformat(), 'limitsFetchedAt':0,
                      'limits':[{'label':'Weekly', 'percent':0.4}]}
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            def read():
                path.write_text(json.dumps(record))
                output = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
                return json.loads(json.loads(output.stdout)[0]['raw'])['limits'][0]['history']

            self.assertEqual(read(), [])
            self.assertFalse(history.exists())
            del record['limitsFetchedAt']
            expected = [[previous.timestamp(), 40]]
            self.assertEqual(read(), expected)
            saved = json.loads(history.read_text())
            record.update(updatedAt=now.isoformat(), limitsFetchedAt=0)
            record['limits'][0]['percent'] = 0.8
            self.assertEqual(read(), expected)
            self.assertEqual(json.loads(history.read_text()), saved)
            record['limitsFetchedAt'] = (now.timestamp() - 1) * 1000
            expected.append([now.timestamp() - 1, 80])
            self.assertEqual(read(), expected)
            record.update(limitsStale=True, limitsFetchedAt=now.timestamp() * 1000)
            record['limits'][0]['percent'] = 0.9
            self.assertEqual(read(), expected)

    def test_depth_limit_precedes_json_parser_and_ignores_string_brackets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = root / 'state/omarchy/agents/usage'
            cache = root / 'cache/mainframe/agents'
            usage.mkdir(parents=True); cache.mkdir(parents=True)
            deep = '[' * 129 + '0' + ']' * 129
            (usage / 'deep.json').write_text(deep)
            (cache / 'deep-cache.json').write_text(deep)
            normal = json.dumps({'id': 'valid', 'text': '\\"' + '[' * 200 + '}' * 200})
            (usage / 'normal.json').write_text(normal)
            at_limit = '[' * 128 + '0' + ']' * 128
            (usage / 'limit.json').write_text(at_limit)
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            loads = json.loads
            def parse(raw, *args, **kwargs):
                self.assertNotEqual(raw, deep, 'deep record reached the JSON parser')
                return loads(raw, *args, **kwargs)
            with patch.dict(os.environ, env, clear=True), patch('json.loads', side_effect=parse), \
                 patch('sys.stdout', new_callable=io.StringIO) as output:
                runpy.run_path(str(SCRIPT), run_name='__main__')
            files = {item['file']: item['raw'] for item in json.loads(output.getvalue())}
            self.assertEqual(files['deep.json'], '')
            self.assertEqual(files['deep-cache.json'], '')
            self.assertEqual(files['normal.json'], normal)
            self.assertEqual(files['limit.json'], at_limit)

    def test_helper_fractions_old_cache_and_command_contract(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = root / 'state/omarchy/agents/usage'
            cache = root / 'cache/mainframe/agents'
            helpers = root / 'omarchy/bin'
            for path in (usage, cache, helpers): path.mkdir(parents=True)
            fixtures = {
                'claude': {'limits': [{'label': 'Session (5-hour)', 'percent': 0.55},
                                      {'title': 'Fable Weekly', 'percent': 0.8},
                                      {'percent': -1}, {'percent': 2}, {'percent': None}, {'percent': True}]},
                'codex': {'limits': [{'percent': value} for value in
                                     (0.4, 40, 81, 1, 150, True, False, None)]},
            }
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'),
                       XDG_CACHE_HOME=str(root / 'cache'), OMARCHY_PATH=str(root / 'omarchy'))
            with patch.dict(os.environ, env, clear=True), patch.object(config_manager, 'CACHE', cache):
                for provider, fixture in fixtures.items():
                    helper = helpers / ('omarchy-agent-usage-' + provider)
                    helper.write_text('#!/usr/bin/env python3\nprint(' + repr(json.dumps(fixture)) + ')\n')
                    helper.chmod(0o755)
                    account = {'id': provider, 'name': provider, 'provider': provider, 'dir': str(root / provider)}
                    self.assertTrue(config_manager.collect(account))
                command = {'id': 'custom', 'name': 'Custom', 'provider': 'command',
                           'command': [sys.executable, '-c', 'print(\'{"provider":"claude","limits":[{"percent":0.5},{"percent":55}]}\')']}
                self.assertTrue(config_manager.collect(command))
                self.assertEqual(json.loads((cache / 'custom.json').read_text())['provider'], 'command')
            # An old account cache has the same raw helper format, even when fresh.
            (cache / 'old.json').write_text(json.dumps({'id': 'old', 'provider': 'claude',
                                                       'limits': [{'percent': 0.55}]}))
            (usage / 'other.json').write_text(json.dumps({'id': 'other', 'limits': [{'percent': 0.8}]}))
            result = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            records = {record['id']: record for record in (json.loads(item['raw']) for item in json.loads(result.stdout))}
            # A value above 1 makes each whole record use the percentage scale.
            self.assertEqual(records['claude']['limits'][0]['percent'], 0.55)
            self.assertEqual([item.get('percent') for item in records['claude']['limits'][1:]], [0.8, None, 2, None, None])
            for index in (2, 4, 5): self.assertNotIn('percent', records['claude']['limits'][index])
            self.assertEqual(records['claude']['limits'][1]['title'], 'Fable Weekly')
            self.assertEqual([limit.get('percent') for limit in records['codex']['limits']],
                             [0.4, 40, 81, 1, 100, None, None, None])
            for limit in records['codex']['limits'][5:]: self.assertNotIn('percent', limit)
            self.assertAlmostEqual(records['old']['limits'][0]['percent'], 55)
            self.assertEqual(records['other']['limits'][0]['percent'], 80)
            self.assertEqual([item['percent'] for item in records['custom']['limits']], [0.5, 55])
            self.assertEqual(records['custom']['provider'], 'command')
            self.assertEqual(json.loads((cache / 'claude.json').read_text())['limits'][0]['percent'], 0.55)

    def test_limits_state_and_cache_values_and_repeated_reads(self):
        values = [0.4, 40, 81, 1, 150, -1, True, False, None, float('nan'), float('inf'), float('-inf')]
        # The 40, 81 and 150 make this entire record use the percentage scale.
        expected = [0.4, 40, 81, 1, 100, None, None, None, None, None, None, None]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = root / 'state/omarchy/agents/usage'
            cache = root / 'cache/mainframe/agents'
            usage.mkdir(parents=True); cache.mkdir(parents=True)
            for directory, ident in ((usage, 'state'), (cache, 'cache')):
                (directory / (ident + '.json')).write_text(json.dumps({
                    'id': ident, 'provider': 'claude',
                    'limits': [{'percent': value} for value in values]}))
            unchanged = '{ "id": "unchanged", "limits": [{"percent": 40}, {"percent": 0}] }'
            (usage / 'unchanged.json').write_text(unchanged)
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            def read():
                return subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, check=True).stdout
            first = read()
            self.assertEqual(first, read())
            items = {item['file']: item for item in json.loads(first)}
            self.assertFalse(items['state.json'].get('mainframe', False))
            self.assertTrue(items['cache.json']['mainframe'])
            actual = json.loads(items['unchanged.json']['raw'])
            for limit in actual['limits']:
                self.assertIn('history', limit)
                del limit['history']
            self.assertEqual(actual, json.loads(unchanged))
            for ident in ('state', 'cache'):
                limits = json.loads(items[ident + '.json']['raw'])['limits']
                self.assertEqual([limit.get('percent') for limit in limits], expected)
                for limit in limits[5:]: self.assertNotIn('percent', limit)

    def test_record_scale_rounding_and_invalid_percent_removal(self):
        cases = [([0.4, 0.81, 1], [40, 81, 100]),
                 ([1, 45], [1, 45]), ([0.8, 45], [0.8, 45]),
                 ([150, 20], [100, 20]), ([0.29], [29])]
        invalid = [True, False, '0.5', None, -1, float('nan'), float('inf'), float('-inf')]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = root / 'state/omarchy/agents/usage'
            usage.mkdir(parents=True)
            for i, (values, _) in enumerate(cases):
                (usage / f'{i}.json').write_text(json.dumps({
                    'id': str(i), 'limits': [{'percent': value} for value in values + invalid]}))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'),
                       XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            records = {record['id']: record for record in (json.loads(item['raw']) for item in json.loads(result.stdout))}
            for i, (values, expected) in enumerate(cases):
                with self.subTest(values=values):
                    limits = records[str(i)]['limits']
                    self.assertEqual([limit['percent'] for limit in limits[:len(values)]], expected)
                    for limit in limits[len(values):]: self.assertNotIn('percent', limit)

    def test_nested_and_oversized_records_do_not_stop_other_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
            (usage / 'deep.json').write_text('[' * 100000 + ']' * 100000)
            (usage / 'large.json').write_bytes(b'x' * (256 * 1024 + 1))
            (usage / 'ok.json').write_text('{"id":"valid"}')
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            files = {item['file']: item['raw'] for item in json.loads(result.stdout)}
            self.assertEqual(files['deep.json'], '')
            self.assertEqual(files['large.json'], '')
            self.assertEqual(json.loads(files['ok.json'])['id'], 'valid')

    def test_only_first_64_json_files_are_read_in_each_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for directory in (root / 'state/omarchy/agents/usage', root / 'cache/mainframe/agents'):
                directory.mkdir(parents=True)
                for i in reversed(range(65)):
                    (directory / f'{i:02}.json').write_text('{')
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            records = json.loads(result.stdout)
            self.assertEqual(len(records), 128)
            self.assertNotIn('64.json', [item['file'] for item in records])

    def test_realpath_is_computed_once_per_distinct_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; cache = root / 'cache/mainframe/agents'
            usage.mkdir(parents=True); cache.mkdir(parents=True)
            for i in range(4):
                for directory in (usage, cache):
                    (directory / f'{i}.json').write_text(json.dumps({'id': str(i), 'provider': 'claude', 'dir': str(root / 'shared'), 'name': str(i)}))
            realpath = os.path.realpath
            calls = []
            def count(path, *args, **kwargs):
                calls.append(path)
                return realpath(path, *args, **kwargs)
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            loads = json.loads
            with patch.dict(os.environ, env, clear=True), patch('os.path.realpath', side_effect=count), \
                 patch('json.loads', wraps=loads) as parse, patch('sys.stdout', new_callable=io.StringIO):
                runpy.run_path(str(SCRIPT), run_name='__main__')
            self.assertEqual(len(calls), len(set(calls)))
            self.assertEqual(parse.call_count, 8)

    def test_unconfigured_records_merge_transitively_in_every_order(self):
        records = [
            {'id': 'a', 'name': 'One', 'provider': 'example', 'updatedAt': '1'},
            {'name': 'Two', 'provider': 'example', 'updatedAt': '2'},
            {'id': 'a', 'name': 'Two', 'provider': 'example', 'updatedAt': '3'},
        ]
        runner = '''import os, runpy, sys
real_scandir = os.scandir
class Ordered:
    def __init__(self, path): self.entries = real_scandir(path)
    def __enter__(self): return iter(sorted(self.entries.__enter__(), key=lambda entry: entry.name))
    def __exit__(self, *args): return self.entries.__exit__(*args)
os.scandir = Ordered
runpy.run_path(sys.argv[1], run_name="__main__")
'''
        for order in itertools.permutations(records):
            with self.subTest(order=[(r.get('id'), r['name']) for r in order]), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
                for index, record in enumerate(order):
                    (usage / f'{index}.json').write_text(json.dumps(record))
                env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
                result = subprocess.run(['python3', '-c', runner, str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
                self.assertEqual([json.loads(item['raw']) for item in json.loads(result.stdout)], [records[2]])

    def test_different_ids_with_same_name_remain_independent_at_any_age(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
            first = {'id':'grok', 'name':'Grok', 'updatedAt':'2026-12-09T12:00:00Z',
                     'tierLabel':'SuperGrok', 'limits':[{'label':'Weekly', 'percent':0.3,
                     'resetsAt':'2026-12-10T02:29:33.909000+00:00'}]}
            second = {'id':'other-grok', 'name':'Grok', 'updatedAt':'2026-12-09T13:00:00+01:00',
                      'tierLabel':'Grok Pro', 'limits':[{'label':'Weekly (7-day)', 'percent':0.3,
                      'resetsAt':'2026-12-10T02:29:33Z'}]}
            (usage / 'grok.json').write_text(json.dumps(first))
            (usage / 'other-grok.json').write_text(json.dumps(second))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            def read():
                result = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
                return [json.loads(item['raw']) for item in json.loads(result.stdout)]
            for updated in ('2026-12-09T13:00:00+01:00', '2026-12-06T12:00:00Z', '2030-01-01T00:00:00Z', None, 'invalid'):
                with self.subTest(updated=updated):
                    second['updatedAt'] = updated
                    (usage / 'other-grok.json').write_text(json.dumps(second))
                    self.assertEqual({record['id'] for record in read()}, {'grok', 'other-grok'})

    def test_idless_name_match_cannot_bridge_two_ids_in_any_order(self):
        records = [
            {'id':'a', 'name':'Shared', 'provider':'example', 'updatedAt':'2026-01-01T00:01:00Z'},
            {'id':'b', 'name':'Shared', 'provider':'example', 'updatedAt':'2026-01-01T00:02:00Z'},
            {'name':'Shared', 'provider':'example', 'updatedAt':'2026-01-01T00:00:00Z'},
        ]
        runner = '''import contextlib, io, json, runpy, sys
with contextlib.redirect_stdout(io.StringIO()):
    state = runpy.run_path(sys.argv[1], run_name="__main__")
groups = [sorted(state['identities'][index].get('id', '') for index in group)
          for group in state['groups'].values()]
print(json.dumps(sorted(groups)))
'''
        partitions = set()
        for order in itertools.permutations(records):
            with self.subTest(order=[record.get('id') for record in order]), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
                for index, record in enumerate(order):
                    (usage / f'{index}.json').write_text(json.dumps(record))
                env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
                result = subprocess.run([sys.executable, '-c', runner, str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
                partition = json.loads(result.stdout)
                self.assertEqual(len(partition), 2)
                self.assertEqual(sorted(identity for group in partition for identity in group), ['', 'a', 'b'])
                self.assertTrue(all(not ('a' in group and 'b' in group) for group in partition))
                partitions.add(result.stdout.strip())
        self.assertEqual(len(partitions), 1)

    def test_strong_directory_match_can_join_different_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
            for ident in ('a', 'b'):
                (usage / f'{ident}.json').write_text(json.dumps({
                    'id':ident, 'name':'Shared', 'provider':'example', 'dir':str(root / 'same')}))
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(len(json.loads(result.stdout)), 1)

    def test_configured_anchor_matches_same_name_with_different_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; cache = root / 'cache/mainframe/agents'
            usage.mkdir(parents=True); cache.mkdir(parents=True)
            configured = {'id':'configured', 'name':'Shared', 'provider':'example', 'updatedAt':'2026-12-09T12:00:00Z'}
            source = {'id':'omarchy', 'name':'Shared', 'provider':'example', 'updatedAt':'2026-12-09T12:01:00Z', 'data':'newer'}
            (cache / 'configured.json').write_text(json.dumps(configured))
            (usage / 'omarchy.json').write_text(json.dumps(source))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            records = [json.loads(item['raw']) for item in json.loads(result.stdout)]
            self.assertEqual(len(records), 1)
            self.assertEqual(records[0]['id'], 'configured')
            self.assertEqual(records[0]['data'], 'newer')

    def test_freshness_compares_timezones_as_instants(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
            for filename, updated in [('first', '2026-12-09T12:15:00+02:00'), ('second', '2026-12-09T10:30:00Z')]:
                (usage / (filename + '.json')).write_text(json.dumps({'id':'grok', 'name':'Grok', 'updatedAt':updated}))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            self.assertEqual([json.loads(item['raw'])['updatedAt'] for item in json.loads(result.stdout)], ['2026-12-09T10:30:00Z'])

    def test_newer_omarchy_records_collapse_with_configured_accounts(self):
        for stale_first in (True, False):
            with self.subTest(stale_first=stale_first), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                usage = root / 'state/omarchy/agents/usage'
                cache = root / 'cache/mainframe/agents'
                usage.mkdir(parents=True)
                cache.mkdir(parents=True)
                alice_dir = root / '.claude'
                bob_dir = root / '.claude-accounts/bob'
                alice_dir.mkdir()
                bob_dir.mkdir(parents=True)
                (alice_dir / 'projects').mkdir()
                (bob_dir / 'projects').symlink_to(alice_dir / 'projects', target_is_directory=True)
                stale = {'id': 'claude', 'name': 'Claude Code', 'updatedAt': '2026-10-29', 'data': 'stale'}
                alice = {'id': 'claude-alice', 'name': 'Omarchy Alice', 'updatedAt': '2026-11-02T12:05:00', 'data': 'newer', 'limits': [{'percent': 0.55}]}
                first = [stale, alice] if stale_first else [alice, stale]
                for record in first + [
                    {'id': 'claude-bob', 'name': 'Omarchy Bob', 'updatedAt': '2026-11-02T12:05:00'},
                    {'id': 'codex', 'name': 'Omarchy Codex', 'updatedAt': '2026-11-02T12:05:00'},
                ]:
                    (usage / (record['id'] + '.json')).write_text(json.dumps(record))
                configured = [
                    {'id': 'claude-alice', 'name': 'alice@', 'provider': 'claude', 'dir': str(alice_dir), 'configHash': 'alice-hash'},
                    {'id': 'claude-bob', 'name': 'bob@', 'provider': 'claude', 'dir': str(bob_dir), 'configHash': 'bob-hash'},
                    {'id': 'codex', 'name': 'Codex', 'provider': 'codex', 'dir': str(root / '.codex'), 'configHash': 'codex-hash'},
                ]
                for record in configured:
                    record.update(updatedAt='2026-11-02T12:00:00', data='older')
                    (cache / (record['id'] + '.json')).write_text(json.dumps(record))
                env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
                result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
                records = [json.loads(item['raw']) for item in json.loads(result.stdout)]
                self.assertEqual(len(records), 3)
                by_name = {record['name']: record for record in records}
                self.assertEqual(set(by_name), {'alice@', 'bob@', 'Codex'})
                for record in configured:
                    for key in ('id', 'name', 'provider', 'dir', 'configHash'):
                        self.assertEqual(by_name[record['name']][key], record[key])
                self.assertEqual(by_name['alice@']['data'], 'newer')
                self.assertAlmostEqual(by_name['alice@']['limits'][0]['percent'], 55)
                self.assertEqual(by_name['bob@']['sharedStatsWith'], 'alice@')
                self.assertTrue(by_name['bob@']['sharedProjectsFolder'])

    def test_configured_anchors_prefer_id_over_other_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; cache = root / 'cache/mainframe/agents'
            usage.mkdir(parents=True); cache.mkdir(parents=True)
            for ident, name, directory in [('claude-a', 'Personal', '/a'), ('claude-b', 'Work', '/b')]:
                (cache / (ident + '.json')).write_text(json.dumps({'id': ident, 'name': name, 'dir': directory, 'updatedAt': '2020', 'data': ident}))
            (usage / 'new.json').write_text(json.dumps({'id': 'claude-a', 'name': 'Work', 'updatedAt': '2021', 'data': 'new'}))
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            records = sorted((json.loads(item['raw']) for item in json.loads(result.stdout)), key=lambda r: r['id'])
            self.assertEqual([(r['id'], r['name'], r['dir'], r['data']) for r in records], [('claude-a', 'Personal', '/a', 'new'), ('claude-b', 'Work', '/b', 'claude-b')])

    def test_omarchy_accounts_merge_without_cross_account_directory_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = root / 'state/omarchy/agents/usage'
            cache = root / 'cache/mainframe/agents'
            usage.mkdir(parents=True); cache.mkdir(parents=True)
            for ident, name in [('claude-alice', 'alice@'), ('claude-bob', 'bob@'), ('claude', 'Claude')]:
                (usage / (ident + '.json')).write_text(json.dumps({'id': ident, 'name': name, 'updatedAt': '2026-01-01'}))
            expected = [
                {'id': 'claude-alice', 'name': 'alice@', 'provider': 'claude', 'dir': str(root / '.claude'), 'updatedAt': '2026-01-01', 'copy': 'mainframe'},
                {'id': 'claude-bob', 'name': 'bob@', 'provider': 'claude', 'dir': str(root / '.claude-accounts/x'), 'updatedAt': '2026-01-01', 'copy': 'mainframe'},
            ]
            for record in expected:
                (cache / (record['id'] + '.json')).write_text(json.dumps(record))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(sorted((json.loads(item['raw']) for item in json.loads(result.stdout)), key=lambda d: d['id']), [dict(record, accountKeysStatus='no-identity') for record in expected])

    def test_shared_projects_are_marked_only_for_matching_realpaths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); cache = root / 'cache/mainframe/agents'; cache.mkdir(parents=True)
            first = root / 'first'; second = root / 'second'; third = root / 'third'
            for directory in (first, second, third): directory.mkdir()
            (first / 'projects').mkdir(); (second / 'projects').symlink_to(first / 'projects', target_is_directory=True); (third / 'projects').mkdir()
            for ident in ('first', 'second', 'third'):
                (cache / (ident + '.json')).write_text('{}')
            paths = sorted(cache.iterdir())
            for path, (ident, name, directory) in zip(paths, [('first', 'alice@', first), ('second', 'bob@', second), ('third', 'other@', third)]):
                path.write_text(json.dumps({'id': ident, 'name': name, 'provider': 'claude', 'dir': str(directory), 'recentDays': [{'date':'2026-11-01','messageCount':1}, {'date':'2026-11-02','messageCount':1 if ident != 'third' else 2}], 'modelUsage': {'m': {'inputTokens': 1000000}}}))
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            records = [json.loads(item['raw']) for item in json.loads(result.stdout)]
            self.assertEqual([(r['name'], r.get('sharedStatsWith')) for r in records], [('alice@', None), ('bob@', 'alice@'), ('other@', None)])
            self.assertEqual(['sharedStatsWith' in r for r in records], [False, True, False])
            self.assertTrue(records[1]['sharedProjectsFolder'])

    def test_embedded_nul_in_directory_does_not_abort_merge(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); cache = root / 'cache/mainframe/agents'; cache.mkdir(parents=True)
            (cache / 'a.json').write_text(json.dumps({'id':'a', 'provider':'claude', 'dir':'a\u0000b'}))
            (cache / 'b.json').write_text(json.dumps({'id':'b', 'provider':'claude', 'dir':'/valid'}))
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(sorted(json.loads(item['raw'])['id'] for item in json.loads(result.stdout)), ['a', 'b'])

    def test_malformed_cache_fields_do_not_abort_merge(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = root / 'state/omarchy/agents/usage'
            cache = root / 'cache/mainframe/agents'
            usage.mkdir(parents=True)
            cache.mkdir(parents=True)
            (usage / 'old.json').write_text(json.dumps({'id':'shared', 'provider':'claude', 'name':'Existing', 'updatedAt':'2026-01-01'}))
            (cache / 'bad-dir.json').write_text(json.dumps({'id':'bad-dir', 'provider':'claude', 'dir':5}))
            (cache / 'bad-time.json').write_text(json.dumps({'id':'shared', 'provider':'claude', 'name':'Existing', 'updatedAt':7}))
            (cache / 'valid.json').write_text(json.dumps({'id':'valid', 'provider':'codex', 'name':'Valid account'}))
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            records = [json.loads(item['raw']) for item in json.loads(result.stdout)]
            self.assertEqual(next((r['id'], r['name']) for r in records if r.get('id') == 'valid'), ('valid', 'Valid account'))
            self.assertEqual(next(r['updatedAt'] for r in records if r.get('id') == 'shared'), '2026-01-01')

    def test_accounts_with_different_providers_remain_distinct(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache/mainframe/agents'
            cache.mkdir(parents=True)
            (cache / 'claude.json').write_text(json.dumps({'id':'claude', 'name':'Work', 'dir':'/same'}))
            (cache / 'codex.json').write_text(json.dumps({'id':'codex', 'provider':'CODEX', 'name':'Work', 'dir':'/same'}))
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(sorted(json.loads(item['raw'])['id'] for item in json.loads(result.stdout)), ['claude', 'codex'])

    def test_string_timestamp_wins_over_non_string(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = root / 'state/omarchy/agents/usage'
            cache = root / 'cache/mainframe/agents'
            usage.mkdir(parents=True)
            cache.mkdir(parents=True)
            (usage / 'old.json').write_text(json.dumps({'id':'account', 'provider':'claude', 'updatedAt':7}))
            (cache / 'new.json').write_text(json.dumps({'id':'account', 'provider':'CLAUDE', 'updatedAt':'2026-01-01'}))
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            self.assertEqual([json.loads(item['raw'])['updatedAt'] for item in json.loads(result.stdout)], ['2026-01-01'])

    def test_regular_and_unreadable_files_are_isolated_from_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = root / 'state/omarchy/agents/usage'
            usage.mkdir(parents=True)
            (usage / 'ok.json').write_text('{"name":"Agent"}')
            (usage / 'broken.json').write_text('{')
            secret = root / 'outside'
            secret.write_text('not a usage report')
            (usage / 'link.json').symlink_to(secret)
            (usage / 'ignored.txt').write_text('ignore')
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            files = {item['file']: item['raw'] for item in json.loads(result.stdout)}
            self.assertEqual(files, {'ok.json':'{"name":"Agent"}', 'broken.json':'{', 'link.json':''})

    def test_usage_directory_symlink_is_not_followed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            parent = root / 'state/omarchy/agents'
            parent.mkdir(parents=True)
            target = root / 'outside'
            target.mkdir()
            (target / 'file.json').write_text('{"secret":"do not read"}')
            (parent / 'usage').symlink_to(target, target_is_directory=True)
            env = dict(os.environ, XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(result.stdout), [])


class SharedHistoryTest(unittest.TestCase):
    def test_same_folder_is_shared_with_small_different_totals(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); cache = root / 'cache/mainframe/agents'; cache.mkdir(parents=True)
            for i in range(2):
                record = {'id':str(i), 'name':'Account ' + str(i), 'provider':'claude',
                          'dir':str(root / 'account'), 'modelUsage':{'m':{'inputTokens':i + 1}}}
                (cache / (str(i) + '.json')).write_text(json.dumps(record))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            data = [json.loads(item['raw']) for item in json.loads(result.stdout)]
            self.assertEqual(data[1]['sharedStatsWith'], 'Account 0')
            self.assertTrue(data[1]['sharedProjectsFolder'])

    def test_identical_history_without_directories_is_shared_per_provider(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
            for i, provider in enumerate(('claude', 'claude', 'codex')):
                record = {'id':'item-' + str(i), 'name':'Account ' + str(i), 'provider':provider,
                          'recentDays':[{'date':'2026-11-01','messageCount':4}, {'date':'2026-11-02','messageCount':1}], 'modelUsage':{'model':{'inputTokens':1000000}}}
                (usage / (str(i) + '.json')).write_text(json.dumps(record))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            data = [json.loads(x['raw']) for x in json.loads(result.stdout)]
            self.assertEqual(data[1]['sharedStatsWith'], 'Account 0')
            self.assertNotIn('sharedStatsWith', data[2])

    def test_small_or_different_histories_are_not_shared(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
            days = [{'date':'2026-11-01','messageCount':1}, {'date':'2026-11-02','messageCount':1}]
            variants = [(days, 999999), (days, 999999), (days[:1], 1000000), (days[:1], 1000000),
                        (days, 1000000), ([days[0], {'date':'2026-11-02','messageCount':2}], 1000000),
                        (days, 1000001)]
            for i, (recent, count) in enumerate(variants):
                record = {'id':str(i), 'name':str(i), 'provider':'codex', 'recentDays':recent, 'modelUsage':{'m':{'inputTokens':count}}}
                if i == 0: record['sharedStatsWith'] = 'stale'
                (usage / (str(i) + '.json')).write_text(json.dumps(record))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            self.assertTrue(all('sharedStatsWith' not in json.loads(item['raw']) for item in json.loads(result.stdout)))

    def test_idle_histories_are_not_shared(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
            for i in range(2):
                record = {'id':str(i), 'name':'Account ' + str(i), 'provider':'claude',
                          'recentDays':[{'date':'2026-11-01', 'messageCount':0}], 'modelUsage':{}}
                (usage / (str(i) + '.json')).write_text(json.dumps(record))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            self.assertTrue(all('sharedStatsWith' not in json.loads(item['raw']) for item in json.loads(result.stdout)))

    def test_shared_history_with_only_model_usage(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); usage = root / 'state/omarchy/agents/usage'; usage.mkdir(parents=True)
            for i in range(2):
                record = {'id':str(i), 'name':'Account ' + str(i), 'provider':'codex', 'modelUsage':{'m':{'inputTokens':10}}}
                (usage / (str(i) + '.json')).write_text(json.dumps(record))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            data = [json.loads(item['raw']) for item in json.loads(result.stdout)]
            self.assertNotIn('sharedStatsWith', data[1])

class AccountKeysTest(unittest.TestCase):
    def test_codex_home_equal_to_home_matches_collector_formula(self):
        import hashlib
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache/mainframe/agents'
            cache.mkdir(parents=True)
            (cache / 'home.json').write_text(json.dumps({'id':'home','name':'Home','provider':'codex','dir':str(root)}))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            records = [json.loads(item['raw']) for item in json.loads(result.stdout)]
            value = '~/' + os.path.relpath(root.resolve(), root.resolve())
            self.assertEqual(value, '~/.')
            digest = hashlib.sha256(('dir\0' + value.strip().lower()).encode('utf-8')).hexdigest()[:16]
            self.assertEqual(records[0]['accountKeys'], ['codex:dir:' + digest])

    def test_account_keys_file_boundaries_and_realpaths(self):
        import hashlib
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            root = Path(tmp); cache = root / 'cache/mainframe/agents'; cache.mkdir(parents=True)
            default = root / '.claude'; default.mkdir()
            (root / '.claude.json').write_text(json.dumps({'oauthAccount':{'accountUuid':'Fallback'}}))
            slot = root / 'slot'; slot.mkdir()
            (slot / '.claude.json').write_text(json.dumps({'oauthAccount':{'accountUuid':'Slot-ID','emailAddress':'Slot@Example.com'}}))
            alias = root / 'alias'; alias.symlink_to(slot, target_is_directory=True)
            default_alias = root / 'default-alias'; default_alias.symlink_to(default, target_is_directory=True)
            fifo = root / 'fifo'; fifo.mkdir(); os.mkfifo(fifo / '.claude.json')
            large = root / 'large'; large.mkdir(); (large / '.claude.json').write_bytes(b' ' * (8 * 1024 * 1024 + 1))
            deep = root / 'deep'; deep.mkdir(); (deep / '.claude.json').write_text('[' * 1500 + '0' + ']' * 1500)
            missing = root / 'missing'; missing.mkdir()
            records = [('alias','claude',alias), ('default','claude',default_alias), ('fifo','claude',fifo),
                       ('large','claude',large), ('deep','claude',deep), ('missing','claude',missing), ('external','codex',Path(outside) / 'codex')]
            for name, provider, directory in records:
                (cache / (name + '.json')).write_text(json.dumps({'id':name,'name':name,'provider':provider,'dir':str(directory)}))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True, timeout=10)
            output = {r['id']:r for r in (json.loads(item['raw']) for item in json.loads(result.stdout))}
            def key(provider, kind, value): return provider + ':' + kind + ':' + hashlib.sha256((kind + '\0' + value.strip().lower()).encode()).hexdigest()[:16]
            self.assertEqual(output['alias']['accountKeys'], [key('claude','id','Slot-ID'), key('claude','email','Slot@Example.com')])
            self.assertEqual(output['default']['accountKeys'], [key('claude','id','Fallback')])
            self.assertEqual(output['external']['accountKeys'], [key('codex','dir',str((Path(outside) / 'codex').resolve()))])
            for name in ('fifo','large','deep','missing'): self.assertNotIn('accountKeys', output[name])
            self.assertIn(output['deep']['accountKeysStatus'], ('no-identity', 'identity-unreadable'))
            self.assertEqual({name: output[name]['accountKeysStatus'] for name in ('fifo','large','missing','alias','external')}, {'fifo':'identity-unreadable','large':'identity-too-large','missing':'no-identity','alias':'ok','external':'ok'})

    def test_account_key_exception_preserves_all_limits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); cache = root / 'cache/mainframe/agents'; cache.mkdir(parents=True)
            state = root / 'state'; state.mkdir(); (state / 'mainframe').write_text('disable history for this test')
            limits = [{'label': 'Weekly', 'percent': 73, 'reset': 'tomorrow'}, {'label': 'Daily', 'percent': 12}]
            for ident in ('a', 'b'):
                (cache / (ident + '.json')).write_text(json.dumps({'id':ident, 'name':ident, 'provider':'codex', 'dir':str(root / ident), 'limits':limits}))
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            output = io.StringIO()
            with patch.dict(os.environ, env, clear=True), patch('hashlib.sha256', side_effect=RuntimeError('injected')), patch('sys.stdout', output):
                runpy.run_path(str(SCRIPT), run_name='__main__')
            records = [json.loads(item['raw']) for item in json.loads(output.getvalue())]
            self.assertEqual(len(records), 2)
            for record in records:
                self.assertEqual(json.dumps(record['limits']).encode(), json.dumps(limits).encode())
                self.assertNotIn('accountKeys', record)

    def test_keys_are_emitted_without_modifying_records(self):
        import hashlib
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); cache = root / 'cache/mainframe/agents'; cache.mkdir(parents=True)
            default = root / '.claude'; default.mkdir()
            slot = root / 'slot'; slot.mkdir()
            missing = root / 'missing'; missing.mkdir()
            (root / '.claude.json').write_text(json.dumps({'oauthAccount':{'accountUuid':' ID ONE ', 'emailAddress':'One@Example.com'}}))
            (slot / '.claude.json').write_text(json.dumps({'oauthAccount':{'emailAddress':'slot@example.com'}}))
            records = [{'id':'a','name':'A','provider':'claude','dir':str(default)}, {'id':'b','name':'B','provider':'claude','dir':str(slot)}, {'id':'c','name':'C','provider':'claude','dir':str(missing)}, {'id':'d','name':'D','provider':'codex','dir':str(root / '.codex')}]
            for record in records: (cache / (record['id'] + '.json')).write_text(json.dumps(record))
            before = {p.name:p.read_bytes() for p in cache.iterdir()}
            env = dict(os.environ, HOME=str(root), XDG_STATE_HOME=str(root / 'state'), XDG_CACHE_HOME=str(root / 'cache'))
            result = subprocess.run(['python3', str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
            output = {r['id']:r for r in (json.loads(item['raw']) for item in json.loads(result.stdout))}
            def key(provider, kind, value): return provider + ':' + kind + ':' + hashlib.sha256((kind + '\0' + value.strip().lower()).encode()).hexdigest()[:16]
            self.assertEqual(output['a']['accountKeys'], [key('claude','id','ID ONE'),key('claude','email','One@Example.com')])
            self.assertEqual(output['b']['accountKeys'], [key('claude','email','slot@example.com')])
            self.assertNotIn('accountKeys', output['c'])
            self.assertEqual(output['d']['accountKeys'], [key('codex','dir','~/.codex')])
            self.assertEqual(before, {p.name:p.read_bytes() for p in cache.iterdir()})

if __name__ == '__main__':
    unittest.main()
