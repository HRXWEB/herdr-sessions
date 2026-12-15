import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

script = Path(__file__).with_name('summarize.py')
spec = importlib.util.spec_from_file_location('summarize', script)
summary = importlib.util.module_from_spec(spec)
spec.loader.exec_module(summary)
config = summary.config


class ConfigTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.settings = copy.deepcopy(config.DEFAULTS)

    def test_local_settings_and_stale_writes(self):
        a, b = self.root / 'host A', self.root / 'host B'
        self.settings.update(agent='codex', autoGenerate=False, prefetchCount=7)
        self.settings['models']['codex'] = 'chosen'
        config.save(a, self.settings, 'absent')
        self.assertEqual(config.load(a)[0], self.settings)
        self.assertEqual(config.load(b), (config.DEFAULTS, 'absent'))
        with self.assertRaisesRegex(ValueError, 'elsewhere'):
            config.save(a, config.DEFAULTS, 'absent')
        self.assertEqual(config.load(a)[0], self.settings)
        self.assertEqual((a / 'config.json').stat().st_mode & 0o077, 0)

    def test_corrupt_settings_are_preserved(self):
        (self.root / 'config.json').write_text('broken')
        with self.assertRaises(ValueError):
            config.load(self.root)
        result = config.command(self.root, ['get'])
        self.assertTrue(result['error'])
        config.save(self.root, config.DEFAULTS, result['revision'])
        self.assertEqual(next(self.root.glob('config.corrupt-*.json')).read_text(), 'broken')

    def test_missing_folders_upgrades_without_changing_agent(self):
        path = self.root / 'config.json'
        old = dict(self.settings, agent='agy', autoGenerate=False)
        old.pop('missingFolders')
        path.write_text(json.dumps({'summary': old}))
        value, revision = config.load(self.root)
        self.assertEqual(value['missingFolders'], 'allSpaces')
        for mode in ['never', 'always', 'allSpaces']:
            value['missingFolders'] = mode
            config.save(self.root, value, revision)
            saved, revision = config.load(self.root)
            self.assertEqual(saved, value)
            self.assertEqual(json.loads(path.read_text())['summary'], old)
        with self.assertRaises(ValueError):
            config.save(self.root, dict(value, missingFolders='invalid'), revision)

    def test_language_upgrade_and_save(self):
        old = dict(self.settings, agent='codex')
        del old['language']
        (self.root / 'config.json').write_text(json.dumps({'summary':old}))
        value, revision = config.load(self.root)
        self.assertEqual(value['language'], 'en')
        config.save(self.root, dict(value, language='zh'), revision)
        saved, _ = config.load(self.root)
        self.assertEqual(saved['language'], 'zh')
        self.assertEqual(saved['agent'], 'codex')
        with self.assertRaises(ValueError):
            config.validate(dict(value, language='invalid'))

    def test_chinese_cli_prompts(self):
        for agent in config.AGENTS:
            out = '摘要' if agent != 'agy' else json.dumps({'event':'result','result':{'status':'SUCCESS','response':'摘要'}})
            with patch.object(summary.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, out)) as run:
                self.assertEqual(summary.generate_summary('dialog', agent, 'chosen', 'zh'), '摘要')
                argv, text = run.call_args.args[0], run.call_args.kwargs['input']
                if agent == 'claude':
                    self.assertEqual(argv[argv.index('--system-prompt')+1], summary.PROMPTS['zh'])
                else:
                    if agent == 'agy':
                        text = json.loads(text)['message']['content']
                    self.assertEqual(text, summary.PROMPTS['zh'] + '\n\ndialog')

    def test_summary_language_cache(self):
        source = summary.Source('example', lambda: [1], lambda: 'dialog')
        def read(language, generate):
            return summary.session_summary(source, self.root, generate,
                                           settings=dict(self.settings, language=language))['summary']
        fail = lambda _: self.fail('unexpected regeneration')
        self.assertEqual(read('en', lambda _: 'English text'), 'English text')
        zh = read('zh', lambda _: '中文' * 100)
        self.assertEqual(zh, '中文' * 79 + '中…')
        self.assertEqual(read('en', fail), 'English text')
        self.assertEqual(read('zh', fail), zh)

    def test_bounds(self):
        for changes in [dict(agent='shell'), dict(prefetchCount=0), dict(prefetchCount=101),
                        dict(autoGenerate='false'), dict(models={})]:
            with self.assertRaises(ValueError):
                config.validate({**self.settings, **changes})

    def test_cli_formats(self):
        response = {'type':'control_response', 'response':{'request_id':'models', 'response':{'models':[
            {'value':'haiku','displayName':'Haiku 5.5'}, {'value':'default','displayName':'Default'}]}}}
        self.assertEqual(config.parse_models('claude', json.dumps(response)), [{'id':'haiku','label':'Haiku 5.5'}])
        codex = {'models':[{'slug':'shown','visibility':'list'}, {'slug':'hidden','visibility':'hide'}]}
        self.assertEqual(config.parse_models('codex', json.dumps(codex)), [{'id':'shown','label':'shown'}])
        self.assertEqual(config.parse_models('agy', 'Fetching...\nm-low\tM (Low)\n'), [{'id':'m-low','label':'M (Low)'}])

    def test_catalog_ttl_refresh_and_timeout(self):
        with patch.object(config.shutil, 'which', return_value='/bin/cli'), patch.object(config, 'discover') as discover:
            discover.return_value = [{'id':'a', 'label':'A'}]
            with patch.object(config.time, 'time', return_value=100):
                config.catalog(self.root, 'agy', False)
            with patch.object(config.time, 'time', return_value=699):
                config.catalog(self.root, 'agy', False)
                self.assertEqual(discover.call_count, 1)
            with patch.object(config.time, 'time', return_value=700):
                config.catalog(self.root, 'agy', False)
                self.assertEqual(discover.call_count, 2)
                discover.side_effect = subprocess.TimeoutExpired('agy', 35)
                stale = config.catalog(self.root, 'agy', True)
                self.assertEqual(stale['items'][0]['id'], 'a')
                self.assertIn('timed out', stale['error'])

    def test_cli_invocations(self):
        for agent in config.AGENTS:
            out = 'done' if agent != 'agy' else json.dumps({'event':'result','result':{'status':'SUCCESS','response':'done'}})
            with patch.object(summary.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, out)) as run:
                self.assertEqual(summary.generate_summary('sample input', agent, 'chosen'), 'done')
                argv = run.call_args.args[0]
                self.assertEqual(argv[0], agent)
                self.assertEqual(argv[argv.index('--model')+1], 'chosen')
                self.assertIn('sample input', run.call_args.kwargs['input'])
                self.assertNotIn('sample input', str(argv))
                if agent == 'codex':
                    self.assertIn('--ephemeral', argv)
                    self.assertIn('read-only', argv)
                if agent == 'agy':
                    self.assertIn('--sandbox', argv)
                    self.assertEqual(json.loads(run.call_args.kwargs['input'])['event'], 'user')

    def test_legacy_model_switch_and_off(self):
        source = summary.Source('example', lambda: [1], lambda: 'text')
        key = hashlib.sha256(b'example').hexdigest()
        legacy = {'fingerprint':['example', 1, 'claude-v1', summary.PROMPT, summary.SUMMARY_MODEL],
                  'result':{'summary':'legacy', 'summarySource':'claude'}}
        (self.root / (key + '.json')).write_text(json.dumps(legacy))
        def read(agent, model='', generate=None):
            self.settings['agent'] = agent
            if agent != 'off':
                self.settings['models'][agent] = model
            return summary.session_summary(source, self.root, generate or (lambda _: self.fail('unexpected generation')),
                                           settings=self.settings)
        self.assertEqual(read('claude', 'haiku'), legacy['result'])
        self.assertEqual(read('off'), legacy['result'])
        self.settings['language'] = 'zh'
        self.assertEqual(read('claude', 'haiku', lambda _: '新摘要')['summary'], '新摘要')
        self.settings['language'] = 'en'
        read('codex', 'a', lambda _: 'first')
        read('codex', 'b', lambda _: 'second')
        self.assertEqual(read('codex', 'a')['summary'], 'first')
        self.assertEqual(read('agy', 'a', lambda _: 'third')['summarySource'], 'agy')
        source.stamp = lambda: [2]
        self.assertTrue(read('off')['unavailable'])

    def test_prefetch_respects_settings_and_stops_after_change(self):
        project = self.root / '.claude/projects/example'
        project.mkdir(parents=True)
        ids = ['12345678-1234-1234-1234-123456789ab' + digit for digit in '123']
        for sid in ids:
            (project / (sid+'.jsonl')).write_text(json.dumps({'type':'user','message':{'content':'hello'}}))
        cli = self.root / 'codex'
        cli.write_text('#!/bin/sh\necho called >> "$HOME/calls"\necho summary\n')
        cli.chmod(0o700)
        env = {'HOME':str(self.root), 'PATH':str(self.root)+':/usr/bin:/bin'}
        def run():
            config.save(self.root, self.settings, config.load(self.root)[1])
            subprocess.run([sys.executable, '-I', str(script), '--prefetch', str(self.root/'summaries'), *ids],
                           env=env, check=True)
        self.settings.update(agent='codex', autoGenerate=False)
        run()
        self.assertFalse((self.root/'calls').exists())
        self.settings.update(autoGenerate=True, prefetchCount=1)
        run()
        self.assertEqual((self.root/'calls').read_text().splitlines(), ['called'])
        self.settings.update(prefetchCount=3)
        with cli.open('a') as f:
            f.write('echo " " >> "$HOME/config.json"\n')
        run()
        self.assertEqual((self.root/'calls').read_text().splitlines(), ['called','called'])


if __name__ == '__main__':
    unittest.main()
