import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from paid_allowance import claude_allowance, clean_reading, codex_allowance, update_reading
from config_manager import automatic_accounts


class PaidAllowanceTest(unittest.TestCase):
    def test_claude_off(self):
        value = {'extra_usage': {'is_enabled': False, 'user_disabled': True, 'monthly_limit': None}}
        self.assertEqual(claude_allowance(value), {'state': 'off'})

    def test_claude_active(self):
        value = {'spend': {'enabled': True, 'used': {'amount_minor': 425, 'currency': 'EUR', 'exponent': 2},
                           'limit': {'amount_minor': 2500, 'currency': 'EUR', 'exponent': 2}}}
        self.assertEqual(claude_allowance(value), {'state': 'active', 'spent_minor': 425,
                                                  'cap_minor': 2500, 'currency': 'EUR', 'exponent': 2})

    def test_claude_cap_takes_precedence_over_org_block(self):
        value = {'extra_usage': {'is_enabled': False, 'monthly_limit': 1000, 'used_credits': 1125,
                                 'currency': 'USD', 'decimal_places': 2, 'spend_limit_reached': True,
                                 'disabled_reason': 'org_level_disabled_until'}}
        self.assertEqual(claude_allowance(value), {'state': 'cap_reached', 'spent_minor': 1125,
                                                  'cap_minor': 1000, 'currency': 'USD', 'exponent': 2})

    def test_claude_block_with_reset(self):
        value = {'extra_usage': {'is_enabled': False, 'disabled_reason': 'org_level_disabled_until'},
                 'spend': {'disabled_until': '2030-01-01T04:05:06+01:00'}}
        self.assertEqual(claude_allowance(value), {'state': 'blocked', 'resets_at': '2030-01-01T03:05:06.000Z'})
        self.assertIsNone(claude_allowance({'extra_usage': None}))

    def test_codex_preferred_and_legacy_buckets(self):
        value = {'rateLimitsByLimitId': {'codex': {'credits': {'hasCredits': True, 'balance': '630.031250'}}},
                 'rateLimits': {'credits': {'balance': '19', 'cap': '25'}}}
        self.assertEqual(codex_allowance(value), {'state': 'active', 'balance': '630.031250'})
        self.assertEqual(codex_allowance({'rateLimits': value['rateLimits']}),
                         {'state': 'active', 'balance': '19', 'credit_cap': '25'})

    def test_codex_no_credits_and_invalid_response(self):
        self.assertEqual(codex_allowance({'rateLimits': {'credits': {'hasCredits': False}}}), {'state': 'none'})
        self.assertEqual(codex_allowance({'rateLimits': {'credits': {'unlimited': True}}}), {'state': 'unlimited'})
        self.assertIsNone(codex_allowance({'rateLimits': {'credits': {'balance': 'nan'}}}))
        self.assertIsNone(codex_allowance({'rateLimits': {}}))

    def test_failed_probe_keeps_the_last_value_and_fetch_time(self):
        fresh = update_reading(None, {'state': 'active', 'balance': '98'}, False, 100)
        self.assertEqual(update_reading(fresh, None, False, 200), fresh)
        stale = update_reading(fresh, None, True, 300)
        self.assertEqual(stale, {**fresh, 'stale': True})
        self.assertEqual(update_reading(stale, None, False, 400), stale)
        self.assertEqual(update_reading(stale, {'state': 'none'}, False, 500),
                         {'state': 'none', 'fetched_at': 500, 'stale': False})

    def test_published_secondary_record_keeps_its_own_meter_and_allowance(self):
        paid = {'state': 'off', 'fetched_at': 123, 'stale': False}
        report = {'accounts': [{'id': 'main', 'active': True, 'label': 'Primary'},
                               {'id': 'second', 'active': False, 'label': 'Second',
                                'limits': [{'percent': 0.1}], 'paidAllowance': paid}]}
        child, = automatic_accounts(report, 'claude')
        self.assertEqual(report['name'], 'Primary')
        self.assertEqual(child['id'], 'claude-second')
        self.assertEqual(child['limits'], [{'percent': 0.1}])
        self.assertEqual(child['paidAllowance'], paid)

    def test_cache_fallback_projects_only_known_fields(self):
        value = {'state': 'active', 'balance': '630.031250', 'fetched_at': 100, 'unrecognized': 'extra'}
        self.assertEqual(clean_reading(value, 'codex'), {'state': 'active', 'balance': '630.031250',
                                                       'fetched_at': 100, 'stale': False})
