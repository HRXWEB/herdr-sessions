import { div } from 'gpui-kit';
import { h_flex, v_flex, Input, InputState, Popup, Select, ScrollHandle } from 'gpui-base';
import { appHome, exec, readTextFile, closeOverlay, props, setShared, checking } from 'herdr';
import { button, iconButton, segmented } from './ui.js';

const AGENTS = { claude: 'Claude', codex: 'Codex', agy: 'Agy', off: 'Off' };
export const CHANGE = 'sessions-history.configChanged';

export async function preferences(machine, ...args) {
  const path = appHome() + '/mods/sessions-history/summary_config.py';
  const script = machine ? ['-c', await readTextFile(path), ''] : [path, appHome()];
  const r = await exec('python3', ['-I', ...script, ...args], { on: machine, timeout: 45000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || 'Cannot load summary settings.');
  return JSON.parse(r.stdout);
}

// The dialog keeps the machine that opened it, even if focus moves while a request is pending.
export class Preferences {
  constructor(machine, cx) {
    this.machine = machine;
    this.handle = cx.focus_handle();
    this.trigger = cx.focus_handle();
    this.menu = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.handle.focus();
    this.count = InputState.new({ value: '20' });
    this.count.on('change', (_e, cx) => cx.notify());
    this.ticket = 0;
    this.items = [];
    if (!checking()) this.load(cx);
  }
  load(cx) {
    this.error = '';
    cx.spawn(async cx => {
      try {
        this.data = await preferences(this.machine, 'get');
        this.apply(this.data.config, cx);
        this.error = this.data.error;
      } catch (e) { this.error = String(e); }
      cx.notify();
    });
  }
  apply(value, cx) {
    this.draft = { ...value, models: { ...value.models } };
    this.count.set_value(String(value.prefetchCount));
    this.query(cx);
  }
  query(cx, refresh = false) {
    const ticket = ++this.ticket, agent = this.draft.agent;
    if (!refresh) this.items = [];
    this.warning = '';
    this.loading = agent !== 'off' && (refresh || this.data.installed[agent]);
    if (!this.loading && agent !== 'off') this.warning = AGENTS[agent] + ' CLI not installed on this machine.';
    cx.notify();
    if (!this.loading) return;
    cx.spawn(async cx => {
      try {
        const result = await preferences(this.machine, 'models', agent, ...(refresh ? ['refresh'] : []));
        if (ticket !== this.ticket) return;
        this.items = result.items;
        if (this.open === 'Model') this.index = 0;
        if (!result.error) this.data.installed[agent] = true;
        this.warning = result.error || '';
        const selected = this.draft.models[agent];
        if (!this.warning && selected && !this.items.some(m => m.id === selected))
          this.warning = 'Saved model is no longer listed. Choose another model.';
      } catch (e) { if (ticket === this.ticket) this.warning = String(e); }
      if (ticket === this.ticket) { this.loading = false; cx.notify(); }
    });
  }
  save(cx) {
    if (this.saving) return;
    const count = Number(this.count.value());
    const value = JSON.stringify({ ...this.draft, prefetchCount: Number.isInteger(count) && count >= 1 && count <= 100
      ? count : this.draft.prefetchCount });
    this.saving = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        await preferences(this.machine, 'save', this.data.revision, value);
        setShared(CHANGE, Date.now());
        closeOverlay(props().overlay);
      } catch (e) { this.saving = false; this.error = String(e); cx.notify(); }
    });
  }
  select(t, key, choices, current, choose) {
    const open = this.open === key;
    const setOpen = (yes, cx) => {
      this.open = yes ? key : null;
      this.index = Math.max(0, choices.findIndex(m => m.id === current));
      if (yes) this.scroll.scroll_to_item(this.index);
      (yes ? this.menu : this.handle).focus();
      cx.notify();
    };
    const pick = (item, cx) => { setOpen(false, cx); choose(item.id, cx); };
    const trigger = h_flex().id(key + '-trigger').w(232).h(32).px(10).items_center().gap(6)
      .rounded(7).border_1().border_color(t.border).bg(t.raised).cursor_pointer()
      .hover(s => s.bg(t.hover)).on_click((_e, cx) => setOpen(!open, cx))
      .child(div().flex_1().truncate().child(choices.find(m => m.id === current)?.label ?? current))
      .child(div().text_color(t.muted).child('⌄'));
    const menu = v_flex().id(key + '-list').w(268).p(4).rounded(8).border_1().border_color(t.border)
      .bg(t.popover).track_focus(this.menu).on_key_down((e, cx) => {
        if (e.key === 'escape') setOpen(false, cx);
        else if (e.key === 'enter') pick(choices[this.index], cx);
        else if (e.key === 'up' || e.key === 'down') {
          this.index = (this.index + (e.key === 'down' ? 1 : choices.length - 1)) % choices.length;
          this.scroll.scroll_to_item(this.index);
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .child(v_flex().id(key + '-scroll').h(Math.min(240, choices.length * 30)).overflow_y_scrollbar()
        .track_scroll(this.scroll).children(choices.map((item, i) => h_flex().id(key + '-' + i)
          .h(30).flex_none().px(9).items_center().rounded(5).text_size(13).text_color(t.foreground)
          .when(this.index === i, el => el.bg(t.selected)).cursor_pointer().hover(s => s.bg(t.hover))
          .on_click((_e, cx) => pick(item, cx)).child(div().flex_1().truncate().child(item.label))
          .when(item.id === current, el => el.child(div().text_color(t.accent).child('✓'))))));
    return Select.new(key).accessibility_label(key).open(open)
      .when(open, el => el.track_focus(this.trigger)).content_focus_handle(this.menu)
      .on_open_change((yes, cx) => setOpen(yes, cx))
      .child(Popup.new(key + '-popup', trigger).anchor('top_right').when(open, el => el.content(menu)));
  }
  render(t) {
    const cancel = () => closeOverlay(props().overlay);
    const host = this.machine || this.data?.host || 'This computer';
    const form = v_flex().id('summary-preferences').track_focus(this.handle).w_full().p(20).gap(14)
      .text_color(t.foreground).text_size(13)
      .child(h_flex().items_center().child(div().flex_1().font_semibold().text_size(16).child('Session Settings'))
        .child(div().text_color(t.muted).truncate().child(host)));
    if (!this.draft) return form.child(div().child(this.error || 'Loading settings…'))
      .when(Boolean(this.error), el => el.child(button('retry', 'Retry', (_e, cx) => this.load(cx), t)));
    const d = this.draft, agent = d.agent, off = agent === 'off';
    const valid = off || !d.autoGenerate || /^([1-9][0-9]?|100)$/.test(this.count.value());
    const row = (name, control) => h_flex().items_center().gap(10).child(div().flex_1().child(name)).child(control);
    const agents = Object.entries(AGENTS).map(([id, label]) => ({ id,
      label: id === 'off' || this.data.installed[id] ? label : label + ' · Not installed' }));
    form.child(row('Missing folders', segmented('missing', [
      ['never', 'Hide'], ['allSpaces', 'All spaces only'], ['always', 'Show']
    ], d.missingFolders, (value, cx) => { d.missingFolders = value; cx.notify(); }, t, true)));
    form.child(div().text_size(12).text_color(t.muted).child('Includes sessions from deleted worktrees.'));
    form.child(div().h(1).bg(t.border));
    form.child(row('Agent', h_flex().w(262).child(this.select(t, 'Agent', agents, agent, (id, cx) => {
      d.agent = id; this.query(cx);
    }))));
    if (!off) {
      form.child(row('Model', h_flex().items_center().gap(8)
        .child(this.select(t, 'Model', [{id:'', label:'CLI default'}, ...this.items], d.models[agent],
          (id, cx) => { d.models[agent] = id; if (this.warning?.startsWith('Saved model')) this.warning = ''; cx.notify(); }))
        .child(iconButton('refresh-models', 'mods/sessions-history/refresh.svg',
          (_e, cx) => { if (!this.loading) this.query(cx, true); }, t, this.loading).tooltip('Refresh models'))));
      if (this.loading || this.warning) form.child(div().text_size(12).text_color(t.muted)
        .child(this.loading ? 'Loading models…' : this.warning));
      form.child(row('Summary language', segmented('language', [['zh', '中文'], ['en', 'English']],
        d.language, (value, cx) => { d.language = value; cx.notify(); }, t)));
      form.child(row('Auto-generate summaries', segmented('auto', [['yes','On'], ['no','Off']],
        d.autoGenerate ? 'yes' : 'no', (v, cx) => { d.autoGenerate = v === 'yes'; cx.notify(); }, t)));
      if (d.autoGenerate) form.child(row('Recent sessions (1–100)', div().w(74).h(30).px(8).border_1()
        .border_color(valid ? t.border : t.blocked).rounded(6).child(Input.new(this.count).w_full().h_full())));
    }
    form.child(div().text_size(12).text_color(t.muted).child(off ? 'Show saved summaries and descriptions only.'
      : 'Summaries use the selected CLI and account on ' + host + '.'));
    if (this.error) form.child(div().text_size(12).text_color(t.blocked).child(this.error));
    return form.child(h_flex().items_center().gap(8).border_t(1).border_color(t.border).pt(14)
      .child(button('reset-summary', 'Reset to defaults', (_e, cx) => {
        this.error = ''; this.apply(this.data.defaults, cx);
      }, t)).child(div().flex_1()).child(button('cancel-summary', 'Cancel', cancel, t))
      .child(button('save-summary', this.saving ? 'Saving…' : 'Save', (_e, cx) => this.save(cx), t, true,
        this.saving || !valid || (this.error === this.data.error && !!this.error) ? 'Check settings' : null)));
  }
}
