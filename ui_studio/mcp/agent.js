// AI chat panel backend: runs the Claude Code CLI (`claude -p`) or the Codex CLI (`codex exec`)
// for the chat panel of the editor tab, and streams what it does back over the /agent socket.
//
// The CLI runs in the repository root, so CLAUDE.md / AGENTS.md apply, and the chat AI can do what
// `./run.sh claude` / `./run.sh codex` can do in a terminal: your settings, all its tools and your MCP servers.
// This project's MCP server (mcp/server.js) is passed under its usual name, so it replaces a configured copy; that
// process finds the port taken by us and relays its tool calls through this server, so the AI edits the open editor tab.
// Where the terminal CLI would ask before acting, Claude asks in the chat panel instead: --permission-prompt-tool
// points at the chat_permission tool of that MCP server, which relays the question here and on to the chat panel.
//
// Which CLI: ALITE2_UI_AGENT=claude (default) | codex | none. If the CLI is not installed, the chat panel stays
// hidden and the editor works as before (an AI assistant session drives it over MCP).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AGENTS = {
  claude: { label: 'Claude Code', bin: 'claude', envBin: 'ALITE2_UI_CLAUDE_BIN' },
  codex: { label: 'Codex', bin: 'codex', envBin: 'ALITE2_UI_CODEX_BIN' },
};
const MCP = 'alite2-ui';
const RUN_ENV = 'ALITE2_UI_CHAT_RUN'; // tells the MCP server which chat run it belongs to (adds the chat_permission tool)

const SYSTEM = `You are the AI assistant inside Alite2 Studio, the browser editor for the LCD screens of the Alite2 light firmware. The user talks to you from the chat panel next to the editor and watches the editor while you work.
Follow the repository rules in CLAUDE.md / AGENTS.md. Change the UI with the ${MCP} tools (start with get_state, then get_tree / get_widget); every change is one undo step for the user.
You also have your usual tools. When an action needs the user's permission, the chat panel shows an Allow / Deny card; if the user denies it, do not try the same action another way.
Keep replies short. Answer in the user's language.`;

/** Find an executable on PATH or in the usual install folders (a server started from a GUI app may have a short PATH). */
function findBin(name, override) {
  if (override) return fsSync.existsSync(override) ? override : null;
  const home = os.homedir();
  const dirs = [...(process.env.PATH || '').split(path.delimiter), path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'),
    '/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin'), path.join(home, '.volta', 'bin')];
  for (const d of dirs) {
    if (!d) continue;
    const f = path.join(d, name);
    try { fsSync.accessSync(f, fsSync.constants.X_OK); if (fsSync.statSync(f).isFile()) return f; } catch { /* not here */ }
  }
  return null;
}

/** root: ui_studio folder; repo: the repository root the AI works in. */
export function createAgent({ root, repo, port, log }) {
  const want = String(process.env.ALITE2_UI_AGENT || 'claude').toLowerCase();
  const def = AGENTS[want];
  const bin = def ? findBin(def.bin, process.env[def.envBin]) : null;
  const serverJs = path.join(root, 'mcp', 'server.js');
  const info = def
    ? { agent: want, label: def.label, available: !!bin, reason: bin ? null : `${def.bin} CLI not found` }
    : { agent: 'none', label: null, available: false, reason: want === 'none' ? 'AI chat turned off (ALITE2_UI_AGENT=none)' : `unknown AI: ${want}` };
  if (info.available) log(`AI chat: ${def.label} (${bin})`);
  else log(`AI chat off: ${info.reason} — use an AI assistant over MCP`);

  const workDir = path.resolve(repo);
  const runs = new Map(); // run token -> { ask(tool, input) -> Promise<boolean> }

  // the CLI's child processes must not think they run inside another Claude Code session
  const childEnv = () => {
    const env = { ...process.env, ALITE2_UI_PORT: String(port) };
    for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k];
    return env;
  };
  const mcpEnv = (run) => ({ ALITE2_UI_PORT: String(port), ALITE2_UI_NO_BROWSER: '1', [RUN_ENV]: run });

  function claudeArgs(session, run) {
    const mcp = { mcpServers: { [MCP]: { command: process.execPath, args: [serverJs], env: mcpEnv(run) } } };
    const a = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--mcp-config', JSON.stringify(mcp),            // same name: replaces a configured copy of this server
      '--permission-prompt-tool', `mcp__${MCP}__chat_permission`,
      '--disallowedTools', `mcp__${MCP}__chat_permission`, // only Claude Code calls it, never the model (no forged questions)
      '--allowedTools', `mcp__${MCP}__*`,             // the editor tools: the user watches every change and can undo it
      '--append-system-prompt', SYSTEM];
    if (session) a.push('--resume', session);
    return a;
  }

  function codexArgs(session, prompt, run) {
    const toml = (v) => JSON.stringify(v); // TOML basic strings and arrays of them read like JSON
    const env = Object.entries(mcpEnv(run)).map(([k, v]) => `${k} = ${toml(v)}`).join(', ');
    // codex exec cannot ask: it runs in the sandbox the terminal Codex uses by default
    const a = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-C', repo,
      '-c', `mcp_servers.${MCP}.command=${toml(process.execPath)}`,
      '-c', `mcp_servers.${MCP}.args=${toml([serverJs])}`,
      '-c', `mcp_servers.${MCP}.env={ ${env} }`,
      '-c', `mcp_servers.${MCP}.tool_timeout_sec=1800`, // build_firmware / upload_firmware take minutes
      '-c', `mcp_servers.${MCP}.default_tools_approval_mode="approve"`];
    if (session) a.push('resume', session);
    // a leading space keeps a prompt that starts with "-" from being read as an option
    a.push(prompt.startsWith('-') ? ' ' + prompt : prompt);
    return a;
  }

  // ---------------------------------------------------------------- output parsers -> chat events
  const short = (name) => name.replace(new RegExp(`^mcp__${MCP}__`), '');
  function claudeParser(emit) {
    return (ev) => {
      if (ev.type === 'system' && ev.subtype === 'init') {
        emit({ kind: 'session', id: ev.session_id, model: ev.model });
        const m = (ev.mcp_servers || []).find((s) => s.name === MCP);
        if (m && m.status !== 'connected') emit({ kind: 'notice', text: `${MCP} MCP: ${m.status}` });
      } else if (ev.type === 'stream_event') {
        const d = ev.event?.delta;
        if (ev.event?.type === 'content_block_delta' && d?.type === 'text_delta') emit({ kind: 'delta', text: d.text });
      } else if (ev.type === 'assistant') {
        for (const b of ev.message?.content || []) {
          if (b.type === 'text') emit({ kind: 'text', text: b.text });
          else if (b.type === 'tool_use') emit({ kind: 'tool', id: b.id, name: short(b.name), input: b.input });
        }
      } else if (ev.type === 'user') {
        for (const b of ev.message?.content || []) {
          if (b.type !== 'tool_result') continue;
          const txt = Array.isArray(b.content) ? b.content.map((c) => c.text || '').join('\n') : String(b.content ?? '');
          emit({ kind: 'tool_result', id: b.tool_use_id, ok: !b.is_error, text: txt });
        }
      } else if (ev.type === 'result') {
        emit({ kind: 'done', ok: !ev.is_error, error: ev.is_error ? (ev.result || ev.subtype) : null, cost: ev.total_cost_usd, session: ev.session_id });
      }
    };
  }

  function codexParser(emit) {
    return (ev) => {
      const it = ev.item;
      if (ev.type === 'thread.started') emit({ kind: 'session', id: ev.thread_id });
      else if (ev.type === 'item.started' && it?.type === 'mcp_tool_call') emit({ kind: 'tool', id: it.id, name: it.tool, input: it.arguments });
      else if (ev.type === 'item.started' && it?.type === 'command_execution') emit({ kind: 'tool', id: it.id, name: 'shell', input: { command: it.command } });
      else if (ev.type === 'item.completed' && it) {
        if (it.type === 'agent_message') emit({ kind: 'text', text: it.text || '' });
        else if (it.type === 'mcp_tool_call') {
          const r = it.result?.content ? it.result.content.map((c) => c.text || '').join('\n') : it.error?.message || '';
          emit({ kind: 'tool_result', id: it.id, ok: it.status !== 'failed' && !it.error, text: r });
        } else if (it.type === 'command_execution') emit({ kind: 'tool_result', id: it.id, ok: it.exit_code === 0, text: it.aggregated_output || '' });
        else if (it.type === 'file_change') emit({ kind: 'notice', text: 'files changed: ' + (it.changes || []).map((c) => c.path).join(', ') });
        else if (it.type === 'error') emit({ kind: 'notice', text: it.message });
      } else if (ev.type === 'turn.completed') emit({ kind: 'done', ok: true });
      else if (ev.type === 'turn.failed') emit({ kind: 'done', ok: false, error: ev.error?.message || 'turn failed' });
      else if (ev.type === 'error') emit({ kind: 'notice', text: ev.message });
    };
  }

  // ---------------------------------------------------------------- permission questions (Claude's --permission-prompt-tool)
  /** Called (through the relay) by the chat_permission tool of the run's MCP server. Answers in Claude's format. */
  async function permission({ run, tool_name, input }) {
    const r = typeof run === 'string' ? runs.get(run) : null;
    if (!r) return { behavior: 'deny', message: 'The chat panel that started this request is gone.' };
    const allow = await r.ask(String(tool_name || ''), input && typeof input === 'object' ? input : {});
    return allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user denied this in the chat panel. Do not try the same action another way.' };
  }

  /** What "allow for this conversation" covers, like Claude Code's own rules: the exact command, edits to files inside
   *  the working folder, one web domain, or the whole tool for other tools. */
  const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
  function alwaysScope(tool, input) {
    if (tool === 'Bash' && typeof input.command === 'string') return { kind: 'command', key: 'Bash\0' + input.command };
    if (EDIT_TOOLS.has(tool)) {
      const f = input.file_path || input.notebook_path;
      if (typeof f !== 'string') return null;
      const abs = path.resolve(workDir, f);
      return abs.startsWith(workDir + path.sep) ? { kind: 'edits', key: 'edits' } : { kind: 'file', key: 'file\0' + abs, value: abs };
    }
    if (tool === 'WebFetch' && typeof input.url === 'string') {
      try { const host = new URL(input.url).hostname; return { kind: 'domain', key: 'domain\0' + host, value: host }; } catch { return null; }
    }
    return { kind: 'tool', key: 'tool\0' + tool };
  }

  // ---------------------------------------------------------------- one chat socket per editor tab
  function onSocket(ws) {
    let child = null, stopping = false, run = null;
    const pending = new Map(); // question id -> { res(boolean), scope }: the server decides what an answer covers
    const always = new Set();  // alwaysScope keys the user allowed for this conversation
    let qid = 1;
    const send = (m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
    const denyAll = () => { for (const q of pending.values()) q.res(false); pending.clear(); };
    const endRun = () => { if (run) runs.delete(run); run = null; denyAll(); };
    const stop = () => { denyAll(); if (child) { stopping = true; child.kill('SIGTERM'); const c = child; setTimeout(() => { if (c.exitCode == null) c.kill('SIGKILL'); }, 3000); } };
    send({ type: 'info', ...info });

    const ask = (tool, input) => {
      const scope = alwaysScope(tool, input);
      if (scope && always.has(scope.key)) return Promise.resolve(true);
      const id = qid++;
      send({ type: 'event', kind: 'permission', id, tool: tool.replace(new RegExp(`^mcp__${MCP}__`), ''), input,
        always: scope ? { kind: scope.kind, value: scope.value ?? null } : null });
      return new Promise((res) => pending.set(id, { res, scope }));
    };

    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === 'stop') { stop(); return; }
      if (msg.type === 'reset') { always.clear(); return; }
      if (msg.type === 'permission') {
        const q = pending.get(msg.id);
        if (!q) return;
        pending.delete(msg.id);
        if (msg.allow === true && msg.always === true && q.scope) always.add(q.scope.key);
        q.res(msg.allow === true);
        return;
      }
      if (msg.type !== 'send') return;
      const prompt = String(msg.text || '').trim();
      const session = typeof msg.session === 'string' && /^[\w-]{1,100}$/.test(msg.session) ? msg.session : null;
      if (!info.available) { send({ type: 'event', kind: 'done', ok: false, error: info.reason }); return; }
      if (child) { send({ type: 'event', kind: 'done', ok: false, error: 'The previous request is still running' }); return; }
      if (!prompt) return;

      run = crypto.randomBytes(24).toString('hex');
      runs.set(run, { ask });
      const isClaude = info.agent === 'claude';
      // Codex has no separate system prompt option in exec: give the instructions with the first message
      const args = isClaude ? claudeArgs(session, run) : codexArgs(session, session ? prompt : `${SYSTEM}\n\n---\n\n${prompt}`, run);
      const emit = (e) => send({ type: 'event', ...e });
      const parse = isClaude ? claudeParser(emit) : codexParser(emit);
      let finished = false;
      const emitDone = (e) => { if (!finished) { finished = true; emit(e); } };
      const parseLine = (line) => {
        if (!line.trim()) return;
        let ev; try { ev = JSON.parse(line); } catch { return; }
        parse(ev);
        if (isClaude ? ev.type === 'result' : ev.type === 'turn.completed' || ev.type === 'turn.failed') finished = true;
      };

      stopping = false;
      log(`AI chat: running ${info.agent}${session ? ' (resume)' : ''}`);
      child = spawn(bin, args, { cwd: repo, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
      if (isClaude) child.stdin.end(prompt); else child.stdin.end();
      let buf = '', errTail = '';
      child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { parseLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      });
      child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
      child.on('error', (e) => { emitDone({ kind: 'done', ok: false, error: e.message }); child = null; endRun(); });
      child.on('close', (code, signal) => {
        parseLine(buf);
        if (signal || stopping) emitDone({ kind: 'done', ok: false, error: 'Stopped', stopped: true });
        else if (code !== 0) emitDone({ kind: 'done', ok: false, error: errTail.trim().split('\n').slice(-5).join('\n') || `exit code ${code}` });
        else emitDone({ kind: 'done', ok: true });
        child = null;
        endRun();
      });
    });
    ws.on('close', () => { stop(); endRun(); });
  }

  return { info, onSocket, permission };
}
