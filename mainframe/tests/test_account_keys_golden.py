"""Compare emitted account keys with the collector's account-key contract."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('golden_collector', ROOT / 'mainframe/collect.py')
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


class AccountKeyGolden(unittest.TestCase):
    def test_fixed_vectors(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as external:
            home = Path(tmp)
            cache = home / 'cache/mainframe/agents'
            cache.mkdir(parents=True)
            slot = home / 'slot'
            slot.mkdir()
            uuid, email = '12345678-abcd-4321-9876-0123456789ab', '  Mixed.Case@Example.COM  '
            (slot / '.claude.json').write_text(json.dumps({'oauthAccount': {'accountUuid': uuid, 'emailAddress': email}}))
            vectors = [('identity', 'claude', slot), ('default', 'codex', home / '.codex'),
                       ('home', 'codex', home), ('outside', 'codex', Path(external) / 'codex')]
            for name, provider, directory in vectors:
                (cache / (name + '.json')).write_text(json.dumps({'id': name, 'name': name, 'provider': provider, 'dir': str(directory)}))
            env = dict(os.environ, HOME=str(home), XDG_CACHE_HOME=str(home / 'cache'), XDG_STATE_HOME=str(home / 'state'))
            result = subprocess.run([sys.executable, str(ROOT / 'mainframe/agents_usage.py')], env=env, capture_output=True, text=True, check=True)
            records = {record['id']: record for record in (json.loads(item['raw']) for item in json.loads(result.stdout))}
            self.assertEqual(records['identity']['accountKeys'], [collector._usage_account_key('claude', 'id', uuid), collector._usage_account_key('claude', 'email', email)])
            for name, value in [('default', '~/.codex'), ('home', '~/.') , ('outside', str((Path(external) / 'codex').resolve()))]:
                with self.subTest(value=value):
                    self.assertEqual(records[name]['accountKeys'], [collector._usage_account_key('codex', 'dir', value)])


if __name__ == '__main__':
    unittest.main()
