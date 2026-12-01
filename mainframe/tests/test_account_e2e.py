"""Exercise the reference hook, collector and account cards together offline."""
import datetime
import hashlib
import importlib.util
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('e2e_collector', ROOT / 'mainframe/collect.py')
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


def key(kind, value):
    digest = hashlib.sha256((kind + '\0' + value.strip().lower()).encode()).hexdigest()[:16]
    return 'claude:' + kind + ':' + digest


class AccountEndToEnd(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.state = self.home / 'state'
        self.cache = self.home / 'cache'
        self.now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
        self.a = 'account-a-uuid'
        self.b = 'account-b-uuid'
        self.a_email = 'a@example.invalid'
        self.b_email = 'b@example.invalid'
        self.projects = self.home / '.claude/projects'
        self.projects.mkdir(parents=True)
        self.b_dir = self.home / '.claude-accounts/b'
        self.b_dir.mkdir(parents=True)
        (self.b_dir / 'projects').symlink_to(self.projects, target_is_directory=True)
        self.identity(self.home / '.claude.json', self.a, self.a_email)
        self.identity(self.b_dir / '.claude.json', self.b, self.b_email)
        self.env = {'HOME': str(self.home), 'PATH': os.defpath, 'XDG_STATE_HOME': str(self.state)}

    def identity(self, path, uuid, email):
        path.write_text(json.dumps({'oauthAccount': {'accountUuid': uuid, 'emailAddress': email}}))

    def stamp(self, minutes):
        return (self.now + datetime.timedelta(minutes=minutes)).isoformat().replace('+00:00', 'Z')

    def transcript(self):
        owner = {'type': 'session-owner', 'accountUuid': self.a, 'sessionId': 'S'}
        rows = [owner]
        for i, minute in enumerate((-245, -185, -125, -65), 1):
            if i == 3:
                rows.append(owner.copy())  # Claude keeps the original owner after resume.
            rows.append({'type': 'assistant', 'sessionId': 'S', 'timestamp': self.stamp(minute),
                         'message': {'id': 'message-' + str(i), 'model': 'test',
                                     'usage': {'input_tokens': i * 10, 'output_tokens': i}}})
        (self.projects / 'S.jsonl').write_text(''.join(json.dumps(row) + '\n' for row in rows))

    def hook(self, directory, minute):
        env = dict(self.env)
        if directory is not None:
            env['CLAUDE_CONFIG_DIR'] = str(directory)
        proc = subprocess.run([sys.executable, '-I', '-S', str(ROOT / 'scripts/claude-account-log.py')],
                              input=json.dumps({'session_id': 'S', 'hook_event_name': 'SessionStart'}),
                              text=True, capture_output=True, env=env, timeout=5, check=True)
        self.assertEqual(proc.stdout, '')
        log = self.state / 'mainframe/account-log.jsonl'
        rows = [json.loads(line) for line in log.read_text().splitlines()]
        rows[-1]['ts'] = self.stamp(minute)
        log.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        return rows[-1]

    def scan(self):
        with patch.dict(os.environ, self.env, clear=True):
            return collector.usage_scan(self.home, str(self.cache), now=self.now)

    def totals(self, result):
        totals = {}
        for accounts in result['accounts'].values():
            for account, fields in accounts.items():
                totals[account] = totals.get(account, 0) + sum(fields.values())
        return totals

    def assert_conservation(self, result):
        measured = {}
        for bucket, models in result['days'].items():
            for model, fields in models.items():
                for field, value in fields.items():
                    k = (bucket[:13], model.split('/')[0], field)
                    measured[k] = measured.get(k, 0) + value
        attributed = {}
        for hour, accounts in result['accounts'].items():
            for account, fields in accounts.items():
                for field, value in fields.items():
                    k = (hour, account.split(':')[0], field)
                    attributed[k] = attributed.get(k, 0) + value
        self.assertEqual({k: v for k, v in measured.items() if v},
                         {k: v for k, v in attributed.items() if v})

    @unittest.skipUnless(shutil.which('node'), 'node required')
    def test_hook_switch_overrides_stale_owner_and_cards(self):
        self.transcript()
        self.assertEqual(self.hook(None, -300)['account_id'], self.a)
        self.assertEqual(self.hook(self.b_dir, -155)['account_id'], self.b)
        result = self.scan()
        self.assertEqual(self.totals(result), {key('id', self.a): 33, key('id', self.b): 77})
        for i, minute in enumerate((-245, -185, -125, -65), 1):
            hour = self.stamp(minute)[:13]
            account = key('id', self.a if i <= 2 else self.b)
            self.assertEqual(result['accounts'][hour], {account: {'input': i * 10, 'output': i}})
        self.assert_conservation(result)
        self.assertGreater(result['accounts_meta']['sources_at_scan']['log'], 0)
        self.assertGreater(result['accounts_meta']['disagreements'], 0)
        cards = [{'name': 'A', 'provider': 'claude', 'accountKeys': [key('id', self.a), key('email', self.a_email)]},
                 {'name': 'B', 'provider': 'claude', 'accountKeys': [key('id', self.b), key('email', self.b_email)]}]
        script = """const fs=require('fs'); const A=require(process.argv[1]);
const data=JSON.parse(fs.readFileSync(0,'utf8'));
const result=A.build([{host:'local',local:true,usage:data.usage},{host:'remote',local:false,usage:data.usage}],data.cards,data.now);
const total=Object.values(result.cards).reduce((sum,card)=>sum+card.total,0)+result.unknown.claude.total+result.other.claude.reduce((sum,item)=>sum+item.total,0);
process.stdout.write(JSON.stringify({cards:result.cards,total,unknown:result.unknown.claude.total,other:result.other.claude.reduce((sum,item)=>sum+item.total,0)}));"""
        proc = subprocess.run(['node', '-e', script, str(ROOT / 'mainframe/lib/account_activity.js')],
                              input=json.dumps({'usage': result, 'cards': cards, 'now': self.now.isoformat()}),
                              text=True, capture_output=True, check=True, timeout=10)
        ui = json.loads(proc.stdout)
        self.assertEqual(ui['cards']['0']['total'], 66)
        self.assertEqual(ui['cards']['1']['total'], 154)
        self.assertEqual(ui['total'], 2 * sum(self.totals(result).values()))
        self.assertEqual(ui['unknown'], 0)
        self.assertEqual(ui['other'], 0)

    def test_incremental_switch_preserves_prior_attribution(self):
        self.transcript()
        path = self.projects / 'S.jsonl'
        lines = path.read_text().splitlines(keepends=True)
        # Keep the owner and first two token records for the first scan.
        path.write_text(''.join(lines[:3]))
        self.hook(None, -300)
        first = self.scan()
        self.assertEqual(self.totals(first), {key('id', self.a): 33})
        self.hook(self.b_dir, -155)
        with path.open('a') as stream:
            stream.writelines(lines[3:])
        second = self.scan()
        self.assertEqual(self.totals(second), {key('id', self.a): 33, key('id', self.b): 77})
        self.assert_conservation(second)

    @unittest.skipUnless(shutil.which('node'), 'node required')
    def test_two_independent_collectors_match_on_either_desktop(self):
        self.transcript()
        self.hook(None, -300)
        self.hook(self.b_dir, -155)
        first = self.scan()
        host2 = self.home / 'second-home'
        projects = host2 / '.claude/projects'
        projects.mkdir(parents=True)
        self.identity(host2 / '.claude.json', self.a, self.a_email)
        (projects / 'S.jsonl').write_text((self.projects / 'S.jsonl').read_text())
        state2, cache2 = host2 / 'state', host2 / 'cache'
        (state2 / 'mainframe').mkdir(parents=True)
        (state2 / 'mainframe/account-log.jsonl').write_text((self.state / 'mainframe/account-log.jsonl').read_text())
        with patch.dict(os.environ, {'HOME': str(host2), 'XDG_STATE_HOME': str(state2)}, clear=True):
            second = collector.usage_scan(host2, str(cache2), now=self.now)
        self.assert_conservation(first)
        self.assert_conservation(second)
        cards = [{'name':'A','provider':'claude','accountKeys':[key('id', self.a)]}, {'name':'B','provider':'claude','accountKeys':[key('id', self.b)]}]
        script = """const fs=require('fs'), A=require(process.argv[1]), d=JSON.parse(fs.readFileSync(0,'utf8'));
const left=A.build(A.entriesFor('One',d.first,[{name:'Two',ssh:'two'}],{two:{usage:d.second}}),d.cards,d.now);
const right=A.build(A.entriesFor('Two',d.second,[{name:'One',ssh:'one'}],{one:{usage:d.first}}),d.cards,d.now);
const totals=r=>Object.fromEntries(['claude','codex'].map(provider=>[provider,Object.entries(r.cards).reduce((sum,[i,card])=>sum+(d.cards[i].provider===provider?card.total:0),0)+r.unknown[provider].total+r.other[provider].reduce((sum,item)=>sum+item.total,0)]));
process.stdout.write(JSON.stringify({left:{cards:left.cards,totals:totals(left)},right:{cards:right.cards,totals:totals(right)}}));"""
        proc = subprocess.run(['node', '-e', script, str(ROOT / 'mainframe/lib/account_activity.js')], input=json.dumps({'first': first, 'second': second, 'cards': cards, 'now': self.now.isoformat()}), text=True, capture_output=True, check=True, timeout=10)
        ui = json.loads(proc.stdout)
        self.assertEqual(ui['left'], ui['right'])
        self.assertEqual(ui['left']['cards']['0']['total'], 66)
        self.assertEqual(ui['left']['cards']['1']['total'], 154)

    def test_without_log_switch_is_invisible(self):
        self.transcript()
        result = self.scan()
        self.assertEqual(self.totals(result), {key('id', self.a): 110})
        self.assert_conservation(result)
        self.assertEqual(result['accounts_meta']['log'], 'absent')

    def test_missing_identity_records_unknown_after_switch(self):
        self.transcript()
        self.hook(None, -300)
        (self.b_dir / '.claude.json').unlink()
        line = self.hook(self.b_dir, -155)
        self.assertIsNone(line['account_id'])
        self.assertIsNone(line['account'])
        result = self.scan()
        self.assertEqual(self.totals(result), {key('id', self.a): 33, 'claude:unknown': 77})
        self.assert_conservation(result)


if __name__ == '__main__':
    unittest.main()
