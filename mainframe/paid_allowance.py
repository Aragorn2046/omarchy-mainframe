"""Normalize paid subscription allowances from Omarchy's provider probes."""

import datetime
import hashlib
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import inspect
import os
from pathlib import Path
import re
import sys
import time


def obj(value):
    return value if isinstance(value, dict) else {}


def minor(value):
    return value if type(value) is int and 0 <= value <= 10**12 else None


def credit(value):
    if type(value) in (int, float):
        value = str(value)
    return value if isinstance(value, str) and re.fullmatch(r'\d{1,12}(?:\.\d{1,16})?', value, re.ASCII) else None


def reset_time(*records):
    for record in records:
        for key in ('resets_at', 'reset_at', 'blocked_until', 'disabled_until'):
            value = record.get(key)
            if not isinstance(value, str) or len(value) > 40:
                continue
            try:
                stamp = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
                if stamp.tzinfo is not None:
                    return stamp.astimezone(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
            except (ValueError, OverflowError):
                continue
    return None


def claude_allowance(payload):
    extra, spend = (obj(obj(payload).get(key)) for key in ('extra_usage', 'spend'))
    if not extra and not spend:
        return None
    reason = extra.get('disabled_reason') or spend.get('disabled_reason')
    if extra.get('user_disabled') is True or reason == 'user_disabled':
        return {'state': 'off'}
    used = obj(spend.get('used'))
    limit = obj(spend.get('limit'))
    amount = minor(extra.get('used_credits'))
    cap = minor(extra.get('monthly_limit'))
    currency = extra.get('currency')
    exponent = extra.get('decimal_places')
    if amount is None:
        amount = minor(used.get('amount_minor'))
    if cap is None:
        cap = minor(limit.get('amount_minor'))
    if currency is None:
        currency = used.get('currency') or limit.get('currency')
    if exponent is None:
        exponent = used.get('exponent', limit.get('exponent'))
    if extra.get('spend_limit_reached') is True or (cap and amount is not None and amount >= cap):
        state = 'cap_reached'
    elif reason == 'org_level_disabled_until' or reset_time(extra, spend) and reason:
        state = 'blocked'
    elif extra.get('is_enabled', spend.get('enabled')) is False:
        state = 'off'
    elif extra.get('is_enabled', spend.get('enabled')) is True:
        state = 'active'
    else:
        return None
    if state == 'off':
        return {'state': state}
    result = {'state': state}
    if (isinstance(currency, str) and re.fullmatch(r'[A-Za-z]{3}', currency)
            and type(exponent) is int and 0 <= exponent <= 4):
        result.update(currency=currency.upper(), exponent=exponent, spent_minor=amount, cap_minor=cap)
    if stamp := reset_time(extra, spend, obj(spend.get('cap'))):
        result['resets_at'] = stamp
    return result


def codex_allowance(payload):
    payload = obj(payload)
    general = obj(obj(payload.get('rateLimitsByLimitId')).get('codex'))
    legacy = obj(payload.get('rateLimits'))
    for bucket in (general, legacy):
        data = obj(bucket.get('credits'))
        if data.get('unlimited') is True:
            return {'state': 'unlimited'}
        if data.get('hasCredits') is False:
            return {'state': 'none'}
        if (balance := credit(data.get('balance'))) is not None:
            result = {'state': 'active', 'balance': balance}
            if (cap := credit(data.get('cap'))) is not None and float(cap) > 0:
                result['credit_cap'] = cap
            if stamp := reset_time(data):
                result['resets_at'] = stamp
            return result
    return None


def update_reading(previous, reading, failed, now):
    if reading is not None:
        return {**reading, 'fetched_at': now, 'stale': False}
    if previous is not None:
        return {**previous, 'stale': failed or previous.get('stale') is True}
    return None


def clean_reading(value, provider):
    value = obj(value)
    time_ms = value.get('fetched_at')
    if type(time_ms) is not int or not 0 < time_ms < 10**14:
        return None
    state = value.get('state')
    allowed = ('off', 'active', 'cap_reached', 'blocked') if provider == 'claude' else ('none', 'active', 'unlimited')
    if state not in allowed:
        return None
    clean = {'state': state, 'fetched_at': time_ms, 'stale': value.get('stale') is True}
    if provider == 'claude' and state != 'off':
        code, exp = value.get('currency'), value.get('exponent')
        if isinstance(code, str) and re.fullmatch(r'[A-Z]{3}', code) and type(exp) is int and 0 <= exp <= 4:
            clean.update(currency=code, exponent=exp, spent_minor=minor(value.get('spent_minor')),
                         cap_minor=minor(value.get('cap_minor')))
    if provider == 'codex' and state == 'active':
        if (balance := credit(value.get('balance'))) is None:
            return None
        clean['balance'] = balance
        if (cap := credit(value.get('credit_cap'))) is not None and float(cap) > 0:
            clean['credit_cap'] = cap
    if state not in ('off', 'none', 'unlimited') and (stamp := reset_time(value)):
        clean['resets_at'] = stamp
    return clean


def collect(module, provider, cache_root, force=False):
    """Observe the exact provider reply already being read for plan meters."""
    original_limits = module.collect_limits
    active_reading = None
    active_owner = None
    registered_readings = {}
    limits_called = False
    attempted = False
    captured = None
    claude_home = None

    def observe(payload):
        nonlocal captured
        captured = (claude_allowance if provider == 'claude' else codex_allowance)(payload)

    if provider == 'claude':
        original_request = module.open_json

        def request(*args, **kwargs):
            nonlocal attempted
            attempted = True
            response = original_request(*args, **kwargs)
            observe(response)
            return response

        module.open_json = request

        def identity(args, kwargs):
            home = claude_home or module.config_dir()
            if value := module.current_account_id(home):
                return 'id', value
            if value := module.current_account_email(home):
                return 'email', value
            return '', ''

    else:
        original_request = module.rpc_request

        def request(proc, request_id, method, *args, **kwargs):
            nonlocal attempted
            check = method == 'account/rateLimits/read'
            if check:
                attempted = True
            response = original_request(proc, request_id, method, *args, **kwargs)
            if check:
                observe(obj(response).get('result'))
            return response

        module.rpc_request = request

        def identity(args, kwargs):
            home = args[0] if args else kwargs.get('home')
            primary = args[2] if len(args) > 2 else kwargs.get('primary', True)
            home = Path(home or module.codex_home())
            value = module.signed_in_identity(home, primary=primary)
            return ('account' if '\n' in value else ''), value

    def limits(*args, **kwargs):
        nonlocal active_reading, active_owner, attempted, captured, limits_called
        limits_called = True
        attempted, captured = False, None
        active_reading, active_owner = None, None
        kind, owner = identity(args, kwargs)
        bound = inspect.signature(original_limits).bind(*args, **kwargs)
        if force:
            bound.arguments['force'] = True
        result = original_limits(*bound.args, **bound.kwargs)
        if (kind, owner) != identity(args, kwargs):
            return result
        cache = None
        previous = None
        if owner:
            owner_bytes = (kind + '\0' + owner.strip().lower()).encode('utf-8', 'surrogatepass')
            digest = hashlib.sha256(owner_bytes).hexdigest()
            path = cache_root / f'{provider}-{digest}.json'
            cache = module.LimitsCache.at(path)
            previous = clean_reading(cache.data.get('paidAllowance'), provider)
            if kind:
                active_owner = f'{provider}:{kind}:{digest[:16]}'
        active_reading = update_reading(previous, captured, attempted or not result.get('live'), int(time.time() * 1000))
        if cache is not None and active_reading is not None and active_reading != previous:
            cache.save([], paidAllowance=active_reading)
        return result

    def account_limits(account, *args, **kwargs):
        nonlocal claude_home, active_reading, active_owner
        active_reading, active_owner = None, None
        if provider == 'claude':
            claude_home = module.expand_path(account.get('login') or account.get('home') or '~/.claude')
        try:
            entry = original_account_limits(account, *args, **kwargs)
        finally:
            claude_home = None
        registered_readings[entry['id']] = (active_reading, active_owner)
        if provider == 'claude':
            entry['mainframeDir'] = str(module.expand_path(account.get('login') or account.get('home') or '~/.claude'))
        return entry

    original_emit = module.emit

    def emit(record, *args, **kwargs):
        if limits_called:
            record['paidCollector'] = True
        current, owner = active_reading, active_owner
        for entry in record.get('accounts', []):
            reading, entry_owner = registered_readings.get(entry['id'], (None, None))
            if reading is not None:
                entry['paidAllowance'] = reading
            if entry_owner:
                entry['paidOwner'] = entry_owner
            if entry.get('active'):
                current, owner = reading, entry_owner
                if entry.get('mainframeDir'):
                    record['mainframeDir'] = entry['mainframeDir']
        if current is not None:
            record['paidAllowance'] = current
        if owner:
            record['paidOwner'] = owner
        original_emit(record, *args, **kwargs)

    if hasattr(module, 'account_limits'):
        original_account_limits = module.account_limits
        module.account_limits = account_limits
    module.collect_limits = limits
    module.emit = emit
    return module.main()


def main():
    provider, helper, cache_dir, mode, refresh = sys.argv[1:]
    # Shell or older helpers keep their normal executable entry point.
    try:
        with open(helper, 'rb') as source:
            if b'python' not in source.readline(256):
                raise ImportError
        loader = SourceFileLoader('_mainframe_collector', helper)
        module = module_from_spec(spec_from_loader(loader.name, loader))
        sys.dont_write_bytecode = True
        loader.exec_module(module)
    except (ImportError, OSError, SyntaxError, KeyError):
        os.execv(helper, [helper])
    hooks = ('open_json', 'current_account_id', 'current_account_email', 'config_dir', 'expand_path') if provider == 'claude' else ('rpc_request', 'signed_in_identity', 'codex_home')
    if not all(hasattr(module, key) for key in (*hooks, 'collect_limits', 'LimitsCache', 'emit', 'main')):
        os.execv(helper, [helper])
    if mode == 'configured' and hasattr(module, 'registered_accounts'):
        # A configured card describes its own home even when Omarchy has a registry.
        module.registered_accounts = lambda _provider: []
    sys.argv = [helper, '--limits-only']
    return collect(module, provider, Path(cache_dir), force=refresh == 'force')


if __name__ == '__main__':
    sys.exit(main())
