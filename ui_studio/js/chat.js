// AI chat panel: talks to the Claude Code or Codex CLI that the server runs (mcp/agent.js, socket /agent).
// The AI edits this editor tab through the alite2-ui MCP tools while the user watches, and may edit the firmware code.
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
      this.list.append(h('div', { class: 'chat-empty', html: `Ask <b>${esc(this.info?.label || 'AI')}</b> to change the screens, the firmware code or to build.<br>Each UI change it makes can be undone (Ctrl+Z).<br><br>Enter sends · Shift+Enter new line` }));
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
    return h('div', { class: 'chat-note ' + (it.level || '') }, it.text);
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
      case 'notice':
        this.add({ role: 'note', level: 'warn', text: e.text }); break;
      case 'done':
        this.finish(e); break;
    }
  }
  finish(e) {
    this.cur = null; this.tools = null;
    for (const it of this.conv.items) if (it.role === 'tool' && it.ok == null) it.ok = false;
    if (!e.ok) this.add({ role: 'note', level: e.stopped ? 'warn' : 'err', text: e.error || 'Failed' });
    // a failed first turn can leave a session id that cannot be resumed: start fresh next time
    if (!e.ok && !e.stopped && this.conv.items.filter((i) => i.role === 'user').length <= 1) this.conv.session = null;
    this.save();
    this.setBusy(false);
    this.render();
  }
}
