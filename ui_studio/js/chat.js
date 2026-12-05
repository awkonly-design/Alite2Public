// AI chat panel: talks to the Claude Code or Codex CLI that the server runs (mcp/agent.js, socket /agent).
// The AI edits this editor tab through the alite2-ui MCP tools while the user watches; actions that need permission
// show an Allow / Deny card.
import { h } from './icons.js';

const STORE = 'alite2.chat.v1';
const MAX_ITEMS = 300;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/** Small markdown subset: ``` blocks, | tables |, `code`, **bold**, line breaks. Everything is escaped first. */
const inline = (s) => esc(s).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
function table(lines) {
  const rows = lines.filter((l) => !/^\s*\|?\s*:?-{2,}/.test(l)).map(cells);
  const [head, ...body] = rows;
  return '<table><tr>' + head.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr>'
    + body.map((r) => '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') + '</table>';
}
function md(src) {
  return String(src).split(/```[^\n]*\n?/).map((part, i) => {
    if (i % 2) return `<pre>${esc(part.replace(/\n$/, ''))}</pre>`;
    const out = [];
    const lines = part.split('\n');
    for (let j = 0; j < lines.length; j++) {
      if (/^\s*\|.*\|\s*$/.test(lines[j])) {
        const t = [];
        while (j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j])) t.push(lines[j++]);
        j--;
        out.push(table(t));
      } else out.push(inline(lines[j]) + (j < lines.length - 1 ? '<br>' : ''));
    }
    return out.join('');
  }).join('');
}
const brief = (input) => {
  if (!input || typeof input !== 'object') return '';
  const s = Object.entries(input).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
  return s.length > 90 ? s.slice(0, 90) + '…' : s;
};

export class ChatPanel {
  constructor(app) {
    this.app = app;
    this.tab = document.querySelector('#right-tabs .tab[data-tab="ai"]');
    this.page = document.getElementById('ai-body');
    this.info = null; this.ws = null; this.busy = false; this.delay = 1000;
    this.els = new WeakMap(); // item -> its element (kept out of localStorage)
    this.state = this.load();
    this.build();
    if (location.protocol.startsWith('http')) this.connect();
  }

  // ---------------------------------------------------------------- persistence (per agent: session id + transcript)
  load() { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } }
  save() { try { localStorage.setItem(STORE, JSON.stringify(this.state)); } catch { /* storage full or off */ } }
  get conv() {
    const k = this.info?.agent || 'none';
    return (this.state[k] ||= { session: null, items: [] });
  }
  push(item) {
    const c = this.conv;
    c.items.push(item);
    if (c.items.length > MAX_ITEMS) c.items.splice(0, c.items.length - MAX_ITEMS);
    this.save();
    return item;
  }

  // ---------------------------------------------------------------- UI
  build() {
    this.list = h('div', { class: 'chat-list' });
    this.input = h('textarea', { class: 'chat-input', rows: 3, placeholder: 'e.g. Move the battery icon 4 px to the right on MainScreen', spellcheck: 'false' });
    this.sendBtn = h('button', { class: 'btn primary chat-send', onclick: () => (this.busy ? this.stop() : this.send()) }, 'Send');
    this.status = h('span', { class: 'chat-status' });
    this.newBtn = h('button', { class: 'btn chat-new', title: 'New conversation (forgets the previous one)', onclick: () => this.reset() }, 'New chat');
    this.input.addEventListener('keydown', (e) => {
      // Enter sends, Shift+Enter is a new line; ignore Enter while a Korean/Japanese IME is composing
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); if (!this.busy) this.send(); }
      e.stopPropagation();
    });
    this.page.append(this.list, h('div', { class: 'chat-foot' }, this.input, h('div', { class: 'chat-row' }, this.status, this.newBtn, this.sendBtn)));
  }

  connect() {
    let ws;
    try { ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/agent`); }
    catch { return this.retry(); }
    this.ws = ws;
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } this.onMessage(m); };
    ws.onclose = () => {
      this.ws = null;
      if (this.busy) this.finish({ ok: false, error: 'Lost the connection to the server' });
      this.retry();
    };
  }
  retry() { setTimeout(() => this.connect(), this.delay); this.delay = Math.min(this.delay * 1.6, 10000); }

  onMessage(m) {
    if (m.type === 'info') {
      this.delay = 1000;
      const first = !this.info;
      this.info = m;
      this.tab.hidden = !m.available;
      this.tab.textContent = m.available ? `AI · ${m.label}` : 'AI';
      if (!m.available && this.tab.classList.contains('active')) this.app.showRightTab('selection');
      if (first) this.app.log(m.available ? `AI chat: ${m.label} CLI` : `AI chat off (${m.reason}). Use an AI assistant over MCP.`, m.available ? 'ok' : 'info');
      this.render();
    } else if (m.type === 'event') this.onEvent(m);
  }

  render() {
    this.list.textContent = '';
    if (!this.conv.items.length) {
      this.list.append(h('div', { class: 'chat-empty', html: `Ask <b>${esc(this.info?.label || 'AI')}</b> anything you would ask it in the terminal: change the screens, the firmware code, build.<br>Each UI change it makes can be undone (Ctrl+Z). Other actions that need your permission show an Allow / Deny card here.<br><br>Enter sends · Shift+Enter new line` }));
    }
    for (const it of this.conv.items) this.list.append(this.view(it));
    this.scroll();
  }
  view(it) {
    if (it.role === 'user') return h('div', { class: 'chat-msg user' }, it.text);
    if (it.role === 'ai') { const el = h('div', { class: 'chat-msg ai', html: md(it.text) }); this.els.set(it, el); return el; }
    if (it.role === 'tool') {
      const el = h('details', { class: 'chat-tool ' + (it.ok == null ? 'run' : it.ok ? 'ok' : 'fail') },
        h('summary', null, h('span', { class: 'mark' }, it.ok == null ? '…' : it.ok ? '✓' : '✗'), h('span', { class: 'name' }, it.name), h('span', { class: 'args' }, brief(it.input))),
        h('pre', null, JSON.stringify(it.input ?? {}, null, 2) + (it.result ? '\n\n→ ' + it.result : '')));
      this.els.set(it, el); return el;
    }
    if (it.role === 'perm') { const el = this.permView(it); this.els.set(it, el); return el; }
    return h('div', { class: 'chat-note ' + (it.level || '') }, it.text);
  }
  /** A permission question of the AI: everything it wants to run or write (scrollable, never cut), then the buttons. */
  permView(it) {
    const inp = it.input || {};
    const body = [];
    const block = (label, text) => {
      const t = String(text ?? '');
      const lines = t.split('\n').length;
      body.push(h('div', { class: 'perm-label' }, label, lines > 12 || t.length > 1500 ? h('span', { class: 'perm-long' }, ' ' + '{n} lines · {c} characters: scroll to read all of it'.replace('{n}', lines).replace('{c}', t.length)) : null),
        h('pre', null, t));
    };
    const edits = Array.isArray(inp.edits) ? inp.edits : null;
    if (typeof inp.command === 'string') { block('command', inp.command); if (inp.description) body.push(h('div', { class: 'perm-desc' }, inp.description)); }
    else if (typeof inp.file_path === 'string' || typeof inp.notebook_path === 'string') {
      body.push(h('div', { class: 'perm-file' }, inp.file_path || inp.notebook_path));
      if (inp.content != null) block('content', inp.content);
      if (inp.old_string != null || inp.new_string != null) {
        block('old_string', inp.old_string); block('new_string', inp.new_string);
        if (inp.replace_all) body.push(h('div', { class: 'perm-desc' }, '(replaces every occurrence)'));
      }
      if (edits) edits.forEach((e, i) => { block('edit {i}'.replace('{i}', i + 1) + ' · old_string', e.old_string); block('edit {i}'.replace('{i}', i + 1) + ' · new_string', e.new_string); });
      if (inp.new_source != null) block(`new_source (${inp.edit_mode || 'replace'}${inp.cell_id ? ', ' + inp.cell_id : ''})`, inp.new_source);
      const known = new Set(['file_path', 'notebook_path', 'content', 'old_string', 'new_string', 'replace_all', 'edits', 'new_source', 'edit_mode', 'cell_id', 'cell_type']);
      const rest = Object.fromEntries(Object.entries(inp).filter(([k]) => !known.has(k)));
      if (Object.keys(rest).length) block('input', JSON.stringify(rest, null, 2));
    } else if (typeof inp.url === 'string') { body.push(h('div', { class: 'perm-file' }, inp.url)); if (inp.prompt) body.push(h('div', { class: 'perm-desc' }, inp.prompt)); }
    else block('input', JSON.stringify(inp, null, 2));
    const state = { allow: 'allowed', always: 'allowed for this chat', deny: 'denied', expired: 'not answered' }[it.state];
    const al = it.always;
    const alLabel = al && { command: 'Allow this command for this chat', edits: 'Allow file edits in the working folder for this chat', file: 'Allow edits to this file for this chat',
      domain: 'Allow {v} for this chat'.replace('{v}', al.value), tool: 'Allow {t} for this chat'.replace('{t}', it.tool) }[al.kind];
    return h('div', { class: 'chat-perm ' + (it.state || 'ask') },
      h('div', { class: 'perm-head' }, state ? '' : 'Allow ', h('b', null, it.tool), state ? h('span', { class: 'perm-state' }, state) : '?'),
      ...body,
      it.state ? null : h('div', { class: 'perm-btns' },
        h('button', { class: 'btn primary small', onclick: () => this.answer(it, true, false) }, 'Allow'),
        alLabel ? h('button', { class: 'btn small', onclick: () => this.answer(it, true, true) }, alLabel) : null,
        h('button', { class: 'btn small perm-deny', onclick: () => this.answer(it, false, false) }, 'Deny')));
  }
  answer(it, allow, always) {
    if (it.state) return;
    this.ws?.send(JSON.stringify({ type: 'permission', id: it.qid, allow, always }));
    it.state = allow ? (always ? 'always' : 'allow') : 'deny';
    this.els.get(it)?.replaceWith(this.view(it));
    this.save();
    this.input.focus();
  }
  add(item) {
    const it = this.push(item);
    this.list.querySelector('.chat-empty')?.remove();
    this.list.append(this.view(it));
    this.scroll();
    return it;
  }
  scroll() { this.list.scrollTop = this.list.scrollHeight; }

  // ---------------------------------------------------------------- conversation
  send() {
    const text = this.input.value.trim();
    if (!text || this.busy) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) { this.add({ role: 'note', level: 'err', text: 'Not connected to the server' }); return; }
    if (!this.app.bridge.connected) this.add({ role: 'note', level: 'warn', text: 'The editor bridge is not connected: the AI may not be able to change the screens' });
    this.input.value = '';
    this.add({ role: 'user', text });
    this.ws.send(JSON.stringify({ type: 'send', text, session: this.conv.session }));
    this.setBusy(true);
  }
  stop() { this.ws?.send(JSON.stringify({ type: 'stop' })); }
  reset() {
    if (this.busy) return;
    this.ws?.send(JSON.stringify({ type: 'reset' })); // forget "allow for this conversation"
    this.conv.session = null; this.conv.items = [];
    this.save(); this.render();
    this.input.focus();
  }
  setBusy(b) {
    this.busy = b;
    this.sendBtn.textContent = b ? 'Stop' : 'Send';
    this.sendBtn.classList.toggle('danger', b);
    this.newBtn.disabled = b;
    clearInterval(this.timer);
    if (b) {
      const t0 = Date.now();
      const tick = () => { this.status.textContent = `${this.info?.label || 'AI'} working… ${Math.round((Date.now() - t0) / 1000)} s`; };
      tick(); this.timer = setInterval(tick, 1000);
    } else this.status.textContent = '';
  }

  onEvent(e) {
    const c = this.conv;
    switch (e.kind) {
      case 'session':
        c.session = e.id; this.save(); break;
      case 'delta': // streamed text of the current reply
        if (!this.cur) this.cur = this.add({ role: 'ai', text: '' });
        this.cur.text += e.text;
        this.els.get(this.cur).innerHTML = md(this.cur.text);
        this.scroll(); break;
      case 'text': // a finished text block (replaces what was streamed)
        if (!e.text?.trim()) { this.cur = null; break; }
        if (!this.cur) this.cur = this.add({ role: 'ai', text: '' });
        this.cur.text = e.text;
        this.els.get(this.cur).innerHTML = md(e.text);
        this.cur = null; this.save(); this.scroll(); break;
      case 'tool':
        this.cur = null;
        (this.tools ||= new Map()).set(e.id, this.add({ role: 'tool', name: e.name, input: e.input, ok: null })); break;
      case 'tool_result': {
        const it = this.tools?.get(e.id);
        if (!it) break;
        it.ok = e.ok; it.result = (e.text || '').slice(0, 4000);
        const old = this.els.get(it);
        old?.replaceWith(this.view(it));
        this.save(); break;
      }
      case 'permission':
        this.cur = null;
        this.add({ role: 'perm', qid: e.id, tool: e.tool, input: e.input, always: e.always, state: null });
        if (!this.tab.classList.contains('active')) this.app.showRightTab('ai');
        this.app.toast(`${this.info?.label || 'AI'} asks to run ${e.tool}`, 'warn');
        break;
      case 'notice':
        this.add({ role: 'note', level: 'warn', text: e.text }); break;
      case 'done':
        this.finish(e); break;
    }
  }
  finish(e) {
    this.cur = null; this.tools = null;
    for (const it of this.conv.items) {
      if (it.role === 'tool' && it.ok == null) it.ok = false;
      if (it.role === 'perm' && !it.state) it.state = 'expired';
    }
    if (!e.ok) this.add({ role: 'note', level: e.stopped ? 'warn' : 'err', text: e.error || 'Failed' });
    // a failed first turn can leave a session id that cannot be resumed: start fresh next time
    if (!e.ok && !e.stopped && this.conv.items.filter((i) => i.role === 'user').length <= 1) this.conv.session = null;
    this.save();
    this.setBusy(false);
    this.render();
  }
}
