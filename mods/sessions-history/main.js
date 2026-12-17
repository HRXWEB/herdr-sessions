import { View, div, svg } from 'gpui-kit';
import { v_flex, h_flex, InputState, Input, Scrollbar, VirtualListScrollHandle, v_virtual_list } from 'gpui-base';
import { exec, home, appHome, checking, theme, run, focused, spaces, panes, layout, knownAgents, settings,
  props, openOverlay, closeOverlay, notify, shared } from 'herdr';
import { resumePlan, resumeHint, matchingSpace, compactHeader, filterSessions, spaceScope, repoFromGit, ago, sessionState, placeFromGit, placeFromPath,
  spaceFolders, spacePlaces, labelPlace, branchTail, sidebarSpace, RESUME_ITEM, COPIES, copyValues } from './logic.mjs';
import { Preferences, preferences, CHANGE } from './preferences.js';
import { sessionDetail } from './details.js';
import { segmented, iconButton, placeLine, fitOrHide, agentIcon } from './ui.js';

const ROW = 46;
const SCOPES = [['folder', 'This folder'], ['space', 'This space'], ['all', 'All spaces']];

// The nodes from the layout's root down to this mod's panel block.
function panelPath(node, path = []) {
  if (!node) return null;
  path = [...path, node];
  if (node.id === 'session-history-panel') return path;
  for (const child of node.children ?? []) {
    const found = panelPath(child, path);
    if (found) return found;
  }
  return null;
}

// Run the same parser on the selected core. No remote Herdr window or shared filesystem needed.
async function helperSource(name) {
  const source = await exec('cat', [appHome() + '/mods/sessions-history/' + name]);
  if (source.code !== 0 || !source.stdout) throw new Error(source.stderr || 'Cannot read ' + name);
  return source.stdout;
}

async function readSessions(machine, args, timeout) {
  const helper = appHome() + '/mods/sessions-history/reader.py';
  if (!machine) return exec('python3', ['-I', helper, ...args], { timeout });
  return exec('python3', ['-I', '-c', await helperSource('reader.py'), '--remote', ...args], { on: machine, timeout });
}

// Only IDs and the bundled scripts travel to the host. It resolves its own cache and CLI.
async function summarize(machine, args, timeout) {
  if (machine) {
    const script = await helperSource('summarize.py');
    const reader = await helperSource('reader.py');
    const config = await helperSource('summary_config.py');
    return exec('python3', ['-I', '-c', script, '--remote', reader, config, ...args], { on: machine, timeout });
  }
  const helper = appHome() + '/mods/sessions-history/summarize.py';
  const cache = appHome() + '/data/sessions-history/summaries';
  return exec('python3', ['-I', helper, args[0], cache, ...args.slice(1)], { timeout });
}

// Opens a session again: checks it can be (reader.py --validate: valid ID, not open, folder and
// session still there), then runs resumePlan's command. Throws what's wrong. The panel's Resume button
// and the row menu's Resume both come here.
async function startResume(s) {
  resumePlan(s, spaces(), panes(), focused()?.space);
  const r = await readSessions(s.machine, ['--validate', s.cwd, s.id], 30000);
  if (r.code !== 0) throw new Error((r.stderr || '').trim() || 'Project folder or session missing');
  // Resolve again after validation: spaces and their working folders may have changed.
  const plan = resumePlan(s, spaces(), panes(), focused()?.space);
  run(plan.command, plan.args);
}

export default class SessionHistory extends View {
  init(_props, cx) {
    // A copy opened as the row menu (openMenu) is only that menu, starting on its first item that works.
    if (props()?.copyMenu) {
      this.at = Math.max(0, this.menuItems(props()).findIndex(it => !it.off)); this.pending = false;
      this.handle = cx.focus_handle(); this.handle.focus(); return;
    }
    if (props()?.preferences) {
      this.preferences = new Preferences(props().machine || null, cx);
      return;
    }
    this.listOverlay = props()?.overlay;
    this.change = shared(CHANGE);
    this.options = null;
    this.rows = []; this.scope = 'space'; this.loading = false; this.error = ''; this.pending = false; this.lastLaunch = 0;
    this.opened = null; // { session, summary, summaryLoading, context, contextLoading, error }
    this.narrow = false; // the panel is narrower than the list header's full width (compactHeader)
    this.listScroll = VirtualListScrollHandle.new();
    this.pointerY = null; // the pointer over the list, in list px from its first row's top, unscrolled
    this.active = new Set(); this.scanning = false;
    this.prefetched = new Set(); this.prefetching = false; this.prefetchAgain = false;
    this.metaCache = appHome() + '/data/sessions-history/meta.json';
    this.input = InputState.new({ placeholder: 'Filter sessions…' });
    this.input.on('change', (_e, cx) => cx.notify());
    this.machine = null; this.userHome = home(); this.generation = 0;
    this.places = {}; this.locating = false; // folder → { repo, tree }, from git
    this.repos = {}; // folder → its repository (a worktree's main checkout), from git (null outside one)
    this.programs = {}; // program key → its entry in the app's program table (name, icon)
    if (checking()) return;
    cx.spawn(async cx => {
      try { this.programs = Object.fromEntries((await knownAgents()).map(p => [p.key, p])); cx.notify(); }
      catch (_e) { /* no icons: the rows keep their place for one */ }
    });
    cx.timer.every(60000, cx => { if (this.visible()) this.refresh(cx); });
    cx.timer.every(10000, cx => { if (this.visible()) this.scanActive(cx); });
  }
  // Shown now? Not while a node on the way is hidden, or a stack on the way shows another child
  // (the tab bar's side panel shows Files, Changes, GitHub or this).
  visible() {
    if (this.listOverlay) return true;
    const path = panelPath(layout());
    return Boolean(path) && path.every((node, i) => !node.hidden &&
      (node.type !== 'stack' || (node.active ?? node.children?.[0]?.id) === path[i + 1]?.id));
  }
  scanActive(cx) {
    if (this.scanning) return;
    const generation = this.generation;
    this.scanning = true;
    cx.spawn(async cx => {
      try {
        const r = await readSessions(this.machine, ['--active'], 10000);
        if (generation !== this.generation) return;
        if (r.code !== 0) throw new Error(r.stderr || 'Checking open sessions failed');
        this.active = new Set(JSON.parse(r.stdout));
        cx.notify();
      } catch (e) { if (generation === this.generation) { this.error = String(e); cx.notify(); } }
      finally { if (generation === this.generation) this.scanning = false; }
    });
  }
  refresh(cx) {
    if (this.loading) { this.refreshAgain = true; return; }
    this.loading = true; this.error = ''; if (!this.rendering) cx.notify();
    const generation = this.generation, machine = this.machine;
    this.scanActive(cx);
    cx.spawn(async cx => {
      try {
        // Every harness's sessions: Claude Code's, Codex's, Grok's and OpenCode's (reader.py knows where).
        const [r, options] = await Promise.all([
          readSessions(machine, machine ? [] : [this.metaCache], 120000),
          preferences(machine, 'get').catch(e => ({ error: String(e) })),
        ]);
        if (generation !== this.generation) return;
        if (r.code !== 0) throw new Error(r.stderr || 'Loading sessions failed');
        this.options = options;
        if (options.error) this.error = options.error;
        const lines = r.stdout.split('\n').filter(Boolean);
        if (machine) this.userHome = JSON.parse(lines.shift());
        this.rows = lines.map(line => ({ ...JSON.parse(line), machine })).sort((a,b) => b.activity-a.activity);
        this.prefetch(cx);
        this.locate(cx);
      } catch (e) { if (generation !== this.generation) return; this.error = String(e); }
      this.loading = false;
      if (this.refreshAgain) { this.refreshAgain = false; this.refresh(cx); }
      cx.notify();
    });
  }
  visibleSessions(query) {
    return filterSessions(this.rows, query, this.where(), this.repos, this.options?.config?.missingFolders)
      .filter(s => !this.active.has(s.id));
  }
  prefetch(cx) {
    const machine = this.machine, generation = this.generation;
    if (this.prefetching) { this.prefetchAgain = true; return; }
    const { config, revision, error } = this.options ?? {};
    if (error || !config?.autoGenerate || config.agent === 'off') return;
    const rows = this.visibleSessions('');
    if (!rows.length) return;
    this.prefetching = true;
    cx.spawn(async cx => {
      try {
        if (this.revision !== revision) { this.prefetched.clear(); this.revision = revision; }
        const wanted = rows.slice(0, config.prefetchCount)
          .filter(s => !this.prefetched.has(s.id + '/' + s.activity));
        if (!wanted.length) return;
        const r = await summarize(machine, ['--prefetch', ...wanted.map(s => s.id)], 600000);
        if (generation === this.generation && r.code === 0)
          for (const s of wanted) this.prefetched.add(s.id + '/' + s.activity);
      } catch (_e) { /* Opening a session reports the error and allows retry. */ }
      finally {
        if (generation === this.generation) {
          this.prefetching = false;
          if (this.prefetchAgain) { this.prefetchAgain = false; this.prefetch(cx); }
        }
      }
    });
  }
  // "repo › worktree" for every session folder that still exists and every space's folder (to find
  // the space a session ran in), asked of git once per folder, one at a time. Until it answers, and
  // for folders that are gone, the path tells what it can (placeFromPath). Runs on every draw, which
  // costs nothing once every folder is known; a new space's folder is asked the draw after it shows.
  locate(cx) {
    if (this.locating) return;
    const want = [...spaceFolders(spaces(), panes(), this.machine), ...this.rows.filter(s => s.exists && s.cwd).map(s => s.cwd)];
    const folders = [...new Set(want.filter(f => !(f in this.places)))];
    if (!folders.length) return;
    const generation = this.generation;
    this.locating = true;
    cx.spawn(async cx => {
      for (const cwd of folders) {
        try {
          const r = await exec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], { cwd, on: this.machine, timeout: 5000 });
          if (generation !== this.generation) return;
          this.places[cwd] = r.code === 0 ? placeFromGit(r.stdout, cwd) : placeFromPath(cwd, this.userHome);
          this.repos[cwd] = r.code === 0 ? repoFromGit(r.stdout) : null;
        } catch (_e) { if (generation !== this.generation) return; this.places[cwd] = placeFromPath(cwd, this.userHome); }
      }
      this.locating = false; cx.notify();
    });
  }
  place(s) { return this.places[s.cwd] ?? placeFromPath(s.cwd, this.userHome); }
  // What the scope shows, for filterSessions: This folder is exactly the focused terminal's folder,
  // This space the focused space's repository with its worktrees, or its folder (see spaceScope), All
  // spaces everything.
  where() {
    if (this.scope === 'all') return null;
    const f = focused(), space = spaces().find(p => p.id === f?.space);
    if ((space?.machine ?? null) !== this.machine) return { folder: null };
    if (this.scope === 'folder' || !space) return { folder: f?.cwd ?? null };
    return spaceScope(space, panes(), this.repos, this.userHome);
  }
  // A click shows the session in the list's place; only its Resume button opens it.
  open(s, cx) {
    const d = this.opened = { session: s, summary: null, summaryLoading: true, context: null, contextLoading: true, error: '' };
    cx.notify();
    // Each answer lands only if this session is still the one shown.
    cx.spawn(async cx => {
      try {
        const r = await summarize(s.machine, [s.id], 180000);
        if (r.code !== 0) throw new Error(r.stderr || 'Loading the summary failed');
        d.summary = JSON.parse(r.stdout);
      } catch (e) { d.error = String(e); }
      d.summaryLoading = false; if (this.opened === d) cx.notify();
    });
    cx.spawn(async cx => {
      try {
        const r = await readSessions(s.machine, s.machine ? ['--context', s.id] : ['--context', appHome() + '/data/sessions-history/context', s.id], 10000);
        if (r.code === 0) d.context = JSON.parse(r.stdout);
      } catch (_e) { /* no measurement: the row is left out */ }
      d.contextLoading = false; if (this.opened === d) cx.notify();
    });
  }
  back(cx) { this.opened = null; cx.notify(); }
  // The row menu at the pointer, as the Agents panel's right-click menu: on a right-click (`resume`)
  // Resume session, then the copies: session ID, resume command, transcript path, folder. The Copy
  // button shows only the copies. Another copy of this mod draws it (menu) from its props.
  openMenu(s, { resume = false } = {}) {
    const { repo, tree } = labelPlace(this.place(s), spacePlaces(spaces(), panes(), this.places, this.machine));
    const where = tree ? `${repo} › ${tree}` : repo, about = s.description || s.title;
    // Header, rows of 31 (Resume's with a 9px line under it), padding.
    openOverlay({ mod: 'sessions-history', kind: 'popup', width: 340, height: 26 + COPIES.length * 31 + (resume ? 40 : 0) + 12,
      props: { copyMenu: true, listOverlay: this.listOverlay, title: about && about !== where ? `${where} · ${about}` : where, values: copyValues(s),
        resume: resume ? { session: s, ...resumeHint(s, spaces(), panes(), focused()?.space) } : null } });
  }
  // The menu's rows, each with the value it shows on its right and whether it's greyed out (`off`).
  menuItems(p) {
    const copies = COPIES.map(it => ({ ...it, value: p.values[it.key] ?? 'not found', off: !p.values[it.key] }));
    return p.resume ? [{ ...RESUME_ITEM, value: p.resume.text, off: !p.resume.ok }, ...copies] : copies;
  }
  choose(item, cx) {
    const p = props();
    if (item.off || this.pending) return;
    if (item.key === RESUME_ITEM.key) return this.resumeFromMenu(p, cx);
    cx.write_to_clipboard(item.value);
    closeOverlay(p.overlay);
    // The menu is gone at once, so a short toast says what's on the clipboard.
    notify({ title: item.label.replace(/^Copy/, 'Copied'), body: item.value, level: 'success', timeout: 2500 });
  }
  // Resume from the menu: it stays open, its row reading Opening…, while the session is checked (closing
  // it would cancel that), then closes. The new tab shows it worked; a toast says what went wrong.
  resumeFromMenu(p, cx) {
    this.pending = true; cx.notify();
    cx.spawn(async () => {
      try {
        await startResume(p.resume.session);
        if (p.listOverlay) closeOverlay(p.listOverlay);
      }
      catch (e) { notify({ title: "Couldn't resume the session", body: e?.message ?? String(e), level: 'error', timeout: 6000 }); }
      closeOverlay(p.overlay);
    });
  }
  menu(t) {
    const p = props(), items = this.menuItems(p), pick = (i, cx) => this.choose(items[i], cx);
    return v_flex().id('copy-menu').track_focus(this.handle).w_full().p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === 'down') this.at = (this.at + 1) % items.length;
        else if (e.key === 'up') this.at = (this.at + items.length - 1) % items.length;
        else if (e.key === 'enter') pick(this.at, cx);
        else if (e.key === 'escape') closeOverlay(p.overlay);
        else return;
        cx.notify();
      })
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).truncate().child(p.title))
      .children(items.map((it, i) => {
        const opening = this.pending && it.key === RESUME_ITEM.key;
        const row = h_flex().id(`item-${it.key}`).h(31).px(8).gap(9).rounded(7).items_center()
          .text_color(it.off ? t.dim : t.foreground)
          .when(i === this.at && !it.off, el => el.bg(t.selected))
          .when(!it.off, el => el.hover(s => s.bg(t.hover)).on_click((_e, cx) => pick(i, cx)))
          .child(svg(`mods/sessions-history/${it.icon}.svg`).size(14).flex_none().text_color(it.off ? t.dim : t.muted))
          .child(div().flex_none().child(opening ? 'Opening…' : it.label))
          .child(div().flex_1().min_w(0).truncate().text_right().text_size(11.5).text_color(t.dim).child(it.value));
        // A line between Resume and the copies, as Herdr's own menus divide their groups.
        return it.key === RESUME_ITEM.key ? v_flex().child(row).child(div().mx(7).my(4).h(1).bg(t.border)) : row;
      }));
  }
  resume(s, cx) {
    if (this.pending || Date.now() - this.lastLaunch < 2000) return;
    const d = this.opened;
    this.pending = true; if (d) d.error = ''; cx.notify();
    cx.spawn(async cx => {
      try {
        await startResume(s);
        if (this.listOverlay) { closeOverlay(this.listOverlay); return; }
        this.lastLaunch = Date.now();
        // It runs now, so it leaves the list of closed sessions: back to the list.
        if (this.opened === d) this.opened = null;
      } catch (e) { if (d) d.error = String(e); else this.error = String(e); }
      this.pending = false; cx.notify();
    });
  }
  render(cx) {
    const t = theme();
    if (props()?.copyMenu) return this.menu(t);
    if (this.preferences) return this.preferences.render(t);
    // Opening the panel again reloads the list: sessions may have closed meanwhile.
    const shown = this.visible();
    const machine = spaces().find(s => s.id === focused()?.space)?.machine ?? null;
    const changed = machine !== this.machine;
    if (changed) {
      // Discard stale reads even if focus goes A → B → A before a response arrives.
      this.generation++;
      this.prefetched.clear(); this.prefetching = this.prefetchAgain = false;
      this.options = null; this.refreshAgain = false;
      this.machine = machine; this.userHome = machine ? '' : home();
      this.rows = []; this.active = new Set(); this.places = {}; this.repos = {};
      this.opened = null; this.error = ''; this.loading = this.scanning = this.locating = false;
    }
    const updated = this.change !== shared(CHANGE);
    this.change = shared(CHANGE);
    if (shown && (!this.shown || changed || updated) && !checking()) {
      this.rendering = true;
      try { this.refresh(cx); } finally { this.rendering = false; }
    }
    this.shown = shown;
    if (shown && !checking()) this.locate(cx);
    const f = focused();
    const query = this.input.value();
    const rows = this.visibleSessions(query);
    const count = this.pending ? 'Opening…' : this.loading && !this.rows.length ? '' : `${rows.length} closed`;
    // The card, header and list in the style of Herdr's side panels.
    const card = v_flex().id('session-history-root').size_full().min_h(0).rounded(10).overflow_hidden()
      // Its width, in window px, decides whether the list header goes compact.
      .on_size_change((size, cx) => { const narrow = compactHeader(size.width / (settings().zoom || 1)); if (narrow !== this.narrow) { this.narrow = narrow; cx.notify(); } })
      .bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13);
    const d = this.opened;
    if (d) {
      // The space as Herdr's sidebar lists it: a worktree space under its main checkout's space.
      const s = d.session, all = spaces(), ps = panes();
      const space = sidebarSpace(matchingSpace(s.cwd, all, ps, f?.space, s.machine), all, ps, this.places, this.repos);
      const at = this.place(s), place = labelPlace(at, spacePlaces(all, ps, this.places, this.machine));
      return card.child(sessionDetail(s, { ...d, userHome: this.userHome, pending: this.pending, spaceName: space?.name, place,
        program: this.programs[s.program ?? 'claude'],
        branch: branchTail(s.branch, at, place) }, t, {
        back: (_e, cx) => this.back(cx), resume: (_e, cx) => this.resume(s, cx), copy: () => this.openMenu(s) }));
    }
    return card
      .child(h_flex().h(42).flex_none().px(10).gap(8).items_center().border_b(1).border_color(t.border)
        .child(segmented('scope', SCOPES, this.scope, (k, cx) => { this.scope = k; this.prefetch(cx); cx.notify(); }, t, this.narrow))
        // All of the count or none: in a narrow panel a lone "…" says nothing.
        .child(fitOrHide(div().text_size(12).text_color(t.dim).child(count), { end: true }))
        .child(iconButton('summary-settings', 'mods/sessions-history/settings.svg', () => {
          openOverlay({ mod: 'sessions-history', kind: 'dialog', width: 464,
            props: { preferences: true, machine: this.machine } });
        }, t).tooltip('Session settings'))
        .child(iconButton('reload', 'mods/sessions-history/refresh.svg', (_e, cx) => this.refresh(cx), t, this.loading)))
      .when(Boolean(this.machine), el => el.child(div().flex_none().px(12).pt(7).text_size(11.5).text_color(t.muted).truncate().child(this.machine || '')))
      .child(v_flex().flex_none().px(10).pt(10)
        .child(h_flex().h(30).flex_none().px(8).items_center().rounded(8).border_1().border_color(t.border).bg(t.background)
          .child(Input.new(this.input).flex_1().h_full().text_size(12.5).text_color(t.foreground))))
      .when(Boolean(this.error), el => el.child(div().flex_none().px(12).pt(8).text_size(12).text_color(t.blocked).child(this.error)))
      .child(this.list(rows, query, t));
  }
  // The list: a virtual list, so hundreds of sessions cost what the visible rows cost.
  list(rows, query, t) {
    if (!rows.length) {
      const text = this.loading ? 'Loading sessions…' : query.trim() ? 'No matches'
        : { all: 'No closed sessions', space: 'No closed sessions in this space. Choose All spaces.',
          folder: 'No closed sessions in this folder. Choose This space or All spaces.' }[this.scope];
      return v_flex().flex_1().min_h(0).p(6).child(div().p(8).text_size(12).text_color(t.dim).child(text));
    }
    const at = Object.fromEntries(rows.map(s => [s.id, s]));
    const names = spacePlaces(spaces(), panes(), this.places, this.machine);
    // Hover: a row's own .hover() isn't redrawn inside a virtual list, and rows can't have handlers,
    // so the list follows the pointer and says which row is under it. The rows are rebuilt on every
    // frame the list scrolls, so the highlight follows a scroll under a still pointer too.
    const PAD = 6;
    return v_flex().id('history-area').relative().flex_1().min_h(0).p(PAD).cursor_pointer()
      .on_mouse_move((e, cx) => {
        if (!e.local_position) return;
        const before = this.hoverIndex();
        this.pointerY = e.local_position.y / (settings().zoom || 1) - PAD;
        if (this.hoverIndex() !== before) cx.notify();
      })
      .on_hover((on, cx) => { if (!on && this.pointerY != null) { this.pointerY = null; cx.notify(); } })
      .child(v_virtual_list('history-list', rows.length, ROW, i => rows[i].id,
        range => { const h = this.hoverIndex(); return rows.slice(range.start, range.end).map((s, k) => this.row(s, t, range.start + k === h, names)); })
        .track_scroll(this.listScroll)
        .on_item_click((key, cx) => { if (at[key]) this.open(at[key], cx); })
        // Right-click: the row menu, Resume and the copies, as on an agent in the Agents panel.
        .on_item_secondary_click((key) => { if (at[key]) this.openMenu(at[key], { resume: true }); }))
      .child(Scrollbar.vertical('history-list').absolute().inset_0());
  }
  // The row under the pointer, by index in the shown list; -1 when the pointer is elsewhere.
  hoverIndex() {
    if (this.pointerY == null || this.pointerY < 0) return -1;
    return Math.floor((this.pointerY + this.listScroll.offset().y) / ROW);
  }
  // One row, as the Agents panel draws an agent: the harness's icon;
  // "repo › worktree", and under it, dim, what the session was about; then how long ago and a mark.
  // Drawn inside the virtual list, so no handlers here (the list has them).
  // `names`: space names by place (spacePlaces), so a session where a space is shows its name.
  row(s, t, hovered = false, names = new Map()) {
    const state = sessionState(s).key;
    const at = this.place(s), place = labelPlace(at, names);
    const top = placeLine(place, state === 'missing', t, branchTail(s.branch, at, place));
    return h_flex().h(ROW).flex_none().px(8).gap(9).items_center().rounded(8).when(hovered, el => el.bg(t.hover))
      // The icon on the title's line, as in the Agents panel; the description under the title (16 + 9 in).
      // Centred on the line box it sits a pixel above the letters' middle, so it moves down one.
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().min_w(0).gap(9).items_center()
          .child(div().flex_none().relative().top(1).child(agentIcon(this.programs[s.program ?? 'claude'], 16, t.foreground)))
          .child(top.flex_1()))
        .child(div().min_w(0).pl(25).truncate().text_size(11.5).text_color(t.dim).child(s.description || s.title)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(s.activity)))
      // Left mid-work: a yellow dot, where Agents shows a finished agent's. Otherwise the place stays empty.
      .child(div().size(7).mx(3).flex_none().rounded(4).when(state === 'stopped', el => el.bg(t.ansi3)));
  }
}
