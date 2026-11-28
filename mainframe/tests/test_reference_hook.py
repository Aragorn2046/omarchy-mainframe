import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest


HOOK = Path(__file__).resolve().parents[2] / 'scripts' / 'claude-account-log.py'


class ReferenceHookTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.log = self.home / 'custom' / 'events.jsonl'
        self.env = os.environ.copy()
        for name in ('CLAUDE_CONFIG_DIR', 'MAINFRAME_ACCOUNT_LOG', 'XDG_STATE_HOME'):
            self.env.pop(name, None)
        self.env.update(HOME=str(self.home), MAINFRAME_ACCOUNT_LOG=str(self.log),
                        XDG_STATE_HOME=str(self.home / 'state'))
        self.identity('first', 'work@example.com')

    def identity(self, account_id, email, config=None):
        target = (config / '.claude.json') if config else (self.home / '.claude.json')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps({'oauthAccount': {'accountUuid': account_id,
                                                       'emailAddress': email}}))

    def invoke(self, payload, raw=False):
        data = payload if raw else json.dumps(payload).encode()
        result = subprocess.run([sys.executable, str(HOOK)], input=data, env=self.env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b'')
        self.assertEqual(result.stderr, b'')

    def event(self, event='SessionStart', session='session-1'):
        self.invoke({'hook_event_name': event, 'session_id': session,
                     'prompt': 'private prompt must not appear'})

    def records(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_start_and_repeated_prompt(self):
        self.event()
        self.event('UserPromptSubmit')
        self.event('UserPromptSubmit')
        self.event('SessionStart')
        records = self.records()
        self.assertEqual([entry['event'] for entry in records], ['start', 'prompt', 'prompt', 'start'])
        self.assertTrue(all(isinstance(entry.get('host'), str) and entry['host'] for entry in records))
        self.assertEqual(records[0]['account_id'], 'first')
        self.assertEqual(records[0]['account'], 'work@example.com')
        self.assertEqual(records[0]['provider'], 'claude')
        self.assertEqual(records[0]['v'], 1)
        self.assertNotIn('private prompt', self.log.read_text())
        self.assertEqual(stat.S_IMODE(self.log.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.log.parent.stat().st_mode), 0o700)

    def test_prompt_and_account_switch(self):
        first = self.home / 'first-config'
        second = self.home / 'second-config'
        self.identity('first', 'work@example.com', first)
        self.identity('second-account', 'other@example.com', second)
        self.env['CLAUDE_CONFIG_DIR'] = str(first)
        self.event('UserPromptSubmit')
        self.env['CLAUDE_CONFIG_DIR'] = str(second)
        self.event('UserPromptSubmit')
        self.env['CLAUDE_CONFIG_DIR'] = str(first)
        self.event('UserPromptSubmit')
        records = self.records()
        self.assertEqual([entry['event'] for entry in records], ['prompt'] * 3)
        self.assertEqual([entry['account_id'] for entry in records], ['first', 'second-account', 'first'])

    def test_identity_read_failure_and_missing_identity(self):
        self.event()
        identity = self.home / '.claude.json'
        identity.write_text('{"oauthAccount":')
        self.event('UserPromptSubmit')
        self.assertEqual([entry['account_id'] for entry in self.records()], ['first', None])
        old = time.time() - 3
        os.utime(identity, (old, old))
        self.event('UserPromptSubmit')
        self.assertIsNone(self.records()[-1]['account_id'])
        identity.unlink()
        self.event('UserPromptSubmit')
        self.assertEqual((self.records()[-1]['account_id'], self.records()[-1]['account']), (None, None))

    def test_invalid_identity_values(self):
        for uuid, email, expected in (
                ('bad id', 'valid@example.com', (None, 'valid@example.com')),
                ('x' * 129, 'valid@example.com', (None, 'valid@example.com')),
                ('valid', 'x' * 161, ('valid', None)),
                ('valid', 'bad\naddress', ('valid', None))):
            with self.subTest(uuid=uuid, email=email):
                self.identity(uuid, email)
                self.event()
                self.assertEqual((self.records()[-1]['account_id'], self.records()[-1]['account']), expected)

    def test_slow_identity_writes_unknown(self):
        code = '''
import importlib.util, os, signal, sys, time
spec = importlib.util.spec_from_file_location('hook', sys.argv[1])
hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hook)
original = hook.read_regular
def slow(path, *args, **kwargs):
    if path.endswith('.claude.json'):
        time.sleep(0.15)
    return original(path, *args, **kwargs)
hook.read_regular = slow
signal.signal(signal.SIGALRM, lambda *_: os._exit(0))
hook.run()
'''
        result = subprocess.run([sys.executable, '-c', code, str(HOOK)],
                                input=json.dumps({'session_id': 'slow', 'hook_event_name': 'SessionStart'}),
                                text=True, capture_output=True, env=self.env, timeout=5)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))
        self.assertEqual((self.records()[-1]['account_id'], self.records()[-1]['account']), (None, None))

    def test_config_dir_identity_and_xdg_default(self):
        config = self.home / '.claude-work'
        self.identity('work-id', 'work@example.com', config)
        self.env['CLAUDE_CONFIG_DIR'] = str(config)
        self.env.pop('MAINFRAME_ACCOUNT_LOG')
        self.log = self.home / 'state' / 'mainframe' / 'account-log.jsonl'
        self.event()
        self.assertEqual(self.records()[0]['account_id'], 'work-id')

    def test_root_identity_and_duplicate_members(self):
        path = self.home / '.claude.json'
        for indent in (None, 1, 2, 4, '\t'):
            path.write_text(json.dumps({'x': {'oauthAccount': {'accountUuid': 'wrong'}},
                                        'oauthAccount': {'nested': {'emailAddress': 'wrong'},
                                                         'accountUuid': 'right', 'emailAddress': None}}, indent=indent))
            self.event()
            self.assertEqual((self.records()[-1]['account_id'], self.records()[-1]['account']), ('right', None))
        path.write_text('{"oauthAccount":{"accountUuid":"a","accountUuid":"b"}}')
        self.event()
        self.assertEqual((self.records()[-1]['account_id'], self.records()[-1]['account']), (None, None))

    def test_invalid_input_does_not_write(self):
        for payload in (b'{', b'{}', b'[]', b'x' * 65537,
                        b'{"session_id":"a","session_id":"b","hook_event_name":"SessionStart"}',
                        b'{"session_id":"a\\u0062","hook_event_name":"SessionStart"}'):
            with self.subTest(payload=payload[:20]):
                self.invoke(payload, raw=True)
        for event, session in [('bad', 'session-1'), ('SessionStart', '../invalid'),
                               ('SessionStart', '')]:
            self.event(event, session)
        self.assertFalse(self.log.parent.exists())

    def test_symlinks_refused(self):
        for filename in ('events.jsonl', 'events.jsonl.1', 'account-log.lock',
                         'account-log.state.json'):
            with self.subTest(filename=filename):
                self.log.parent.mkdir(parents=True, exist_ok=True)
                target = self.home / 'target'
                target.write_text('unchanged')
                link = self.log.parent / filename
                link.symlink_to(target)
                self.event()
                self.assertEqual(target.read_text(), 'unchanged')
                if filename != 'events.jsonl':
                    self.assertFalse(self.log.exists())
                link.unlink()

    def test_rotation(self):
        self.log.parent.mkdir(parents=True)
        self.log.write_bytes(b'x' * (4 * 1024 * 1024 + 1))
        self.event()
        self.assertEqual(self.log.with_name(self.log.name + '.1').stat().st_size,
                         4 * 1024 * 1024 + 1)
        self.assertEqual(self.records()[0]['event'], 'start')

    def test_deadline_and_override_permissions(self):
        proc = subprocess.Popen([sys.executable, str(HOOK)], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env)
        start = time.monotonic()
        proc.stdin.write(b'{"session_id":"s","hook_event_name":"SessionStart"}')
        proc.stdin.flush()
        proc.wait(timeout=0.5)
        self.assertLess(time.monotonic() - start, 0.35)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout.read(), b'')
        self.assertEqual(proc.stderr.read(), b'')
        proc.stdin.close()
        proc.stdout.close()
        proc.stderr.close()
        self.assertFalse(self.log.exists())
        self.log.parent.mkdir(mode=0o755)
        self.event()
        self.assertEqual(stat.S_IMODE(self.log.parent.stat().st_mode), 0o755)
        before = self.log.read_bytes()
        self.log.parent.chmod(0o775)
        self.event()
        self.assertEqual(self.log.read_bytes(), before)
        self.assertEqual(stat.S_IMODE(self.log.parent.stat().st_mode), 0o775)


if __name__ == '__main__':
    unittest.main()
