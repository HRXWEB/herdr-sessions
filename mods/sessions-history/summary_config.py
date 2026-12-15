"""Host-local settings and CLI model discovery for the Sessions panel."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time

AGENTS = ('claude', 'codex', 'agy')
DEFAULTS = {'agent': 'claude', 'language': 'en', 'models': {'claude': 'haiku', 'codex': '', 'agy': ''},
            'autoGenerate': True, 'prefetchCount': 20, 'missingFolders': 'allSpaces'}


def validate(value):
    if not isinstance(value, dict) or value.get('agent') not in (*AGENTS, 'off'):
        raise ValueError('Invalid summary agent')
    if value.get('language', 'en') not in ('en', 'zh'):
        raise ValueError('Invalid summary language')
    if value.get('missingFolders', 'allSpaces') not in ('never', 'allSpaces', 'always'):
        raise ValueError('Invalid visibility for missing folders')
    n = value.get('prefetchCount')
    if type(n) is not int or not 1 <= n <= 100 or type(value.get('autoGenerate')) is not bool:
        raise ValueError('Invalid automatic summary settings')
    models = value.get('models')
    if not isinstance(models, dict) or set(models) != set(AGENTS):
        raise ValueError('Missing summary model settings')
    for name in models.values():
        if not isinstance(name, str) or len(name) > 256 or name.startswith('-') or (name and not name.isprintable()):
            raise ValueError('Invalid model ID')
    return value


def load(root):
    try:
        raw = (root / 'config.json').read_bytes()
    except FileNotFoundError:
        return DEFAULTS, 'absent'
    try:
        data = json.loads(raw)
        value = {'language': DEFAULTS['language'], **data['summary'], 'missingFolders': data.get('missingFolders', DEFAULTS['missingFolders'])}
        return validate(value), hashlib.sha256(raw).hexdigest()
    except (KeyError, TypeError, ValueError):
        raise ValueError('Invalid sessions-history/config.json. Fix it or reset settings.') from None


def write(path, data):
    with tempfile.NamedTemporaryFile('w', dir=path.parent, delete=False) as tmp:
        json.dump(data, tmp, indent=2)
        tmp.write('\n')
    os.replace(tmp.name, path)


def save(root, value, expected):
    validate(value)
    root.mkdir(parents=True, exist_ok=True)
    path = root / 'config.json'
    with (root / 'config.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        raw = path.read_bytes() if path.exists() else None
        revision = hashlib.sha256(raw).hexdigest() if raw is not None else 'absent'
        if revision != expected:
            raise ValueError('Settings changed elsewhere. Reopen settings and try again.')
        if raw is not None:
            try:
                load(root)
            except ValueError:
                if value != DEFAULTS:
                    raise
                (root / ('config.corrupt-' + revision + '.json')).write_bytes(raw)
        summary = value.copy()
        visibility = summary.pop('missingFolders', DEFAULTS['missingFolders'])
        write(path, {'summary': summary, 'missingFolders': visibility})


def environment():
    return {k: v for k, v in os.environ.items()
            if k not in ('CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'HC_TERMINAL_ID')}


def claude_base():
    path = Path(os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude') / 'settings.json'
    try:
        settings = json.loads(path.read_text())
        selected = {k: settings[k] for k in ('apiKeyHelper', 'env') if k in settings}
    except (OSError, ValueError, TypeError):
        selected = {}
    return ['claude', '-p', '--settings', json.dumps(selected), '--setting-sources', '', '--strict-mcp-config',
            '--disable-slash-commands', '--no-session-persistence', '--tools', '']


def parse_models(agent, text):
    if agent == 'claude':
        rows = []
        for line in text.splitlines():
            if not line.startswith('{'):
                continue
            msg = json.loads(line)
            if msg.get('type') == 'control_response' and msg['response'].get('request_id') == 'models':
                rows = msg['response']['response']['models']
                break
        pairs = [(m['value'], m['displayName']) for m in rows if m['value'] != 'default']
    elif agent == 'codex':
        data = json.loads(text)
        rows = data['models'] if isinstance(data, dict) else data
        pairs = [(m['slug'], m.get('display_name') or m['slug']) for m in rows if m.get('visibility') == 'list']
    else:
        pairs = [line.split('\t', 1) for line in text.splitlines() if '\t' in line]
    items = [{'id': k, 'label': v} for k, v in dict(pairs).items()
             if isinstance(k, str) and k and not k.startswith('-') and isinstance(v, str) and v]
    if not items:
        raise ValueError('No selectable models returned')
    return items


def discover(agent):
    payload = ''
    if agent == 'claude':
        argv = claude_base() + ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
        payload = json.dumps({'type':'control_request', 'request_id':'models', 'request':{'subtype':'initialize'}}) + '\n'
    elif agent == 'codex':
        argv = ['codex', 'debug', 'models']
    else:
        argv = ['agy', 'models']
    with tempfile.TemporaryDirectory() as work:
        result = subprocess.run(argv, input=payload, text=True, capture_output=True, timeout=35,
                                env=environment(), cwd=work, check=True)
    return parse_models(agent, result.stdout)


def catalog(root, agent, refresh):
    if agent not in AGENTS:
        raise ValueError('Unknown agent')
    root.mkdir(parents=True, exist_ok=True)
    path = root / 'models-cache.json'

    def read():
        try:
            data = json.loads(path.read_text())
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    old = read().get(agent)
    cached = old.get('items') if isinstance(old, dict) else None
    if not isinstance(cached, list) or not all(isinstance(m, dict) and isinstance(m.get('id'), str)
                                               and isinstance(m.get('label'), str) for m in cached):
        cached = []
    if not shutil.which(agent):
        return {'items': cached, 'error': agent + ' CLI not installed on this machine.'}
    if cached and not refresh and isinstance(old.get('at'), (float, int)) and 0 <= time.time() - old['at'] < 600:
        return {'items': cached}
    try:
        items = discover(agent)
    except subprocess.TimeoutExpired:
        return {'items': cached, 'error': 'Model query timed out. Retry with Refresh.'}
    except (OSError, subprocess.SubprocessError, KeyError, ValueError, TypeError, AttributeError):
        return {'items': cached, 'error': 'Cannot list models. Check CLI login and retry.'}
    with (root / 'models.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = read()
        data[agent] = {'at': time.time(), 'items': items}
        write(path, data)
    return {'items': items}


def command(root, args):
    if args[0] == 'models':
        return catalog(root, args[1], args[2:] == ['refresh'])
    if args[0] == 'save':
        save(root, json.loads(args[2]), args[1])
    try:
        value, revision = load(root)
        error = ''
    except ValueError as exc:
        revision = hashlib.sha256((root / 'config.json').read_bytes()).hexdigest()
        value, error = DEFAULTS, str(exc)
    return {'config': value, 'revision': revision, 'defaults': DEFAULTS, 'error': error,
            'host': socket.gethostname(), 'installed': {k: bool(shutil.which(k)) for k in AGENTS}}


if __name__ == '__main__':
    os.umask(0o077)
    home = sys.argv[1] or os.environ.get('HERDR_APP_HOME') or Path.home() / '.config/herdr-app'
    try:
        print(json.dumps(command(Path(home) / 'data/sessions-history', sys.argv[2:])))
    except (OSError, ValueError) as error:
        sys.exit(str(error))
