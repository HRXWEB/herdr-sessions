// Run the rendered dialog's callbacks with GPUI's (event, context) arguments.
// The Python helper writes to a temporary app home, including in remote mode.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const source = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const buttons = new Map();
function element() {
  let id;
  const el = new Proxy({}, { get: (_, key) => (...args) => {
    if (key === 'id') id = args[0];
    if (key === 'on_click') buttons.set(id, args[0]);
    if (key === 'when' && args[0]) args[1](el);
    return el;
  }});
  return el;
}
const factory = { new: element };
const cx = {
  focus_handle: () => ({ focus() {} }), notify() {},
  spawn(task) { this.pending = task(this); },
};
const moduleBody = name => source(name).replace(/^import .*;$/gm, '').replace(/^export /gm, '');

for (const machine of [null, 'mba']) {
  const root = mkdtempSync(join(tmpdir(), 'session-save-'));
  try {
    let closed = false, changed = false, fail = true;
    const Preferences = runInNewContext(moduleBody('ui.js') + '\n' + moduleBody('preferences.js') + '\nPreferences', {
      div: element, svg: element, h_flex: element, v_flex: element, Input: factory, Popup: factory,
      Select: factory, ScrollHandle: factory, InputState: { new: () => ({
        on() {}, set_value(v) { this.text = v; }, value() { return this.text; },
      }) },
      checking: () => true, props: () => ({overlay: 'dialog'}),
      setShared() { changed = true; }, closeOverlay(id) { closed = id === 'dialog'; },
      appHome: () => root, readTextFile: () => source('summary_config.py'),
      exec(cmd, args, opts) {
        assert.equal(opts.on, machine);
        if (fail) throw new Error('offline');
        if (!machine) args[1] = new URL('summary_config.py', import.meta.url).pathname;
        const stdout = execFileSync(cmd, args, {encoding:'utf8', env:{PATH:'/usr/bin:/bin', HERDR_APP_HOME:root}});
        return {code:0, stdout};
      },
    });
    const dialog = new Preferences(machine, cx);
    async function click(id) {
      buttons.clear();
      dialog.render({});
      assert.ok(buttons.has(id), id);
      buttons.get(id)({button:'left'}, cx);
      await cx.pending;
    }
    dialog.error = 'offline';
    fail = false;
    await click('retry');
    assert.equal(dialog.draft.language, 'en');
    await click('language-zh');
    assert.equal(dialog.draft.language, 'zh');
    dialog.draft.agent = 'off';
    await click('missing-never');
    assert.equal(dialog.draft.missingFolders, 'never');
    await click('reset-summary');
    assert.equal(dialog.draft.missingFolders, 'allSpaces');
    assert.equal(dialog.draft.language, 'en');
    await click('language-zh');
    await click('missing-always');
    assert.equal(dialog.draft.agent, 'claude');
    dialog.draft.agent = 'agy';
    dialog.draft.models.agy = 'gemini-4-hydrogen-low';
    fail = true;
    await click('save-summary');
    assert.match(dialog.error, /offline/);
    assert.equal(dialog.saving, false);
    assert.equal(closed, false);
    fail = false;
    await click('save-summary');
    assert.ok(changed && closed, dialog.error);
    const data = JSON.parse(readFileSync(join(root, 'data/sessions-history/config.json'), 'utf8'));
    assert.equal(data.missingFolders, 'always');
    const saved = data.summary;
    assert.equal(saved.agent, 'agy');
    assert.equal(saved.language, 'zh');
    assert.equal(saved.models.agy, 'gemini-4-hydrogen-low');
    assert.equal(saved.prefetchCount, 20);
  } finally { rmSync(root, {recursive:true, force:true}); }
}
console.log('Local and remote settings button tests passed.');
