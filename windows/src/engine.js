'use strict';

// The dashboard's data engine, for the Windows app (Electron's main process). Reads Claude Code's folder live: the
// session registry (who is running; busy, idle or waiting) and the transcripts (every prompt, tool call, result and
// token count), and gives the dashboard page (app/Resources/web) the same JSON the Mac app's engine
// (Engine/RadarEngine.swift) gives it, so the page runs unchanged. Read-only: nothing is written under the Claude folder.
//
//   const engine = createEngine({ claudeDir, limitsFile, isAppPid, onInit, onState, onEvents });
//   engine.start();
//
// onInit, onState and onEvents get the JSON text of window.__radar.init(...), .state(...) and .events(...).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { createLedger, agg: ledgerAgg, addCall: ledgerAdd } = require('./ledger');
const { createCodexHooks, codexSession } = require('./codexhooks');
const { createCursorHooks } = require('./cursorhooks');
const { readCursorUsage } = require('./cursorusage');
const { isCodexLogIn } = require('./chattrash');
const { commandFiles } = require('./shellfiles');
const { which } = require('./terminals');

function spawnHidden(cmdName, args, stdio) {
  const exe = WIN ? (which(`${cmdName}.exe`) || which(`${cmdName}.cmd`) || which(cmdName)) : which(cmdName);
  if (!exe) return null;
  if (WIN && /\.(cmd|bat)$/i.test(exe)) {
    const line = [exe, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      stdio,
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: process.env,
    });
  }
  return spawn(exe, args, {
    stdio,
    windowsHide: true,
    env: process.env,
  });
}

const HOME = os.homedir();
const WIN = process.platform === 'win32';
const MIN = 60_000;
const BIG_FILE = 8 << 20;
const CHUNK = 4 << 20;

// ---------- pricing: list price, $ per million tokens ----------
// Cache writes bill 1.25x input (5m TTL) or 2x input (1h TTL); cache reads bill `cr`.
const PRICES = [
  ['claude-fable-5-1', { in: 10, out: 50, cr: 0.25, ctx: 1e6 }],
  ['claude-mythos-5-1', { in: 10, out: 50, cr: 0.25, ctx: 1e6 }],
  ['claude-fable-5', { in: 10, out: 50, cr: 1, ctx: 1e6 }],
  ['claude-mythos-5', { in: 10, out: 50, cr: 1, ctx: 1e6 }],
  ['claude-opus-5-5', { in: 4, out: 20, cr: 0.2, ctx: 1e6 }],
  ['claude-opus-5', { in: 5, out: 25, cr: 0.5, ctx: 1e6 }],
  ['claude-opus-4', { in: 5, out: 25, cr: 0.5, ctx: 1e6 }],
  ['claude-sonnet-5', { in: 2, out: 10, cr: 0.2, ctx: 1e6 }],
  ['claude-sonnet-4', { in: 3, out: 15, cr: 0.3, ctx: 1e6 }],
  ['claude-haiku-5-5', { in: 0.1, out: 0.5, cr: 0.01, ctx: 0, long: { at: 100_000, in: 0.5, out: 2.5, cr: 0.05 } }],
  ['claude-haiku-4-5', { in: 1, out: 5, cr: 0.1, ctx: 2e5 }],
];

function priceFor(model) {
  if (typeof model !== 'string' || !model) return null;
  const hit = PRICES.find(([p]) => model.startsWith(p));
  return hit ? hit[1] : null;
}

// The context a session really works with: its model's window, or less when Claude's auto-compact window is set
// (/autocompact), since Claude compacts at the smaller of the two.
function contextLimit(model, cwd, userSettings) {
  const window = priceFor(model)?.ctx || 0;
  if (!(window > 0)) return window;
  const set = autoCompactWindow(cwd, userSettings);
  return set === null ? window : Math.min(window, set);
}

// The auto-compact window in tokens, as Claude resolves it: CLAUDE_CODE_AUTO_COMPACT_WINDOW, else the
// `autoCompactWindow` setting from the project's local settings, the project's, then the user's ("auto" or none:
// null). The files are read at most every 5 s.
function autoCompactWindow(cwd, userSettings) {
  const env = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  if (env) {
    const n = tokenCount(env);
    if (n !== null) return n;
  }
  const files = cwd ? [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json'), userSettings] : [userSettings];
  for (const f of files) {
    const n = compactSetting(f);
    if (n !== null) return n;
  }
  return null;
}

const compactCache = new Map();

// What a settings file says, read again once the cached answer is 5 s old: null when it doesn't set the window.
function compactSetting(file) {
  const now = Date.now();
  const hit = compactCache.get(file);
  if (hit && now - hit.at < 5000) return hit.value;
  let value = null;
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))?.autoCompactWindow;
    if (typeof v === 'number') value = v < 10_000 ? v * 1000 : v;
    else if (typeof v === 'string') value = tokenCount(v);
  } catch {}
  compactCache.set(file, { value, at: now });
  return value;
}

// "500k", "1M", "200000", or "200" as shorthand for 200k; "auto" or anything else: null.
function tokenCount(text) {
  const t = String(text).trim().toLowerCase();
  const unit = t.endsWith('m') ? 1e6 : t.endsWith('k') ? 1e3 : 1;
  const raw = unit === 1 ? t : t.slice(0, -1);
  const n = raw === '' ? NaN : Number(raw);
  if (!(n > 0)) return null;
  const tokens = n * unit;
  return tokens < 10_000 ? tokens * 1000 : tokens;
}

function costOf(model, u) {
  const p = priceFor(model);
  if (!p) return 0;
  const inp = int(u.input_tokens), out = int(u.output_tokens);
  const cr = int(u.cache_read_input_tokens), cw = int(u.cache_creation_input_tokens);
  const w1h = int(isObj(u.cache_creation) ? u.cache_creation.ephemeral_1h_input_tokens : 0);
  const w5m = Math.max(0, cw - w1h);
  const r = p.long && inp + cr + cw > p.long.at ? p.long : p;
  const speed = u.speed === 'fast' ? 2 : 1;
  return (speed * (inp * r.in + out * r.out + cr * r.cr + w5m * r.in * 1.25 + w1h * r.in * 2)) / 1e6;
}

function savedOf(model, u) {
  const p = priceFor(model);
  return p ? (int(u.cache_read_input_tokens) * (p.in - p.cr)) / 1e6 : 0;
}

function shortModel(m) {
  if (typeof m !== 'string' || !m) return '';
  let s = m.startsWith('claude-') ? m.slice(7) : m;
  s = s.replace(/-\d{8}$/, '');
  s = s.replace(/^([a-z]+)-(\d+)-(\d+)$/, '$1 $2.$3');
  s = s.replace(/^([a-z]+)-(\d+)$/, '$1 $2');
  return s;
}

// ---------- tool categories ----------
const CATS = ['web', 'browser', 'read', 'search', 'edit', 'bash', 'agent', 'mcp', 'plan'];
const CAT_OF = {
  WebSearch: 'web', WebFetch: 'web',
  Read: 'read', NotebookRead: 'read',
  Grep: 'search', Glob: 'search', ToolSearch: 'search', LSP: 'search',
  ListMcpResourcesTool: 'search', ReadMcpResourceTool: 'search', ReadMcpResourceDirTool: 'search',
  Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit',
  Bash: 'bash', BashOutput: 'bash', KillShell: 'bash', KillBash: 'bash', Monitor: 'bash', PowerShell: 'bash',
  Agent: 'agent', Task: 'agent', Workflow: 'agent', SendMessage: 'agent', TaskStop: 'agent',
  TaskOutput: 'agent', ListAgents: 'agent',
};

function catOf(name) {
  if (Object.hasOwn(CAT_OF, name)) return CAT_OF[name];
  if (name.startsWith('mcp__claude-in-chrome__') || name.startsWith('mcp__computer') || name === 'computer') return 'browser';
  if (name.startsWith('mcp__')) return 'mcp';
  return 'plan';
}

// A shell command that runs another AI CLI (Codex, Antigravity, Gemini, Cursor's cursor-agent: not `agent`, too common a
// name) runs as Claude's subagent: a drone on the orbit while it works, as a Task would (the Mac's
// externalAISubAgentTool). On Windows the program can come as a path, quoted, behind PowerShell's call operator & or with
// .cmd/.exe/.ps1. null for anything else.
function externalAISubAgentTool(cmd) {
  for (const part of String(cmd).split(/\s+/)) {
    if (!part || part === '&' || part.includes('=')) continue;
    const bin = part.replace(/^['"]+|['"]+$/g, '').split(/[\\/]/).pop().toLowerCase().replace(/\.(cmd|exe|ps1|bat)$/, '');
    if (bin === 'codex' || bin === 'agy' || bin === 'antigravity' || bin === 'gemini' || bin === 'cursor-agent') return bin === 'antigravity' ? 'agy' : bin;
    return null;
  }
  return null;
}

// ---------- value helpers ----------
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const int = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0);
const str = (v) => (typeof v === 'string' ? v : undefined);

// Whitespace runs fold to one space; longer text ends in "…". Counted in code points, so an emoji is never cut in half.
function clip(s, n) {
  if (s == null || s === '') return '';
  const t = String(s).split(/\s+/).filter(Boolean).join(' ');
  if (t.length <= n) return t;
  const chars = Array.from(t);
  return chars.length > n ? chars.slice(0, n - 1).join('') + '…' : t;
}

// The dashboard may end up in a screen recording, so obvious credentials never reach the page.
const SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /\b[A-Fa-f0-9]{32,}\b/g,
];
const KEY_VALUE = /\b(pass(?:word|wd)?|secret|token|api[_-]?key|apikey|authorization|bearer)(["']?\s*[:=]\s*["']?|\s+)([^\s"'&;]{6,})/gi;
const LONG_TOKEN = /[A-Za-z0-9+=]{32,}/g;

function redact(s) {
  if (s == null || s === '') return '';
  let t = String(s);
  for (const rx of SECRET_PATTERNS) t = t.replace(rx, '‹•••›');
  t = t.replace(KEY_VALUE, (m, k, sep, v) => (v.startsWith('$') ? m : `${k}${sep}‹•••›`));
  t = t.replace(LONG_TOKEN, (m) => (/\d.*\d/.test(m) && /[A-Z].*[A-Z]/.test(m) && /[a-z].*[a-z]/.test(m) ? '‹•••›' : m));
  return t;
}

function parseURL(u) {
  if (typeof u !== 'string') return null;
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

// What Foundation's URL.path gives the Mac engine: percent-decoded, without a trailing slash.
function urlPath(url) {
  let p = url.pathname;
  try {
    p = decodeURIComponent(p);
  } catch {}
  return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
}

function hostPath(u) {
  const url = parseURL(u);
  if (!url || !url.hostname) return clip(redact(u), 70);
  const p = urlPath(url);
  return clip(url.hostname.replace(/^www\./, '') + (p === '/' || p === '' ? '' : p), 70);
}

function hostOf(u) {
  const url = parseURL(u);
  return url && url.hostname ? url.hostname.replace(/^www\./, '') : '';
}

// Paths: Claude on Windows writes `C:\Users\…` (sometimes with forward slashes), so both separators split a path there,
// and a label keeps the path's own separator.
const SPLIT = WIN ? /[\\/]/ : '/';
const sepOf = (p) => (WIN && p.includes('\\') ? '\\' : '/');

function shortPath(p) {
  if (p == null || p === '') return '';
  const s = String(p);
  return s.split(SPLIT).filter(Boolean).slice(-2).join(sepOf(s));
}

// The last part of a path, as NSString.lastPathComponent gives it.
function baseName(p) {
  if (p == null || p === '') return '';
  const s = String(p);
  const parts = s.split(SPLIT).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : s.slice(0, 1);
}

function tildify(p) {
  if (p == null || p === '') return '';
  const s = String(p);
  const head = s.slice(0, HOME.length);
  return (WIN ? head.toLowerCase() === HOME.toLowerCase() : head === HOME) ? '~' + s.slice(HOME.length) : s;
}

function cwdLabel(cwd) {
  const t = tildify(cwd);
  const sep = sepOf(t);
  const parts = t.split(sep);
  if (parts.length <= 4) return parts.join(sep);
  return parts.slice(0, 2).join(sep) + sep + '…' + sep + parts.slice(-2).join(sep);
}

function fmtBytes(n) {
  if (n >= 1 << 20) return (n / (1 << 20)).toFixed(1) + 'MB';
  if (n >= 1024) return Math.floor(n / 1024) + 'KB';
  return n + 'B';
}

// Leading and trailing spaces and tabs (Foundation's .whitespaces), not newlines.
const trimWs = (s) => s.replace(/^[\t\p{Zs}]+|[\t\p{Zs}]+$/gu, '');

function summarize(name, input) {
  const i = isObj(input) ? input : {};
  switch (name) {
    case 'WebSearch': return { label: clip(redact(str(i.query)), 90) };
    case 'WebFetch': return { label: hostPath(str(i.url)) };
    case 'Read': case 'NotebookRead': case 'Edit': case 'MultiEdit': case 'Write': {
      const f = str(i.file_path);
      return { label: shortPath(f), file: f };
    }
    case 'NotebookEdit': {
      const f = str(i.notebook_path);
      return { label: shortPath(f), file: f };
    }
    case 'Grep': return { label: clip(`/${str(i.pattern) ?? ''}/ ${shortPath(str(i.path) ?? str(i.glob))}`, 70) };
    case 'Glob': return { label: clip(str(i.pattern), 70) };
    // Claude Code's PowerShell tool (Windows) takes a command and a description as Bash does.
    case 'Bash': case 'PowerShell': return { label: clip(redact(str(i.description) ?? str(i.command)), 90), cmd: clip(redact(str(i.command)), 180) };
    case 'Agent': case 'Task': return { label: clip(str(i.description) ?? str(i.subagent_type) ?? 'agent', 70) };
    case 'Skill': return { label: clip(str(i.skill), 50) };
    case 'ToolSearch': return { label: clip(str(i.query), 60) };
    case 'TodoWrite': return { label: `${Array.isArray(i.todos) ? i.todos.length : 0} todos` };
    case 'Workflow': {
      const sp = str(i.scriptPath);
      return { label: clip(str(i.name) ?? (sp !== undefined ? baseName(sp) : undefined) ?? 'workflow', 60) };
    }
    case 'SendMessage': return { label: clip(`→ ${str(i.to) ?? ''}`, 50) };
    case 'AskUserQuestion': {
      const q = Array.isArray(i.questions) && isObj(i.questions[0]) ? str(i.questions[0].question) : undefined;
      return { label: clip(q, 70) };
    }
  }
  if (name.startsWith('mcp__')) {
    const parts = name.split('__');
    let server = parts.length > 1 ? parts[1] : '';
    if (server.startsWith('claude_ai_')) server = server.slice(10);
    const tool = parts.length > 2 ? parts.slice(2).join('__') : '';
    let extra = '';
    if (str(i.url) !== undefined) extra = hostPath(i.url);
    else if (Array.isArray(i.actions)) extra = `×${i.actions.length}`;
    else if (str(i.action) !== undefined) extra = i.action;
    else if (str(i.query) !== undefined) extra = clip(redact(i.query), 40);
    return { label: clip(`${server}.${tool}${extra ? ' ' + extra : ''}`, 80) };
  }
  return { label: '' };
}

// What a tool's result says in a few words (status code and size, number of search results, a subagent's status), the
// hosts a web search found, and the subagent a Task/Agent call started.
function resultMeta(tr) {
  const out = { meta: '', hosts: [], agentId: null };
  if (!isObj(tr)) return out;
  if (tr.url !== undefined && tr.code !== undefined) {
    const bytes = int(tr.bytes);
    out.meta = `${tr.code}${bytes > 0 ? ' · ' + fmtBytes(bytes) : ''}`;
  } else if (tr.query !== undefined && Array.isArray(tr.results)) {
    const links = tr.results.flatMap((r) => (isObj(r) && Array.isArray(r.content) ? r.content.filter(isObj) : []));
    for (const l of links) {
      const h = hostOf(l.url);
      if (h && !out.hosts.includes(h)) out.hosts.push(h);
      if (out.hosts.length === 4) break;
    }
    out.meta = `${links.length} results`;
  } else if (str(tr.agentId) !== undefined) {
    out.meta = str(tr.status) ?? '';
    out.agentId = tr.agentId;
  } else if (tr.interrupted === true) {
    out.meta = 'interrupted';
  }
  return out;
}

// A Codex tool call as a pending tool: its shell command, the files it patches, or what it looks up on the web.
function codexCall(name, p, at) {
  if (/patch/.test(name)) return { n: 'Edit', c: 'edit', l: 'apply patch', t: at };
  if (/web_search/.test(name)) {
    const a = (p && p.action) || {};
    return { n: 'WebSearch', c: 'web', l: clip(a.query || a.url || 'web search', 120), t: at };
  }
  const input = typeof p.input === 'string' ? p.input : typeof p.arguments === 'string' ? p.arguments : '';
  // `tools.exec_command({"cmd":"…"})`, or the older shell call's {"command":["bash","-lc","…"]}.
  let command = '';
  const m = /"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input);
  if (m) {
    try {
      command = JSON.parse(`"${m[1]}"`);
    } catch {
      command = m[1];
    }
  } else {
    try {
      const j = JSON.parse(input);
      if (Array.isArray(j.command)) command = String(j.command[j.command.length - 1] || '');
      // Codex on Windows (shell_command) gives it as it's typed: {"command":"Get-ChildItem"}.
      else if (typeof j.command === 'string') command = j.command;
    } catch {}
  }
  return { n: 'Bash', c: 'bash', l: clip(command || name, 120), t: at };
}

// Whether a Codex call went well: its shell's output says "Exit code: N" or "exit_code":N (0: it did); a patch's or
// another's says nothing of the kind and counts as done. Newer Codex gives the output as parts of text.
function codexOk(output) {
  const s = typeof output === 'string' ? output
    : Array.isArray(output) ? output.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n')
    : output && typeof output === 'object' ? JSON.stringify(output) : '';
  const m = /exit[ _]code"?:?\s*(-?\d+)/i.exec(s.slice(0, 400));
  return !m || Number(m[1]) === 0;
}

// What a Codex call changes: the files its patches add, change, move or delete ("*** Update File: C:\…", relative ones
// from the turn's folder), for files.heat, and what its shell commands write or delete (commandFiles). A call is a JSON
// object ({"cmd": …, "workdir": …}, or "command" as a string or, older, a word list), a bare patch, or a script that calls
// `tools.apply_patch(…)` and `tools.exec_command({cmd: …, workdir: …})`.
function codexChanges(p, base) {
  const text = typeof p.input === 'string' ? p.input : typeof p.arguments === 'string' ? p.arguments : '';
  const files = [], shell = [];
  if (!text) return { files, shell };
  const absolute = (f, dir) => {
    f = f.trim();
    if (f.startsWith('~/') || f.startsWith('~\\')) f = path.join(HOME, f.slice(2));
    return path.isAbsolute(f) ? path.normalize(f) : !dir ? f : path.resolve(dir, f);
  };
  // Only in a patch: a command that merely searches for "*** Update File: x" changes nothing. In a script the patch is a
  // string: its line ends are `\n` there (a real one ends the name too, as a quote does), and a backslash is doubled. A
  // bare patch (apply_patch's own input) is the text itself: C:\x\new.js and \\server\share stay as they are.
  if (text.includes('*** Begin Patch')) {
    const bare = text.trimStart().startsWith('*** Begin Patch');
    for (const m of text.matchAll(/\*\*\* (?:(?:Add|Update|Delete) File|Move to): ([^\n"]+)/g)) {
      const name = (bare ? m[1] : m[1].split(/\\n(?=\*\*\*|@@|[+\- ]|$)/)[0].replace(/\\\\/g, '\\')).trim();
      // A relative name with no folder to start from would be taken from the app's own folder: left out.
      const file = name && absolute(name, base);
      if (file && path.isAbsolute(file)) files.push(file);
    }
  }
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {}
  if (isObj(j)) {
    let command = typeof j.cmd === 'string' ? j.cmd : typeof j.command === 'string' ? j.command : '';
    if (Array.isArray(j.command) && j.command.length && j.command.every((x) => typeof x === 'string')) {
      // `["bash", "-lc", "…"]` and `["powershell.exe", "-Command", "…"]` run a script; anything else is one command and
      // its words (quoted: a patch's lines are no commands).
      const parts = j.command, flag = parts.length >= 3 ? parts[parts.length - 2] : '';
      command = /^-(?:[a-z]*c|command)$/i.test(flag) ? parts[parts.length - 1] : parts.map((x) => `'${x.replace(/'/g, "'\\''")}'`).join(' ');
    }
    const dir = typeof j.workdir === 'string' && j.workdir ? absolute(j.workdir, base) : base;
    if (command) shell.push(...commandFiles(command, dir));
  } else {
    const string = (re, chunk) => {
      const m = re.exec(chunk);
      if (!m) return null;
      try {
        return JSON.parse(`"${m[1]}"`);
      } catch {
        return m[1];
      }
    };
    for (const chunk of text.split('exec_command(').slice(1)) {
      const command = string(/"?cmd"?\s*:\s*"((?:[^"\\]|\\.)*)"/, chunk);
      if (command == null) continue;
      const workdir = string(/"?workdir"?\s*:\s*"((?:[^"\\]|\\.)*)"/, chunk);
      shell.push(...commandFiles(command, workdir ? absolute(workdir, base) : base));
    }
  }
  return { files, shell };
}

// ---------- Cursor (cursor-agent) ----------
// Cursor's folder: its saved chats (chats\<key>\<id>\meta.json), its transcripts (projects\<folder>\agent-transcripts),
// its hooks.json and the CLI's config (the Mac's ChatTrash.cursorHome).
const cursorHome = () => process.env.CURSOR_CONFIG_DIR || path.join(HOME, '.cursor');

// Cursor files a project's transcripts under its folder's path with every other character a dash (the Mac's
// ChatTrash.cursorProjectSlug): C:\Users\me\proj is C-Users-me-proj.
function cursorProjectSlug(cwd) {
  return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}

// How long (s) a Cursor tool call of each kind may run with nothing to show for it (no shell, no CPU) before it's taken
// for waiting on the user's approval (the Mac's cursorAskAfter). The ones that never ask (reads, searches) aren't here; a
// web or MCP call waits on the network, so it gets longer.
const CURSOR_ASK_AFTER = { bash: 4, edit: 4, web: 20, mcp: 20, browser: 20 };

// The lines of a hooks event file (cursorhooks.js) past `offset`, each parsed, and where to read on from (a long file:
// its last 2 MB), as the Mac's cursorLines.
function cursorLines(file, offset = 0) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { lines: [], offset };
  }
  if (st.size <= offset) return { lines: [], offset };
  const from = Math.max(offset, st.size > 2 << 20 ? st.size - (2 << 20) : 0);
  const buf = Buffer.alloc(st.size - from);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, from);
  } finally {
    fs.closeSync(fd);
  }
  const end = buf.lastIndexOf(0x0a);
  if (end < 0) return { lines: [], offset };
  const lines = [];
  for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
    try {
      const j = JSON.parse(line);
      if (isObj(j)) lines.push(j);
    } catch {}
  }
  return { lines, offset: from + end + 1 };
}

// The first whole line of an event file, parsed: null when there is none yet, false when it isn't JSON.
function cursorFirstLine(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65_536);
    let n = 0;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const nl = buf.subarray(0, n).indexOf(0x0a);
    if (nl < 0) return n >= buf.length ? false : null;
    const j = JSON.parse(buf.subarray(0, nl).toString('utf8'));
    return isObj(j) ? j : false;
  } catch {
    return false;
  }
}

// A Cursor tool call as a pending tool, from its hook's tool name and input (the Mac's cursorCall): its kind and what it's
// on, labelled as Claude's calls are (summarize), so the map's beams, the log and the panels read the same for either;
// and the file it reads or edits. `server`: an MCP call's server, which its hook doesn't say.
function cursorCall(name, input, at, cwd = '', server = null) {
  const args = isObj(input) ? input : {};
  const pick = (keys) => keys.map((k) => args[k]).find((v) => typeof v === 'string' && v);
  let file = pick(['path', 'file_path', 'target_file', 'filePath', 'target_notebook']);
  // Its calls name a file as they were asked to (`m.py`): one file, whichever way it's named.
  if (file && !path.isAbsolute(file) && !file.startsWith('~') && cwd) file = path.resolve(cwd, file);
  let what = pick(['command', 'query', 'search_term', 'url', 'pattern', 'glob_pattern', 'glob', 'description', 'prompt']) ?? file ?? name;
  let tool = String(name || 'tool');
  // Its Glob comes as a Grep with no pattern, only a `glob`.
  if (tool === 'Grep' && !(typeof args.pattern === 'string' && args.pattern) && typeof args.glob === 'string' && args.glob) {
    tool = 'Glob';
    what = args.glob;
  }
  const low = tool.toLowerCase();
  let n = tool, c = 'plan';
  if (['shell', 'bash', 'writeshellstdin', 'runterminalcmd', 'run_terminal_cmd'].includes(low)) [n, c] = ['Bash', 'bash'];
  else if (['websearch', 'web_search'].includes(low)) [n, c] = ['WebSearch', 'web'];
  else if (['webfetch', 'fetch', 'web_fetch'].includes(low)) [n, c] = ['WebFetch', 'web'];
  else if (['read', 'readfile', 'read_file', 'readlints'].includes(low)) [n, c] = ['Read', 'read'];
  else if (['glob', 'ls', 'list_dir', 'listdir'].includes(low)) [n, c] = ['Glob', 'search'];
  else if (['grep', 'semanticsearch', 'codebase_search', 'filesearch', 'file_search'].includes(low)) [n, c] = ['Grep', 'search'];
  else if (['write', 'strreplace', 'str_replace', 'delete', 'applypatch', 'apply_patch', 'editnotebook', 'edit', 'multiedit', 'edit_file', 'delete_file'].includes(low)) [n, c] = ['Edit', 'edit'];
  else if (['task', 'subagent'].includes(low)) [n, c] = ['Task', 'agent'];
  else if (['computeruse', 'recordscreen'].includes(low)) [n, c] = ['Browser', 'browser'];
  else if (low.startsWith('mcp') || ['callmcptool', 'fetchmcpresource', 'listmcpresources'].includes(low)) [n, c] = ['MCP', 'mcp'];
  const claude = {};
  if (n === 'WebSearch') claude.query = pick(['search_term', 'query']) ?? what;
  else if (n === 'WebFetch') claude.url = pick(['url']) ?? what;
  else if (n === 'Read' || n === 'Edit') claude.file_path = file ?? '';
  else if (n === 'Grep') Object.assign(claude, { pattern: typeof args.pattern === 'string' ? args.pattern : what, path: file ?? '' });
  else if (n === 'Glob') claude.pattern = pick(['glob_pattern', 'glob']) ?? what;
  else if (n === 'Bash') Object.assign(claude, { command: pick(['command']) ?? what, ...(pick(['description']) ? { description: pick(['description']) } : {}) });
  else if (n === 'Task') claude.description = pick(['description']) ?? what;
  let label = summarize(n, claude).label;
  if (n === 'MCP') {
    const t = tool.startsWith('MCP:') ? tool.slice(4) : tool;
    label = server ? `${server}.${t}` : t;
  }
  if (!label) label = clip(redact(String(what).replace(/\n/g, ' ')), 120);
  return { call: { n, c, l: String(label).replace(/\n/g, ' '), t: at }, file: c === 'read' || c === 'edit' ? file || null : null };
}

// Cursor spills a big tool result (a web page, a long output) into a file of its own under its folder
// (projects\<folder>\agent-tools\<id>.txt) with a Write call: its housekeeping, not the user's file.
function cursorInternal(p) {
  const input = isObj(p.tool_input) ? p.tool_input : {};
  const f = String(str(input.file_path) ?? str(input.path) ?? str(p.file_path) ?? '').replace(/\\/g, '/').toLowerCase();
  const home = cursorHome().replace(/\\/g, '/').toLowerCase();
  return f.includes('/agent-tools/') && (f.startsWith(`${home}/projects/`) || f.includes('/.cursor/projects/'));
}

// A Cursor's own state, empty (a new process, or a new conversation in it): its subagents by id, the event files of the
// same process that are no conversation of it (a subagent's, by path, and the ones found not to be), its transcripts as
// far as read and the web calls they showed that no hook told, the file each Read call named, each MCP tool's server.
function cursorFresh(O) {
  Object.assign(O, {
    cursorSubs: new Map(), cursorSubFiles: new Map(), cursorSkip: new Set(), cursorTrOffset: new Map(), cursorWebOpen: new Map(),
    cursorFiles: new Map(), cursorMcpServer: new Map(), cursorTrBase: null, cursorTrLooked: 0, cursorMeta: null, cursorMetaLooked: 0, cursorMetaMark: 0,
  });
}

// A Cursor subagent: one call of its Task tool (the Mac's CursorSub). Its own tool events are in an event file of its own,
// `conv` (known for sure when the Task's result names its agentId).
const cursorSub = (id) => ({
  id, callId: '', conv: '', type: '', desc: '', model: '', start: 0, last: 0, ended: false, background: false,
  tools: 0, errors: 0, web: 0, tokIn: 0, tokOut: 0, tokCache: 0, call: null, offset: 0,
});

// The lines a tool's log (O.log) got since the last look, parsed (from its last 2 MB when it's long).
function readNewLines(O) {
  let st;
  try {
    st = fs.statSync(O.log);
  } catch {
    return [];
  }
  if (st.size <= (O.logOffset || 0)) return [];
  const from = Math.max(O.logOffset || 0, st.size > 2 << 20 ? st.size - (2 << 20) : 0);
  const buf = Buffer.alloc(st.size - from);
  const fd = fs.openSync(O.log, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, from);
  } finally {
    fs.closeSync(fd);
  }
  const end = buf.lastIndexOf(0x0a);
  if (end < 0) return [];
  O.logOffset = from + end + 1;
  const out = [];
  for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

// A glog line's time ("I1111 00:00:39.359043 …", local, without a year), in ms; null for a line without one.
function glogTime(line) {
  const m = /^[IWEF](\d\d)(\d\d) (\d\d):(\d\d):(\d\d)(\.\d+)?/.exec(line);
  if (!m) return null;
  const now = new Date();
  const at = (year) => new Date(year, +m[1] - 1, +m[2], +m[3], +m[4], +m[5], m[6] ? Math.floor(Number(m[6]) * 1000) : 0).getTime();
  const t = at(now.getFullYear());
  return t > now.getTime() + 86_400_000 ? at(now.getFullYear() - 1) : t;
}

// node:sqlite (Electron's Node has it); without it, Antigravity's planets keep their CPU-made status.
let sqlite = null;
try {
  sqlite = require('node:sqlite');
} catch {}

// A read-only connection to one of Antigravity's databases: while it has it open (its write-ahead log beside it), as any
// reader; otherwise (the log merged in and gone; it opens its conversations' only to write) as it stands.
function agyOpen(file) {
  if (!sqlite || !fs.existsSync(file)) return null;
  const { pathToFileURL } = require('url');
  const asItStands = () => new sqlite.DatabaseSync(new URL(`${pathToFileURL(file).href}?immutable=1`), { readOnly: true });
  const ways = fs.existsSync(`${file}-wal`) ? [() => new sqlite.DatabaseSync(file, { readOnly: true }), asItStands] : [asItStands];
  for (const open of ways) {
    let db = null;
    try {
      db = open();
      db.exec('SELECT 1 FROM sqlite_master LIMIT 1');
      return db;
    } catch {
      try {
        if (db) db.close();
      } catch {}
    }
  }
  return null;
}

function agyClose(db) {
  try {
    db.close();
  } catch {}
}

// Antigravity's conversation in `cwd`: the one its CLI says it's in there (cache\last_conversations.json, by folder),
// else its newest there (its folders are file:// addresses, decoded to compare). The desktop Antigravity's conversations
// share the list (app_data_dir "antigravity"): one of those, months old, is no CLI's. One nothing has touched since
// `since` (the CLI's start) is an earlier run's: a CLI starts a new conversation, so it has sent nothing yet.
function agyConversation(db, cwd, root, since = 0, cmd = '', claimed = new Set(), stickyId = null) {
  const { fileURLToPath } = require('url');
  const samePath = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() === path.resolve(cwd).toLowerCase() : path.resolve(p) === path.resolve(cwd));
  const same = (uri) => {
    try {
      return samePath(fileURLToPath(uri));
    } catch {
      return false;
    }
  };
  const colsWithPreview = 'conversation_id, title, preview, status, workspace_uris, last_modified_time';
  const colsBasic = 'conversation_id, title, status, workspace_uris, last_modified_time';
  let cols = colsWithPreview;
  const queryOne = (id) => {
    for (const c of [cols, colsBasic]) {
      try {
        const r = db.prepare(`SELECT ${c} FROM conversation_summaries WHERE conversation_id = ?`).get(id);
        cols = c;
        return r;
      } catch {}
    }
    return null;
  };
  const explicitMatch = /(?:--conversation|-r|--resume)(?:=|\s+)["']?([0-9a-fA-F-]{36})["']?/i.exec(cmd || '');
  const explicitId = explicitMatch ? explicitMatch[1] : stickyId;
  if (explicitId) {
    const r = queryOne(explicitId);
    if (r) return r;
  }
  const cont = /(?:^|\s)(?:-c|--continue)(?:\s|$)/i.test(cmd || '');
  const mtimeOf = (p) => {
    try {
      return fs.statSync(p).mtimeMs || 0;
    } catch {
      return 0;
    }
  };
  const liveTime = (cid, iso) => {
    const t0 = parseISO(iso) || 0;
    const t1 = mtimeOf(path.join(root, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl'));
    const t2 = mtimeOf(path.join(root, 'conversations', `${cid}.db-wal`));
    const t3 = mtimeOf(path.join(root, 'conversations', `${cid}.db`));
    return Math.max(t0, t1, t2, t3);
  };
  const touched = (cid, iso) => {
    const t = liveTime(cid, iso);
    return cont || !t || t >= since ? t : null;
  };
  const lastIds = new Set();
  try {
    const last = JSON.parse(fs.readFileSync(path.join(root, 'cache', 'last_conversations.json'), 'utf8'));
    for (const [dir, id] of Object.entries(last && typeof last === 'object' ? last : {})) {
      if (typeof id === 'string' && !claimed.has(id) && samePath(dir)) lastIds.add(id);
    }
  } catch {}
  let best = null;
  const seenIds = new Set();
  const consider = (r) => {
    if (!r || !r.conversation_id || seenIds.has(r.conversation_id)) return;
    seenIds.add(r.conversation_id);
    const t = touched(r.conversation_id, r.last_modified_time);
    if (t == null) return;
    const run = /_(RUNNING|BUSY|CANCELING)$/.test(r.status || '');
    if (!best || (run !== best.run ? run : t > best.t)) best = { r, run, t };
  };
  let rows = [];
  // Older CLIs' lists have no app_data_dir.
  for (const c of [colsWithPreview, colsBasic]) {
    let found = false;
    for (const where of [
      "nesting_depth = 0 AND IFNULL(app_data_dir, '') != 'antigravity' AND IFNULL(parent_conversation_id, '') = '' AND IFNULL(agent_name, '') = ''",
      "nesting_depth = 0 AND IFNULL(parent_conversation_id, '') = '' AND IFNULL(agent_name, '') = ''",
      "nesting_depth = 0 AND IFNULL(app_data_dir, '') != 'antigravity'",
      'nesting_depth = 0',
    ]) {
      try {
        rows = db.prepare(`SELECT ${c} FROM conversation_summaries WHERE ${where} ORDER BY last_modified_time DESC LIMIT 40`).all();
        cols = c;
        found = true;
        break;
      } catch {}
    }
    if (found) break;
  }
  for (const r of rows) {
    if (claimed.has(r.conversation_id)) continue;
    let uris = [];
    try {
      uris = JSON.parse(r.workspace_uris);
    } catch {}
    if (lastIds.has(r.conversation_id) || (Array.isArray(uris) && uris.some(same))) consider(r);
  }
  for (const id of lastIds) {
    if (seenIds.has(id)) continue;
    consider(queryOne(id));
  }
  return best ? best.r : null;
}

// A conversation's steps not over yet, from its own database: whether any step in the current turn is still active
// (1 pending, 2 running, 8 model generating reply, 9 waiting, 11 queued), the first tool step that runs, and the
// first WAITING for the user's permission. Null: it can't be read.
function agySteps(root, id, sinceStep = 0, planIdx = null) {
  const db = agyOpen(path.join(root, 'conversations', `${id}.db`));
  if (!db) return null;
  try {
    const minStep = Math.max(0, Number(sinceStep) || 0);
    const minPlan = planIdx != null ? Number(planIdx) : minStep;
    const rows = db.prepare(`SELECT idx, status FROM steps WHERE idx >= ${minStep} ORDER BY idx`).all();
    let active = false, open = null, waiting = null, lastStatus = 0;
    for (const r of rows) {
      const idx = Number(r.idx) || 0, st = Number(r.status) || 0;
      lastStatus = st;
      if ([1, 2, 8, 9, 11].includes(st)) active = true;
      if (idx > minPlan) {
        if ([1, 2, 9, 11].includes(st) && open == null) open = idx;
        if (st === 9) waiting = idx;
        else if (st === 2 || st === 3 || st === 8) waiting = null;
      }
    }
    return { active, open, waiting, canceled: !active && lastStatus === 6 };
  } catch {
    return null;
  } finally {
    agyClose(db);
  }
}

// The processes of a task started at `at` (ms) under an Antigravity (`procs`, runaways.js's reading of everything under
// it, with each one's parent and depth): its descendants five levels down that started within three seconds of it, with
// theirs. Antigravity runs each background command in a terminal of its own and copies its output to the task's file
// itself, so the time is what ties a task to its processes. As the Mac's Proc.started(around:under:).
function agyStartedAround(procs, at) {
  let next = new Set(procs.filter((q) => q.depth < 5 && Math.abs(q.started - at) < 3000).map((q) => q.pid));
  const found = new Set(next);
  for (let d = 0; d < 5 && next.size; d++) {
    next = new Set(procs.filter((q) => next.has(q.ppid)).map((q) => q.pid));
    for (const pid of next) found.add(pid);
  }
  return procs.filter((q) => found.has(q.pid));
}

// What an Antigravity conversation goes on with by itself once its turn is over, from its steps not over yet: a
// `schedule` timer until it fires (its task's start plus the call's DurationSeconds), a background task while it's at
// work (its output, tasks\task-<step>.log, written, or a command it started using the CPU, `cpuAt`, in the last minute,
// or started less than a minute ago). A server it leaves running isn't work once it listens on a port (its processes:
// the Antigravity's own that started with the task, `procs`), and a watcher goes quiet once it's up: the user's turn
// then. Any other step still open (pending, being written, waiting, queued) counts while the conversation wrote in the
// last half hour. As the Mac's RadarEngine.agyPendingWork.
function agyPendingWork(root, id, now, cpuAt, procs) {
  const db = agyOpen(path.join(root, 'conversations', `${id}.db`));
  if (!db) return false;
  const key = `CAST('"DurationSeconds":' AS BLOB)`;
  let rows = [];
  try {
    rows = db
      .prepare(
        `SELECT idx, status, instr(metadata, CAST('schedule' AS BLOB)) > 0 AND instr(metadata, ${key}) > 0 AS timer, ` +
          `CAST(substr(metadata, instr(metadata, ${key}) + 18, 12) AS TEXT) AS seconds FROM steps WHERE status IN (1, 2, 8, 9, 11)`,
      )
      .all();
  } catch {
    return false;
  } finally {
    agyClose(db);
  }
  const stat = (file) => {
    try {
      return fs.statSync(file);
    } catch {
      return null;
    }
  };
  const dir = path.join(root, 'brain', id, '.system_generated');
  const wrote = stat(path.join(dir, 'logs', 'transcript.jsonl'))?.mtimeMs || 0;
  return rows.some((r) => {
    if (Number(r.status) !== 2) return now - wrote < 30 * MIN;
    const log = stat(path.join(dir, 'tasks', `task-${r.idx}.log`));
    const start = log ? log.birthtimeMs : wrote;
    const seconds = /^\d+/.exec(String(r.seconds ?? ''));
    if (Number(r.timer) === 1 && seconds) return now < start + Number(seconds[0]) * 1000 + 60_000;
    if (log && procs && agyStartedAround(procs, start).some((q) => q.listens)) return false;
    return now - start < 60_000 || now - (log ? log.mtimeMs : 0) < 60_000 || now - cpuAt < 60_000;
  });
}

// The tool call a step runs: a reply's calls run in order, a step each, right after it.
function agyPlanned(plan, step) {
  const k = step - plan.idx - 1;
  return k >= 0 && k < plan.calls.length ? plan.calls[k] : null;
}

function agyCall(plan, step) {
  const call = step == null ? null : agyPlanned(plan, step);
  return call ? agyTool(call, plan.ts) : null;
}

// What the user asked in an Antigravity step: the request, without what Antigravity adds to it (the time…).
function agyRequest(content) {
  const s = String(content || '');
  const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(s);
  return (m ? m[1] : s).trim();
}

// An Antigravity tool call's argument as it was meant: its transcript writes each as JSON (a string in quotes, a list…).
function agyValue(v) {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function agyArg(v) {
  const d = agyValue(v);
  if (d == null) return null;
  if (Array.isArray(d)) return d.map(agyArg).filter((x) => x != null).join(', ');
  return typeof d === 'object' ? JSON.stringify(d) : String(d);
}

const AGY_LABEL_KEYS = ['CommandLine', 'Command', 'command', 'Query', 'query', 'queries', 'Url', 'url', 'Uri', 'AbsolutePath', 'TargetFile', 'File', 'FilePath', 'Path', 'path', 'SearchPath', 'DirectoryPath', 'Pattern', 'Role', 'ServerName', 'toolSummary', 'Prompt'];
// The file a call reads or edits, for files.heat.
const AGY_FILE_KEYS = ['AbsolutePath', 'TargetFile', 'File', 'FilePath', 'Path', 'path'];

// The shell command of an Antigravity call, for the files it writes or deletes (commandFiles).
function agyCommand(call, kind) {
  if (kind !== 'bash' || !call || call.name !== 'run_command') return null;
  const v = agyArg(((call && call.args) || {}).CommandLine);
  return v || null;
}

function agyFile(call, kind) {
  if (kind !== 'read' && kind !== 'edit') return null;
  const args = (call && call.args) || {};
  for (const k of AGY_FILE_KEYS) {
    const v = agyValue(args[k]);
    if (typeof v === 'string' && v) return v;
  }
  return null;
}

// How long an Antigravity tool step took: its result starts "Created At: …\nCompleted At: …".
function agyDuration(content) {
  const m = /Created At:\s*(\S+)\s+Completed At:\s*(\S+)/.exec(String(content || ''));
  const d = m ? Date.parse(m[2]) - Date.parse(m[1]) : NaN;
  return Number.isFinite(d) && d >= 0 ? d : null;
}

// An Antigravity tool call as Claude's tools are shown: its kind (a shell, the web, a file…) and what it's on.
function agyTool(call, at) {
  const name = String(call.name || 'tool');
  const args = call.args || {};
  let what = name;
  for (const k of AGY_LABEL_KEYS) {
    const v = agyArg(args[k]);
    if (v) {
      what = v;
      break;
    }
  }
  let n = name, c = 'plan';
  if (['run_command', 'read_terminal', 'send_command_input', 'command_status'].includes(name)) [n, c] = ['Bash', 'bash'];
  else if (name === 'search_web') [n, c] = ['WebSearch', 'web'];
  else if (name === 'read_url_content' || name === 'view_content_chunk') [n, c] = ['WebFetch', 'web'];
  else if (name.startsWith('browser_') || name.endsWith('_browser_url') || name.endsWith('_browser_page') || name === 'capture_browser_screenshot') [n, c] = ['Browser', 'browser'];
  // read_file is the CLI's (1.5); view_file the desktop app's.
  else if (['view_file', 'view_file_outline', 'view_code_item', 'list_dir', 'read_file', 'list_directory'].includes(name)) [n, c] = ['Read', 'read'];
  else if (['grep_search', 'find_by_name', 'codebase_search', 'search_files', 'grep', 'glob'].includes(name)) [n, c] = ['Grep', 'search'];
  else if (/write|replace|edit|create_file|delete_file/.test(name)) [n, c] = ['Edit', 'edit'];
  else if (name === 'invoke_subagent') [n, c] = ['Agent', 'agent'];
  // Messaging, listing or killing its subagents, as Claude's SendMessage, ListAgents and TaskStop are.
  else if (name === 'manage_subagents') c = 'agent';
  else if (name.startsWith('mcp')) [n, c] = ['MCP', 'mcp'];
  return { n, c, l: clip(what, 120), t: at };
}

// A subagent's whole transcript (it's short): when it started and last moved, what it was asked, its last reply's tool
// calls, and its counts (tools, errors, web, tokens), as Claude's subagents have them; and each call, its result and
// each reply's tokens (`calls`, `results`, `usage`, named by `id`, the subagent's conversation) for the day's counts.
function agyLog(file, mtime, id) {
  const log = { mtime, firstTs: 0, lastTs: 0, prompt: '', plan: null, tools: 0, errors: 0, web: 0, tokIn: 0, tokOut: 0, tokCache: 0, calls: [], results: [], usage: [] };
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return log;
  }
  for (const line of text.split('\n')) {
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = parseISO(j.created_at) || 0;
    if (!log.firstTs) log.firstTs = ts;
    log.lastTs = Math.max(log.lastTs, ts);
    if (j.status === 'ERROR') log.errors++;
    if (j.type === 'SYSTEM_MESSAGE' && !log.prompt) {
      // The session's message to it: what it was asked.
      const s = String(j.content || '');
      const at = s.indexOf(' content=');
      if (at >= 0) log.prompt = s.slice(at + 9).replace('</SYSTEM_MESSAGE>', '').trim();
    } else if (j.type === 'USER_INPUT' && !log.prompt) {
      log.prompt = agyRequest(j.content);
    } else if (j.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(j.tool_calls) ? j.tool_calls : [];
      const idx = Number(j.step_index) || 0;
      log.plan = calls.length ? { idx, calls, ts } : null;
      log.tools += calls.length;
      log.web += calls.filter((call) => ['web', 'browser'].includes(agyTool(call, ts).c)).length;
      log.tokIn += Number(j.input_tokens) || 0;
      log.tokOut += Number(j.output_tokens) || 0;
      log.tokCache += Number(j.cache_read_tokens) || 0;
      log.usage.push({ key: `agy:${id}:${idx}:tok`, ts, i: Number(j.input_tokens) || 0, o: Number(j.output_tokens) || 0, r: Number(j.cache_read_tokens) || 0 });
      calls.forEach((call, k) => {
        const p = agyTool(call, ts);
        log.calls.push({ key: `agy:${id}:${idx}:${k}`, p, file: agyFile(call, p.c), command: agyCommand(call, p.c), ts });
      });
    } else if (log.plan && !['USER_INPUT', 'SYSTEM_MESSAGE'].includes(j.type) && ['DONE', 'ERROR', 'CANCELED'].includes(j.status)) {
      // A tool's own step, right after the reply that called it.
      const k = (Number(j.step_index) || 0) - log.plan.idx - 1;
      if (k >= 0 && k < log.plan.calls.length) log.results.push({ key: `agy:${id}:${log.plan.idx}:${k}`, ok: j.status === 'DONE', ts, d: agyDuration(j.content) });
    }
  }
  return log;
}

// A path as Codex keeps it on Windows (its database and its logs' session_meta), without the \\?\ it puts before a
// folder's (not a log's).
const plainPath = (p) => String(p || '').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');

// The newest unclaimed Codex log of the last week begun in `cwd` and written since `since` (ms). One live process owns
// one rollout; otherwise two Codex terminals in the same folder both follow whichever rollout was written last.
function codexLog(cwd, since, excluding = new Set()) {
  const root = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions');
  // Codex writes the log's cwd with \\?\ before it on Windows; the process's own folder has none. An empty one is no
  // folder (path.resolve would make it this app's own).
  const same = (a, b) => {
    const x = plainPath(a), y = plainPath(b);
    return !!x && !!y && path.resolve(x).toLowerCase() === path.resolve(y).toLowerCase();
  };
  let found = null;
  for (let back = 0; back < 7; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const dir = path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      if (excluding.has(file)) continue;
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (st.mtimeMs < since - 5000) continue;
      try {
        const fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(Math.min(st.size, 64 << 10));
        fs.readSync(fd, head, 0, head.length, 0);
        fs.closeSync(fd);
        const meta = JSON.parse(head.toString('utf8').split('\n')[0]);
        if (meta && meta.payload && meta.payload.cwd && same(meta.payload.cwd, cwd)) {
          const created = parseISO(meta.timestamp) || st.mtimeMs;
          const score = Math.abs(created - since);
          if (!found || score < found.score || (score === found.score && st.mtimeMs > found.mtime)) found = { file, score, mtime: st.mtimeMs };
        }
      } catch {}
    }
  }
  return found ? found.file : null;
}

// The conversation another AI tool's process is in, when the tool keeps them: Antigravity's own, and a Codex's is its
// log's, so the chats list shows a running one once, as that saved conversation.
const otherConv = (O) => O.convId || (O.tool === 'Codex' && O.log ? codexSession(O.log) : null);

// A session's or subagent's oldest tool call still waiting for its result ({ n, c, l, t }), or undefined.
const firstPending = (t) => t.pending.values().next().value;

// Calls per 20 s over the last 10 minutes, oldest first: a card's spark, from a session's buckets (spark, by 20 s slot).
function spark30(buckets, now) {
  const k0 = Math.floor(now / 20_000), out = [];
  if (buckets.size > 60) {
    for (const k of buckets.keys()) if (k < k0 - 35) buckets.delete(k);
  }
  for (let k = k0 - 29; k <= k0; k++) out.push(buckets.get(k) || 0);
  return out;
}

// The tool call a session runs right now, as the Mac's SessionBrief has it: its name, category, label and start (ms), or
// empty strings and 0 with none.
const actionOf = (p) => ({ actionName: (p && p.n) || '', actionCat: (p && p.c) || '', actionLabel: (p && p.l) || '', actionSince: (p && p.t) || 0 });

// Another AI tool's counts for the day, as a Claude session has them: its calls by kind, its errors and web calls, its
// prompts and tokens, its calls per 20 s (the card's spark), and what it already counted (`counted`, `resulted`).
function resetOther(O) {
  Object.assign(O, {
    tools: 0, errors: 0, web: 0, prompts: 0, byCat: {}, spark: new Map(), tok: { in: 0, out: 0, cr: 0, cw: 0 },
    counted: new Set(), resulted: new Set(),
  });
}

// ---------- time ----------
// Parses "2026-10-24T19:41:07.123Z" into epoch milliseconds, as UTC whatever the suffix (as the Mac engine does).
function parseISO(s) {
  if (typeof s !== 'string' || s.length < 20) return 0;
  const num = (a, b) => Number(s.slice(a, b));
  let ms = 0;
  if (s.length > 20 && s[19] === '.') {
    let scale = 100;
    for (let k = 20; k < s.length; k++) {
      const d = s.charCodeAt(k) - 48;
      if (d < 0 || d > 9) break;
      ms += d * scale;
      scale /= 10;
    }
  }
  const t = Date.UTC(num(0, 4), num(5, 7) - 1, num(8, 10), num(11, 13), num(14, 16), num(17, 19));
  return Number.isFinite(t) ? t + ms : 0;
}

function dayStart() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// ---------- chat window history (transcriptItems) ----------
// Longer, newline-preserving text for a chat window's body.
function fullText(s, n) {
  if (s == null) return '';
  const t = redact(String(s)).replace(/\r/g, '').trim();
  if (t.length <= n) return t;
  const chars = Array.from(t);
  return chars.length > n ? chars.slice(0, n - 1).join('') + '…' : t;
}

function toolDetail(name, input) {
  const i = isObj(input) ? input : {};
  switch (name) {
    case 'Bash': case 'PowerShell': return fullText(i.command, 800);
    case 'WebSearch': return fullText(i.query, 300);
    case 'WebFetch': return hostPath(str(i.url));
    case 'Read': case 'Edit': case 'MultiEdit': case 'Write': return tildify(str(i.file_path) || '');
    case 'NotebookEdit': return tildify(str(i.notebook_path) || '');
    case 'Grep': return fullText(`${str(i.pattern) || ''}${str(i.path) ? '  in ' + tildify(i.path) : ''}`, 300);
    case 'Glob': return fullText(i.pattern, 300);
    case 'Agent': case 'Task': return fullText(str(i.description) || i.prompt, 300);
    case 'TodoWrite':
      return (Array.isArray(i.todos) ? i.todos : []).slice(0, 8).filter(isObj).map((t) => `${t.status === 'completed' ? '☒' : '☐'} ${clip(t.content, 90)}`).join('\n');
    default: return '';
  }
}

function outputPreview(b, tr) {
  let text = '';
  if (isObj(tr)) {
    if (typeof tr.stdout === 'string' || typeof tr.stderr === 'string') text = tr.stdout || tr.stderr || '';
    else if (isObj(tr.file) && tr.file.numLines) return `${tr.file.numLines} lines`;
    else if (tr.type === 'create') return 'created';
    else if (tr.structuredPatch) return 'updated';
  }
  if (!text) {
    const c = b.content;
    if (typeof c === 'string') text = c;
    else if (Array.isArray(c)) text = c.filter((x) => isObj(x) && x.type === 'text').map((x) => x.text).join('\n');
  }
  const lines = String(text).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  return fullText(lines.slice(0, 3).join('\n'), 320);
}

// The last records of a transcript as a chat window shows them: prompts, replies, tool calls with their results.
async function parseTail(fp, start, size) {
  const fh = await fsp.open(fp, 'r');
  let data;
  try {
    const buf = Buffer.allocUnsafe(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    data = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
  const items = [];
  const byId = new Map();
  let off = 0;
  if (start > 0) {
    const nl = data.indexOf(10);
    off = nl < 0 ? data.length : nl + 1;
  }
  let slice = Date.now();
  while (off < data.length) {
    let nl = data.indexOf(10, off);
    if (nl < 0) nl = data.length;
    const rec = nl > off && !skipped(data, off, nl) ? parseLine(data, off, nl) : null;
    off = nl + 1;
    // A wide tail is many megabytes of JSON: the event loop gets a turn every few milliseconds.
    if (Date.now() - slice > 12) {
      await new Promise(setImmediate);
      slice = Date.now();
    }
    if (!rec || rec.isSidechain) continue;
    const t = parseISO(rec.timestamp);
    const content = isObj(rec.message) ? rec.message.content : undefined;
    if (rec.type === 'assistant') {
      for (const b of Array.isArray(content) ? content : []) {
        if (!isObj(b)) continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) items.push({ k: 'say', t, x: fullText(b.text, 4000) });
        else if (b.type === 'tool_use') {
          const name = typeof b.name === 'string' ? b.name : '?';
          const it = { k: 'tool', t, id: b.id, n: name, c: catOf(name), l: summarize(name, b.input).label, x: toolDetail(name, b.input) };
          byId.set(b.id, it);
          items.push(it);
        }
      }
    } else if (rec.type === 'user') {
      if (typeof content === 'string' || (Array.isArray(content) && !content.some((b) => isObj(b) && b.type === 'tool_result'))) {
        const raw = typeof content === 'string' ? content : content.filter((b) => isObj(b) && b.type === 'text').map((b) => b.text).join(' ');
        const p = String(raw || '').trim();
        if (!rec.isMeta && p && !p.startsWith('<') && !p.startsWith('Caveat:') && !p.startsWith('[Request interrupted')) items.push({ k: 'prompt', t, x: fullText(p, 4000) });
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (!isObj(b) || b.type !== 'tool_result') continue;
          const it = byId.get(b.tool_use_id);
          if (!it) continue;
          it.ok = b.is_error !== true;
          it.d = t && it.t ? Math.max(0, t - it.t) : null;
          it.m = resultMeta(rec.toolUseResult).meta;
          it.o = outputPreview(b, rec.toolUseResult);
        }
      }
    } else if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
      items.push({ k: 'sys', t, x: 'context compacted' });
    }
  }
  return items;
}

// ---------- transcript lines ----------
// Records the dashboard never looks at, recognised in the first bytes of their line and not parsed at all.
const SKIP_TYPES = ['attachment', 'file-history-snapshot', 'progress', 'queue-operation', 'permission-mode', 'atis-latch'].map((t) => Buffer.from(`"type":"${t}"`));
const DATA_KEY = Buffer.from('"data":"');
const CWD_KEY = Buffer.from('"cwd":"');
const AI_TITLE = Buffer.from('"type":"ai-title"');
const CUSTOM_TITLE = Buffer.from('"type":"custom-title"');
const LAST_PROMPT = Buffer.from('"type":"last-prompt"');

function skipped(data, off, end) {
  const head = data.subarray(off, Math.min(end, off + 600));
  return SKIP_TYPES.some((t) => head.indexOf(t) !== -1);
}

// Screenshots sit in transcripts as base64 (86% of a busy day's bytes) and nothing here reads them, so long
// `"data":"…"` strings are dropped before parsing instead of being decoded into strings.
function withoutImages(line) {
  const parts = [];
  let i = 0;
  for (;;) {
    const hit = line.indexOf(DATA_KEY, i);
    if (hit < 0) {
      parts.push(line.subarray(i));
      break;
    }
    const open = hit + DATA_KEY.length;
    parts.push(line.subarray(i, open));
    let close = line.indexOf(0x22, open);
    if (close < 0) close = line.length;
    if (close - open <= 1024) parts.push(line.subarray(open, close));
    i = close;
  }
  return Buffer.concat(parts);
}

function parseLine(data, off, end) {
  const text = end - off > 32 << 10 ? withoutImages(data.subarray(off, end)).toString('utf8') : data.toString('utf8', off, end);
  try {
    const rec = JSON.parse(text);
    return isObj(rec) ? rec : null;
  } catch {
    return null;
  }
}

// Binary search for the byte offset where records reach `since`, so huge transcripts load fast.
async function seekTime(fp, size, since) {
  const fh = await fsp.open(fp, 'r');
  try {
    const probe = async (pos) => {
      const len = Math.min(2 << 20, size - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      const data = buf.subarray(0, bytesRead);
      const nl = data.indexOf(10);
      if (nl < 0) return null;
      const s = data.toString('utf8', nl + 1, Math.min(data.length, nl + 1 + (256 << 10)));
      const m = /"timestamp":"(\d{4}-\d\d-\d\dT[^"]+)"/.exec(s);
      return m ? parseISO(m[1]) : null;
    };
    let lo = 0, hi = size;
    for (let i = 0; i < 32 && hi - lo > 1 << 20; i++) {
      const mid = Math.floor((lo + hi) / 2);
      const t = await probe(mid);
      if (t !== null && t < since) lo = mid;
      else hi = mid;
    }
    return lo;
  } finally {
    await fh.close();
  }
}

// The first record's cwd is where the chat started; `claude --resume` must run from there, later records follow any
// `cd` the session made. A resumed conversation can open with 100 KB and more of file-history snapshots before the
// first record that has one, so the head is read further when its first 64 KB have none (the Mac app's sidebar stops
// there and falls back to the tail). With none in the first 8 MB, the newest one in the tail. Bounded reads, so it
// can answer at once.
function readFirstCwd(fp) {
  let fd;
  try {
    fd = fs.openSync(fp, 'r');
    const size = fs.fstatSync(fd).size;
    const lines = (from, count) => {
      const buf = Buffer.allocUnsafe(Math.max(0, Math.min(count, size - from)));
      const data = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, from));
      const parts = [];
      for (let off = 0; off < data.length; ) {
        let nl = data.indexOf(10, off);
        if (nl < 0) nl = data.length;
        if (nl > off) parts.push(data.subarray(off, nl));
        off = nl + 1;
      }
      if (from > 0) parts.shift();
      return parts;
    };
    const cwdOf = (line) => {
      if (line.subarray(0, 800).indexOf(CWD_KEY) < 0) return null;
      try {
        const rec = JSON.parse(line.toString('utf8'));
        return isObj(rec) && typeof rec.cwd === 'string' ? rec.cwd : null;
      } catch {
        return null;
      }
    };
    for (const count of size > 64 << 10 ? [64 << 10, 8 << 20] : [64 << 10]) {
      for (const line of lines(0, count)) {
        const cwd = cwdOf(line);
        if (cwd !== null) return cwd;
      }
    }
    for (const line of lines(size > 96 << 10 ? size - (96 << 10) : 0, 96 << 10).reverse()) {
      const cwd = cwdOf(line);
      if (cwd !== null) return cwd;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// A saved conversation for the chats list (the Mac's readTail): where it started, its title and its last prompt. The
// first record with a cwd is read from the head in steps, up to 8 MB (a resumed or compacted conversation can open with
// records that have none, well past the first 64 KB; stopping short resumed the chat in its last folder instead); the
// title and the last prompt from the tail, else from the head. False when the file couldn't be read.
async function readChat(item) {
  let fh;
  try {
    fh = await fsp.open(item.path, 'r');
  } catch {
    return false;
  }
  const size = item.size;
  const read = async (from, count) => {
    const buf = Buffer.allocUnsafe(Math.max(0, Math.min(count, size - from)));
    const { bytesRead } = await fh.read(buf, 0, buf.length, from);
    return buf.subarray(0, bytesRead);
  };
  const lines = (data, from) => {
    const parts = [];
    for (let off = 0; off < data.length; ) {
      let nl = data.indexOf(10, off);
      if (nl < 0) nl = data.length;
      if (nl > off) parts.push(data.subarray(off, nl));
      off = nl + 1;
    }
    if (from > 0) parts.shift();
    return parts;
  };
  const parse = (line) => {
    try {
      const rec = JSON.parse(line.toString('utf8'));
      return isObj(rec) ? rec : null;
    } catch {
      return null;
    }
  };
  let customSeen = false;
  const scan = (list, tail) => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (item.title && item.lastPrompt && item.cwd && customSeen) return;
      const head = list[i].subarray(0, 800);
      // Claude's own /rename: the newest custom-title record is the chat's name, over any AI-written title. Only the tail's is
      // its newest (the head's may be an old one): the list weighs that one against a name typed there (chatlist.js).
      if (!customSeen && head.indexOf(CUSTOM_TITLE) >= 0) {
        const c = parse(list[i]);
        if (c && typeof c.customTitle === 'string' && c.customTitle) {
          item.title = clip(redact(c.customTitle), 90);
          item.custom = tail;
          customSeen = true;
          continue;
        }
      }
      const isTitle = head.indexOf(AI_TITLE) >= 0, isPrompt = head.indexOf(LAST_PROMPT) >= 0;
      if (!isTitle && !isPrompt && (item.cwd || head.indexOf(CWD_KEY) < 0)) continue;
      const rec = parse(list[i]);
      if (!rec) continue;
      // The list sits on the dashboard, which may be on a stream: no credentials, as everywhere on it.
      if (isTitle && !item.title && !customSeen && typeof rec.aiTitle === 'string') item.title = clip(redact(rec.aiTitle), 90);
      if (isPrompt && !item.lastPrompt && typeof rec.lastPrompt === 'string') item.lastPrompt = clip(redact(rec.lastPrompt), 160);
      if (!item.cwd && typeof rec.cwd === 'string') item.cwd = rec.cwd;
    }
  };
  try {
    item.cwd = '';
    item.title = '';
    item.lastPrompt = '';
    item.custom = false;
    let rest = null;
    for (let off = 0; !item.cwd && off < Math.min(size, 8 << 20); ) {
      const chunk = await read(off, 256 << 10);
      if (!chunk.length) break;
      off += chunk.length;
      const data = rest ? Buffer.concat([rest, chunk]) : chunk;
      const nl = data.lastIndexOf(10);
      if (nl < 0) {
        rest = data;
        continue;
      }
      rest = data.subarray(nl + 1);
      for (const line of lines(data.subarray(0, nl), 0)) {
        if (line.subarray(0, 800).indexOf(CWD_KEY) < 0) continue;
        const rec = parse(line);
        if (rec && typeof rec.cwd === 'string') {
          item.cwd = rec.cwd;
          break;
        }
      }
    }
    const tail = size > 96 << 10 ? size - (96 << 10) : 0;
    scan(lines(await read(tail, 96 << 10), tail), true);
    if (!item.title && !item.lastPrompt && size > 96 << 10) scan(lines(await read(0, 96 << 10), 0), false);
    return true;
  } catch {
    return false;
  } finally {
    await fh.close().catch(() => {});
  }
}

const TIMESTAMP_KEY = Buffer.from('"timestamp":"');

// When a Claude chat got its newest /rename name, to weigh it against a name typed in the list (chatlist.js; the Mac's
// RadarEngine.renamedAt). Claude writes the name as a record with no time, then the /rename command's own record with one,
// and the name again on every turn after: the earliest record of the newest run of that name is the rename, and the first
// time written after it dates it (the file's last change when none is). Read backward from the end a MB at a time; it stops
// at a record of the name older than `until` (the typed name is the newer then). `title`: the name as the list has it
// (clipped, without credentials). Null when the file can't be read or the name isn't its newest.
async function renamedAt(file, title, until) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    const time = (head) => {
      const m = head && /"timestamp":"(\d{4}-\d\d-\d\dT[^"]+)"/.exec(head.toString('utf8'));
      const t = m ? parseISO(m[1]) : 0;
      return t > 0 ? t : st.mtimeMs;
    };
    let end = st.size, carry = null, newest = false, renamed = st.mtimeMs;
    // The head of the nearest record after the one at hand that has a time.
    let timed = null;
    scan: while (end > 0) {
      const start = Math.max(0, end - (1 << 20));
      const buf = Buffer.allocUnsafe(end - start);
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      if (bytesRead !== buf.length) return null;
      const data = carry ? Buffer.concat([buf, carry]) : buf;
      const parts = [];
      for (let off = 0; ; ) {
        const nl = data.indexOf(10, off);
        parts.push(data.subarray(off, nl < 0 ? data.length : nl));
        if (nl < 0) break;
        off = nl + 1;
      }
      // The piece before the chunk's first newline is the end of a line that begins further back: it goes with the next.
      carry = start > 0 ? Buffer.from(parts.shift()) : null;
      for (let i = parts.length - 1; i >= 0; i--) {
        const line = parts[i];
        if (!line.length) continue;
        const head = line.subarray(0, 4096);
        if (head.subarray(0, 200).indexOf(CUSTOM_TITLE) >= 0) {
          let rec = null;
          try {
            rec = JSON.parse(line.toString('utf8'));
          } catch {}
          if (!isObj(rec) || typeof rec.customTitle !== 'string' || !rec.customTitle) continue;
          if (clip(redact(rec.customTitle), 90) !== title) break scan;
          newest = true;
          renamed = time(timed);
          if (renamed < until) break scan;
        } else if (head.indexOf(TIMESTAMP_KEY) >= 0) {
          timed = head;
        }
      }
      end = start;
    }
    return newest ? renamed : null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

// ---------- usage limits ----------
// Claude's usage limits, the 5-hour and the weekly window, as Claude Code's status line reports them: the app keeps
// the latest status JSON that carries `rate_limits` in `limitsFile`, so nothing here needs Claude's credentials.
// `{fiveHour: {pct, resetsAt}, week: {pct, resetsAt}, at}` with times in ms, or null if nothing was reported yet.
function parseLimits(file, mtime) {
  let j;
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const rl = isObj(j) ? j.rate_limits : null;
  if (!isObj(rl)) return null;
  const window = (w) => {
    if (!isObj(w) || typeof w.used_percentage !== 'number') return null;
    const reset = typeof w.resets_at === 'number' ? w.resets_at : 0;
    return { pct: w.used_percentage, resetsAt: reset < 1e12 ? reset * 1000 : reset };
  };
  return { fiveHour: window(rl.five_hour), week: window(rl.seven_day), at: mtime };
}

// The last limits another tool reported (Codex's, Antigravity's), kept so they still show while it isn't running and
// after a restart.
function saveLimits(dir, tool, value) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `limits-${tool}.json`), tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file);
  } catch {}
}
function loadLimits(dir, tool) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, `limits-${tool}.json`), 'utf8'));
    return isObj(j) ? j : null;
  } catch {
    return null;
  }
}

// Antigravity's usage limits, as its CLI reports them (`agy -p /usage --output-format json`: no agent turn, and with
// --log-file NUL no log file left behind). Its models come in groups (Gemini, Claude and GPT, Gemini 4 Argon…), each with
// its own 5-hour and weekly window. `{groups: [{name, models, fiveHour: {pct, resetsAt}, week}], at}`, pct used, or null.
function parseAgyUsage(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const groups = isObj(j) && isObj(j.command) && isObj(j.command.data) ? j.command.data.groups : null;
  if (!Array.isArray(groups)) return null;
  const list = groups.filter(isObj).map((g) => {
    // "Models within this group: Gemini Flash, Gemini Pro"
    const about = typeof g.description === 'string' ? g.description : '';
    const item = { name: String(g.name || ''), models: about.startsWith('Models within this group:') ? about.slice(25).trim() : '' };
    for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
      const key = b && b.window === '5h' ? 'fiveHour' : b && b.window === 'weekly' ? 'week' : '';
      if (!key || typeof b.remaining_fraction !== 'number') continue;
      item[key] = { pct: Math.max(0, Math.min(100, (1 - b.remaining_fraction) * 100)), resetsAt: parseISO(b.reset_time) };
    }
    return item;
  });
  return list.length ? { groups: list, at: Date.now() } : null;
}

// The groups the top bar shows, a column each in the CLI's order: the one the model in use draws on (the group listing
// it: "Gemini 4 Argon", "Claude Opus"), and any other under half; one nobody uses, at 100%, would only take room. With no
// model known (or one no group lists), every group used at all. Each has only the windows it has: Argon's is weekly only
// (Google: "a separate weekly-only Argon quota for Pro"), and Argon's work doesn't move Gemini's 5 hours.
function agyPools(usage, model) {
  const groups = isObj(usage) && Array.isArray(usage.groups) ? usage.groups : [];
  const id = String(model || '').toLowerCase();
  const wordsOf = (s) => String(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // A name lists the model when each of its words is in the model's id or name ("Gemini 4 Argon", "Claude Opus").
  const lists = (g) => [g.name, ...String(g.models || '').split(',')].some((name) => {
    const words = wordsOf(name);
    return words.length > 0 && words.every((w) => id.includes(w));
  });
  // What's left, while its reset hasn't passed (after it, the number says nothing until the CLI reports again).
  const left = (w) => (isObj(w) && typeof w.pct === 'number' && !(w.resetsAt > 0 && w.resetsAt <= Date.now()) ? 100 - w.pct : null);
  const mine = id ? groups.filter(lists) : [];
  const out = [];
  for (const g of groups) {
    const windows = ['fiveHour', 'week'].filter((k) => g[k]);
    const lefts = windows.map((k) => left(g[k])).filter((v) => v !== null);
    const inUse = mine.length ? mine.some((m) => m.name === g.name) : lefts.some((v) => v < 100);
    const isCoreAgy = /\b(gemini|claude)\b/i.test(`${g.name} ${g.models || ''}`);
    if (!inUse && !isCoreAgy && !lefts.some((v) => v < 50)) continue;
    // Its short name: a family's first word ("Gemini Models": gemini), a single model's last ("Gemini 4 Argon": argon).
    const words = wordsOf(g.name);
    const short = (g.models ? words[0] : words[words.length - 1]) || 'agy';
    const pool = { id: `agy-${short}`, name: `agy ${short}`, group: g.models ? `${g.name}: ${g.models}` : g.name, windows, at: usage.at };
    for (const k of windows) pool[k] = g[k];
    out.push(pool);
  }
  return out;
}

// ---------- processes ----------
// process.kill(pid, 0) checks without signalling, on Windows too; EPERM means it runs as someone else.
function alive(pid) {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Every process's parent, for telling the app's own chats from the rest, and on Windows when each started (see
// RadarEngine's `verified`). The Mac engine asks the kernel (Proc.swift); Node has no such call, so this asks the
// system's process list, and only when a new Claude process shows up: { parents: pid -> ppid, starts: pid -> FILETIME }.
function processTable() {
  return new Promise((resolve) => {
    const done = (err, out) => {
      if (err && !out) return resolve(null);
      const parents = new Map();
      const starts = new Map();
      for (const line of String(out).split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s*$/.exec(line);
        if (!m) continue;
        parents.set(Number(m[1]), Number(m[2]));
        if (m[3]) starts.set(Number(m[1]), Number(m[3]));
      }
      resolve(parents.size ? { parents, starts } : null);
    };
    if (WIN) {
      const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      // The start as a FILETIME (100 ns since 1601, UTC), as Claude writes procStart; the system's own processes have none.
      const script = "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { '' }) }";
      execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20_000, maxBuffer: 8 << 20 }, done);
    } else {
      execFile('ps', ['-A', '-o', 'pid=,ppid='], { timeout: 10_000, maxBuffer: 8 << 20 }, done);
    }
  });
}

// A process's parent, grandparent and so on, nearest first. Claude on Windows can sit a few levels under the shell
// (claude.cmd -> cmd.exe -> node.exe).
function ancestors(pid, parents) {
  const chain = [];
  for (let p = parents.get(pid); p > 0 && p !== pid && !chain.includes(p) && chain.length < 16; p = parents.get(p)) chain.push(p);
  return chain;
}

// Two process starts (FILETIMEs) are one when they're 2 ms apart at most: the process list has them to the microsecond.
const sameStart = (a, b) => Math.abs(a - b) < 20_000;

// ---------- model ----------
// Shared counters for a session or one of its subagents (today only).
class Track {
  constructor() {
    this.tokIn = 0; this.tokOut = 0; this.tokCr = 0; this.tokCw = 0;
    this.cost = 0; this.tools = 0; this.errors = 0; this.web = 0; this.prompts = 0;
    this.tokSeq = 0;
    this.byCat = {};
    this.spark = new Map();
    // Tool calls waiting for their result, by tool_use id, oldest first: { n, c, l, t }.
    this.pending = new Map();
    this.last = null;
    this.sig = [];
    this.model = '';
    this.endTurn = false;
    this.firstTs = 0;
    this.lastTs = 0;
  }

  resetCounters() {
    this.tokIn = 0; this.tokOut = 0; this.tokCr = 0; this.tokCw = 0;
    this.cost = 0; this.tools = 0; this.errors = 0; this.web = 0; this.prompts = 0;
    this.byCat = {};
    this.spark = new Map();
  }

  addTok(i, o, r, w) {
    this.tokIn += i; this.tokOut += o; this.tokCr += r; this.tokCw += w;
  }

  tokDict() {
    return { in: this.tokIn, out: this.tokOut, cr: this.tokCr, cw: this.tokCw };
  }

  pendingSet(id, p) {
    this.pending.delete(id);
    this.pending.set(id, p);
  }

  get isLoop() {
    const s = this.sig;
    return s.length >= 3 && s.slice(-3).every((x) => x === s[s.length - 1]);
  }
}

class Session extends Track {
  constructor(id) {
    super();
    this.id = id;
    this.name = ''; this.title = ''; this.lastPrompt = ''; this.cwd = ''; this.branch = ''; this.effort = '';
    this.live = false;
    this.reg = null;
    this.waitingFor = null;
    this.statusSince = 0;
    this.pid = null;
    // `updatedAt` of the registry entry that carries this chat. Two live processes can hold one conversation (a
    // `--resume` that didn't fork); the one updated last carries the card.
    this.regUpdated = 0;
    // The Claude account whose registry holds it, when this process started, and when its usage limit last answered 429
    // (0 after a normal reply).
    this.account = ''; this.procStartedAt = 0; this.limitHitAt = 0;
    this.tty = null;
    this.cpu = 0;
    this.mem = 0;
    this.kind = ''; this.entry = '';
    this.ctx = 0; this.ctxMax = 0; this.turnMs = 0; this.endedAt = 0;
    // What isAppPid said for this session's process or one of its parents (a tab id or true): a chat in the app.
    this.hostTab = null;
    // The session this conversation continues in: Claude resumed it under a new session id.
    this.supersededBy = null;
  }
}

class SubAgent extends Track {
  constructor(sid, id) {
    super();
    this.key = `${sid}:${id}`;
    this.id = id;
    this.sid = sid;
    this.desc = ''; this.type = ''; this.bg = false;
    // A Claude subagent's end signals (handback, task-notification, interrupted, API error, foreground result) set endedAt;
    // newer work from the agent itself (workTs: an api-request or a real reply) lifts it again, as when a finished agent is
    // resumed with SendMessage. inFlight: a model call is open (an api-request with no reply yet).
    this.endedAt = 0; this.workTs = 0; this.inFlight = false;
  }

  get ended() {
    return this.endedAt > 0 && this.endedAt >= this.workTs;
  }

  end(ts) {
    this.endedAt = Math.max(this.endedAt, ts > 0 ? ts : 1);
    this.inFlight = false;
  }
}

class FileHeat {
  constructor(p) {
    this.p = p;
    this.r = 0; this.w = 0; this.last = 0;
    this.editors = new Map(); // session id, or `${session}:${agent}` -> { t, s, a }
  }
}

function freshGlobals() {
  return {
    cost: 0, saved: 0,
    tokIn: 0, tokOut: 0, tokCr: 0, tokCw: 0,
    tools: 0, errors: 0, prompts: 0, web: 0, turns: 0, turnMs: 0,
    byCat: Object.fromEntries(CATS.map((c) => [c, 0])),
    lastByCat: {},
    research: [], shells: [], ticker: [],
    files: new Map(),
    // Files shell commands wrote, deleted or moved today (commandFiles), with the sessions that ran them: for Source
    // Control only, not the files panel.
    shellFiles: new Map(),
    minutes: new Map(), // minute -> { tools, tok, cost, cats }
    byModel: new Map(), // short model -> { model, priced, tokIn, tokOut, tokCr, tokCw, cost, calls }
    byProject: {}, // today's spend by project folder and model, for the spend ledger (ledger.js): cwd -> model -> totals
  };
}

const LOGGED = new Set(['tool', 'prompt', 'say', 'sys']);
const STATUS_ORDER = { waiting: 0, idle: 1, busy: 2, ended: 3 };
const REG_FILE = /^\d+\.json$/;
const SID = /^[A-Za-z0-9-]{8,64}$/;

function report(e) {
  console.error('engine:', e && e.stack ? e.stack : e);
}

// ---------- the engine ----------
class RadarEngine {
  constructor(opts) {
    this.claudeDir = opts.claudeDir || process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
    this.projects = path.join(this.claudeDir, 'projects');
    this.registry = path.join(this.claudeDir, 'sessions');
    this.userSettings = path.join(this.claudeDir, 'settings.json');
    this.limitsFile = opts.limitsFile || null;
    // The Claude accounts (claudeaccounts.js): every account's registry is read, a session knowing which one it was found in.
    // Without it (or with one account) the engine reads the one folder, as it always did.
    this.accounts = opts.accounts || null;
    // Put the status line script back when an older app that shares its folder swapped it (cheap: one file compare).
    this.ensureScript = typeof opts.ensureScript === 'function' ? opts.ensureScript : null;
    // Spend by day and project past today (the spend panel's history), kept by the app (ledger.js).
    this.ledger = createLedger({
      file: opts.ledgerFile || path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'atalay-terminal', 'ledger.json'),
      costOf, shortModel, parseISO, withoutImages, seekTime,
    });
    this.isAppPid = typeof opts.isAppPid === 'function' ? opts.isAppPid : null;
    // What an AI's whole tree holds, as Clean Up measured it (cleanup.js): { bytes, top: [[name, bytes]] } or null.
    this.memTree = typeof opts.memTree === 'function' ? opts.memTree : null;
    // The name typed for a chat in the list (chatlist.js), by its id or the conversation's (`alt`), else null: what the engine
    // hands out carries it in place of the AI's title, as the Mac's ChatNames.resolve, so every screen shows the same name.
    this.nameOf = typeof opts.nameOf === 'function' ? opts.nameOf : null;
    this.chatMeta = typeof opts.chatMeta === 'function' ? opts.chatMeta : null;
    this.shouldRefreshUsage = typeof opts.shouldRefreshUsage === 'function' ? opts.shouldRefreshUsage : null;
    this.agyUsageAt = 0;
    this.codexUsageAt = 0;
    this.handlers = { onInit: opts.onInit, onState: opts.onState, onEvents: opts.onEvents, onHistory: opts.onHistory, onSessionIdle: opts.onSessionIdle, onCustomTitle: opts.onCustomTitle };
    this.busyPids = new Set(); // the AI sessions busy at the last state: the notes hear when one leaves

    this.started = false;
    this.stopped = false;
    this.booted = false;
    this.initWanted = false;
    this.day0 = dayStart();
    this.sessions = new Map();
    // Other AI tools running (Codex, Antigravity…), by session id ("ai:<pid>:<start>"): see setOthers. What of their
    // records today's counts already have (otherOnce), and their calls by name, for their results (otherTool).
    this.others = new Map();
    this.otherSeen = new Set();
    this.otherCalls = new Map();
    // Account-wide Codex limits fetched from its authenticated app-server, not rollout history. The last one read is kept
    // on disk, so the top bar shows them while no Codex runs too.
    this.limitsDir = this.limitsFile ? path.dirname(this.limitsFile) : path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'atalay-terminal');
    this.codexUsage = loadLimits(this.limitsDir, 'codex');
    this.codexUsagePending = false;
    // Antigravity's limits by group of models (agyPools), kept the same way, and the model its chats used last: the group
    // that binds.
    this.agyUsage = loadLimits(this.limitsDir, 'antigravity');
    this.agyUsagePending = false;
    this.agyWasRunning = false;
    this.agyModel = (this.agyUsage && this.agyUsage.model) || '';
    // Codex's approval requests the user hasn't answered yet (codexhooks.js), by Codex session id, and when each Codex
    // last logged a tool's output (an answer to them), by its id.
    this.codexHooks = opts.codexHooks || createCodexHooks({
      ownDir: path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'atalay-terminal'),
      codexDir: process.env.CODEX_HOME || path.join(HOME, '.codex'),
    });
    this.codexWaits = new Map();
    this.codexOutputAt = new Map();
    this.codexWaitTimer = null;
    // Cursor's: its folder, its hooks' events (cursorhooks.js: their program writes them in the app's own folder, the same
    // for every build and profile) and the hooks' installer, run when a Cursor is first seen (main.js runs it only for the
    // app's usual profile); its limit (cursorusage.js), the last one read, kept like the others, and when to ask again (ms).
    this.cursorDir = opts.cursorDir || cursorHome();
    this.cursorHooks = opts.cursorHooks || createCursorHooks({
      ownDir: path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'atalay-terminal'),
      cursorDir: this.cursorDir,
    });
    this.installCursorHooks = typeof opts.installCursorHooks === 'function' ? opts.installCursorHooks : () => {};
    this.readCursorUsage = typeof opts.readCursorUsage === 'function' ? opts.readCursorUsage : readCursorUsage;
    this.cursorUsage = loadLimits(this.limitsDir, 'cursor');
    this.cursorUsagePending = false;
    this.cursorUsageNext = 0;
    this.cursorUsageRetry = false;
    this.cursorWasRunning = false;
    this.cursorTimer = null;
    // Each Antigravity CLI's own log, read on, by its session id: the confirmation or question it shows right now (the
    // step it asks about, the tool, since when), and its turn as the log tells it (working, or idle since when) with the
    // conversation it sent the user's message to.
    this.agyConfirms = new Map();
    this.agyTurns = new Map();
    this.agyAgainTimer = null;
    // Their chats and subagents that worked today (the top bar's "today" counts), by id.
    this.otherChatsToday = new Set();
    this.otherAgentsToday = new Set();
    this.agents = new Map();
    this.cursors = new Map();
    this.seenMsg = new Set();
    this.seenMsgOut = new Map();
    // Session of every record uuid seen. A forked session starts its transcript with a copy of the parent's history;
    // counting it again duplicated research items and flagged the parent's files as collisions. A session repeating
    // another one's records continues that chat.
    this.recOwner = new Map();
    this.agentHints = new Map(); // Agent tool_use id -> { desc, type }
    // Shell tool uses that run another AI CLI (Codex, Antigravity, Gemini): tool_use id -> the SubAgent holding the drone
    // on the orbit, so its pending clears and the drone retires on the tool's result.
    this.externalBashAgent = new Map();
    // End signals that reached an agent's key before its own transcript did (the main file is read first).
    this.earlyEnds = new Map();
    this.log = [];
    this.logIndex = new Map();
    this.outbox = [];
    this.G = freshGlobals();
    // Usage limits last read from the status line's file, by the file's mtime.
    this.limits = { mtime: -1, json: null };
    // Sessions ended from the dashboard or a chat window, by the pid of the Claude that was ended (0 if none ran).
    this.dismissed = new Map();
    // Registry file name -> what it said last time, so unchanged files are not re-read.
    this.regCache = new Map();
    // Claude pid -> its parents, nearest first (see processTable).
    this.chains = new Map();
    // Registry entry ("pid:procStart") -> whether the process under that pid is the Claude that wrote it. Windows gives
    // a dead process's pid to a new one soon, so the file of a Claude that was killed would otherwise keep its session
    // live for whatever runs under the pid now. `checking`: entries waiting for the next process list.
    this.verified = new Map();
    this.checking = new Set();
    this.procBusy = false;
    this.procRetryAt = 0;
    this.firstCwd = new Map();
    this.bootPumps = [];
    this.timers = [];
    this.watchers = { projects: null, registry: null, agy: null, codex: null, codexWaiting: null, codexHome: null, cursorEvents: null, cursorProjects: null, cursorChats: null, accounts: null };
    this.lastRun = {};
    this.lastScan = 0;
    this.scanning = false;
    this.regTimer = null;
    this.flushTimer = null;
    this.stateDirty = true;
    this.lastStateJSON = '';
    this.lastStateAt = 0;
    // The chats list's saved conversations by session id (scanHistory), and the scan's own bookkeeping.
    this.history = new Map();
    this.historyBusy = false;
    this.historyAgain = false;
    this.historyTimer = null;
    // Codex conversations whose new log already made the list look again.
    this.codexAsked = new Set();
  }

  // ----- public API -----

  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    this.boot().catch(report);
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    clearTimeout(this.regTimer);
    clearTimeout(this.flushTimer);
    clearTimeout(this.historyTimer);
    clearTimeout(this.ledgerTimer);
    clearTimeout(this.codexWaitTimer);
    clearTimeout(this.agyTimer);
    clearTimeout(this.agyAgainTimer);
    clearTimeout(this.cursorTimer);
    for (const k of Object.keys(this.watchers)) {
      try {
        this.watchers[k]?.close();
      } catch {}
      this.watchers[k] = null;
    }
  }

  requestInit() {
    if (this.booted) this.sendInit();
    else this.initWanted = true;
  }

  // The user ended this session: it leaves the dashboard now, instead of once Claude has exited and then another 30
  // minutes as "ended", where a click would resume it again. It comes back if the conversation is resumed later
  // (another Claude process).
  dismiss(sessionId, pid) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    this.dismissed.set(sessionId, pid > 0 ? pid : 0);
    this.stateDirty = true;
    this.publishState();
  }

  // For Source Control: the folders today's sessions work in, then the folders of the files they wrote today (Claude
  // often works in a parent folder and edits the repos under it).
  gitSources() {
    const out = new Set();
    for (const S of this.sessions.values()) if (S.cwd && (S.live || S.lastTs >= this.day0)) out.add(S.cwd);
    for (const F of this.G.files.values()) if (F.w > 0 && path.isAbsolute(F.p)) out.add(path.dirname(F.p));
    return [...out];
  }

  // Source Control's view (git.js): today's sessions as the Mac's GitBridge lists them on their repos (the session
  // cards' chips), and the files they wrote with who wrote each (the ✦ on a file a Claude session edited).
  gitSessions() {
    const now = Date.now();
    const bySession = this.agentsBySession();
    const out = [];
    for (const S of this.sessions.values()) {
      if (!S.cwd || !(S.live || S.lastTs >= this.day0)) continue;
      out.push({ id: S.id, name: S.name || S.id.slice(0, 8), title: this.named(S.id, null, S.title || ''), status: this.shownStatus(S, bySession.get(S.id) || [], now), live: !!S.live, cwd: S.cwd });
    }
    return out;
  }

  written() {
    const out = {};
    for (const F of this.G.files.values()) {
      if (F.w > 0 && path.isAbsolute(F.p)) out[F.p] = [...new Set([...F.editors.values()].map((e) => e.s))];
    }
    return out;
  }

  // The files shell commands wrote, deleted or moved today, with the sessions that ran them (for Source Control).
  shellWritten() {
    const out = {};
    for (const [file, ids] of this.G.shellFiles) out[file] = [...ids];
    return out;
  }

  // A card's memory (app.js memText, the Mac's RadarEngine memTree/memTop): the AI's whole tree and its heaviest parts,
  // as Clean Up measured them; nothing (the card shows none) before it did.
  memOf(pid) {
    const t = this.memTree && pid != null ? this.memTree(pid) : null;
    return t && t.bytes > 0 ? { memTree: t.bytes, memTop: t.top } : {};
  }

  // The chats Claude Code's registry has running now, with the status the dashboard shows for each. Each also carries
  // what the Mac's SessionBrief gives its chat windows and sidebar (RadarEngine's briefs): the model and effort, today's
  // cost (USD; the other tools have no list price, so 0), the spark (calls per 20 s over the last 10 minutes, oldest
  // first), its subagents at work, the tool call it runs right now (action*: name, category, label, since when in ms;
  // '' and 0 with none) and whether no prompt was sent yet (`fresh`).
  live() {
    const now = Date.now();
    const bySession = this.agentsBySession();
    const out = [];
    for (const S of this.sessions.values()) {
      if (!S.live || S.pid == null) continue;
      const mine = bySession.get(S.id) || [];
      // What it runs: its own oldest call out, else one of its subagents', as the Mac's brief takes it (not one older than
      // 3 hours, as pendingList).
      const call = firstPending(S) || mine.map(firstPending).find(Boolean);
      out.push({
        sessionId: S.id, pid: S.pid, cwd: S.cwd, status: this.shownStatus(S, mine, now),
        name: S.name || S.id.slice(0, 8), title: this.named(S.id, null, S.title || ''), prompt: S.lastPrompt || '', waitingFor: S.waitingFor ?? null,
        lastReply: S.lastSay || S.lastReply || '',
        host: this.hostLabel(S), tab: typeof S.hostTab === 'string' ? S.hostTab : null, statusSince: S.statusSince || 0,
        // Its Claude account, and a usage limit hit by the process running it now (after a switch the old account's error is
        // still the transcript's last record until the next reply, and it is not the new account's).
        account: S.account || '', limitHit: S.limitHitAt > 0 && S.limitHitAt >= S.procStartedAt && now - S.limitHitAt < 6 * 3_600_000,
        // Its context and today's counts, for the strip of the window it runs in (terminal.js).
        ctx: S.ctx, ctxMax: S.ctxMax, tools: S.tools, web: S.web, errors: S.errors, tokSeq: S.tokSeq || 0,
        model: shortModel(S.model), effort: S.effort || '', cost: S.cost, spark: spark30(S.spark, now),
        agentsRunning: mine.filter((A) => this.agentLife(A, now).running).length,
        ...actionOf(call && now - call.t < 3 * 3_600_000 ? call : null),
        fresh: !S.lastPrompt && !S.title && S.prompts === 0,
      });
    }
    // The other AI tools (`ai`: no conversation to resume, nor one a new chat window should take for its own).
    for (const O of this.others.values()) {
      if (O.endedAt > 0) continue;
      const { status, waiting } = this.otherStatus(O);
      out.push({
        sessionId: O.id, convId: otherConv(O), pid: O.pid, cwd: O.cwd, status, waitingFor: waiting, name: O.tool, title: this.named(O.id, otherConv(O), O.title || O.prompt || baseName(O.cwd)),
        lastReply: O.lastSay || O.lastReply || O.say || '',
        host: O.hostTab != null ? 'app' : 'term', tab: typeof O.hostTab === 'string' ? O.hostTab : null, ai: true,
        statusSince: O.statusSince || 0, ctx: O.ctx, ctxMax: O.ctxMax, tools: O.tools, web: O.web, errors: O.errors, tokSeq: O.tokSeq || 0,
        // What its records give (Codex's log, Antigravity's databases): its model (the tool's name until they tell), its
        // effort, its subagents, and what it runs (a shell of its own, else the call its records have it on).
        model: O.model || O.tool, effort: O.effort || '', cost: 0, spark: spark30(O.spark, now),
        agentsRunning: (O.agents || []).filter((a) => a.running).length, ...actionOf(this.otherRunning(O)),
        fresh: !O.prompt && !O.title && !O.turns && !O.prompts,
      });
    }
    return out;
  }

  // Where a conversation started (its transcript's first record), the folder `claude --resume` or `agy --conversation` must run in.
  sessionCwd(sessionId) {
    if (!SID.test(String(sessionId || ''))) return null;
    const saved = this.history.get(sessionId);
    if (saved && saved.cwd) return saved.cwd;
    if (this.firstCwd.has(sessionId)) return this.firstCwd.get(sessionId);
    const fp = this.transcriptPath(sessionId);
    const cwd = fp ? readFirstCwd(fp) : null;
    if (cwd) this.firstCwd.set(sessionId, cwd);
    return cwd;
  }

  sessionTool(sessionId) {
    const saved = this.history.get(String(sessionId || ''));
    return saved && saved.tool ? saved.tool : 'claude';
  }
  async sessionTokenStats(q = {}) {
    const toolRaw = String(q.tool || '').trim();
    const tl = toolRaw.toLowerCase();
    const isClaude = tl === 'claude' || tl === 'claude code' || (!toolRaw && q.sessionId && SID.test(String(q.sessionId)));
    const isAgy = tl === 'antigravity' || tl === 'agy';
    const isCodex = tl === 'codex';
    const isCursor = tl === 'cursor';

    const cache = (this.tokStatsCache ||= new Map());
    const now = Date.now();
    const cut24 = now - 86_400_000;
    const cut48 = now - 2 * 86_400_000;

    let liveS = null;
    let liveO = null;
    if (isClaude && q.sessionId) liveS = this.sessions.get(q.sessionId) || null;
    if (q.otherId) liveO = this.others.get(q.otherId) || null;
    if (!liveO && q.convId) {
      for (const O of this.others.values()) {
        if (otherConv(O) === q.convId) { liveO = O; break; }
      }
    }

    const files = [];
    const mainId = q.convId || q.sessionId || '';
    if (isClaude && q.sessionId && SID.test(String(q.sessionId))) {
      const fp = this.transcriptPath(q.sessionId);
      if (fp) {
        files.push({ fp, sub: false, kind: 'claude' });
        const subDir = path.join(path.dirname(fp), String(q.sessionId));
        try {
          const walkSub = (dir, depth) => {
            if (depth > 3) return;
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
              const p = path.join(dir, ent.name);
              if (ent.isDirectory()) walkSub(p, depth + 1);
              else if (ent.isFile() && ent.name.endsWith('.jsonl')) files.push({ fp: p, sub: true, kind: 'claude' });
            }
          };
          if (fs.existsSync(subDir)) walkSub(subDir, 0);
        } catch {}
      }
    } else if (isAgy && (mainId || (liveO && liveO.log))) {
      const agyRoot = path.join(HOME, '.gemini', 'antigravity-cli');
      const fp = (liveO && liveO.log) || (mainId ? path.join(agyRoot, 'brain', mainId, '.system_generated', 'logs', 'transcript.jsonl') : null);
      if (fp && fs.existsSync(fp)) files.push({ fp, sub: false, kind: 'agy' });
      if (mainId) {
        const db = agyOpen(path.join(agyRoot, 'conversation_summaries.db'));
        if (db) {
          try {
            const kids = db.prepare('SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?').all(mainId);
            for (const k of kids) {
              const kfp = path.join(agyRoot, 'brain', k.conversation_id, '.system_generated', 'logs', 'transcript.jsonl');
              if (fs.existsSync(kfp)) files.push({ fp: kfp, sub: true, kind: 'agy' });
            }
          } catch {} finally {
            agyClose(db);
          }
        }
      }
    } else if (isCodex && (mainId || (liveO && liveO.log))) {
      const fp = (liveO && liveO.log) || (mainId && this.history.get(mainId) && this.history.get(mainId).path) || null;
      if (fp && fs.existsSync(fp)) files.push({ fp, sub: false, kind: 'codex' });
    } else if (isCursor && (mainId || (liveO && liveO.log))) {
      const fp = (liveO && liveO.log) || (mainId && this.cursorHooks ? this.cursorHooks.log(mainId) : null);
      if (fp && fs.existsSync(fp)) files.push({ fp, sub: false, kind: 'cursor' });
      if (liveO && liveO.cursorSubFiles instanceof Map) {
        for (const sfp of liveO.cursorSubFiles.keys()) {
          if (sfp && fs.existsSync(sfp)) files.push({ fp: sfp, sub: true, kind: 'cursor' });
        }
      }
    }

    if (!files.length && !liveS && !liveO) return { ok: false, reason: 'no_session' };

    const zeroBucket = () => ({ in: 0, out: 0, cr: 0, cw: 0, thinking: 0, calls: 0, cost: 0, pricedAny: false });
    const addTo = (b, ev, sign = 1) => {
      b.in += sign * ev.i;
      b.out += sign * ev.o;
      b.cr += sign * ev.r;
      b.cw += sign * ev.w;
      b.thinking += sign * (ev.t || 0);
      b.calls += sign;
      if (ev.priced && Number.isFinite(ev.cost)) {
        b.cost += sign * ev.cost;
        if (sign > 0) b.pricedAny = true;
      }
    };

    const parseFile = async (fp, kind) => {
      const st = await fsp.stat(fp).catch(() => null);
      if (!st || !st.isFile()) return null;
      let ent = cache.get(fp);
      if (!ent || ent.ino !== st.ino || st.size < ent.off || ent.kind !== kind) {
        ent = {
          ino: st.ino,
          kind,
          off: 0,
          rest: '',
          decoder: new StringDecoder('utf8'),
          total: zeroBucket(),
          byId: new Map(),
          recent: [],
          curTurn: zeroBucket(),
          curTurnSeq: 0,
          prevTurn: null,
          lastCall: null,
          sawBoundary: false,
          curModel: '',
          curEffort: '',
          lastCodexSig: '',
          codexSource: null,
          ts: 0,
        };
      } else {
        cache.delete(fp);
      }
      cache.set(fp, ent);
      while (cache.size > 32) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
      }

      const recordUsage = (id, ev) => {
        const prev = ent.byId.get(id);
        if (prev) {
          addTo(ent.total, prev, -1);
          const merged = {
            i: Math.max(prev.i, ev.i),
            o: Math.max(prev.o, ev.o),
            r: Math.max(prev.r, ev.r),
            w: Math.max(prev.w, ev.w),
            t: Math.max(prev.t || 0, ev.t || 0),
            cost: ev.priced ? Math.max(prev.cost || 0, ev.cost || 0) : (prev.cost || 0),
            priced: prev.priced || ev.priced,
            ts: ev.ts || prev.ts || 0,
            turnId: prev.turnId,
          };
          ent.byId.set(id, merged);
          addTo(ent.total, merged, 1);
          if (merged.turnId === ent.curTurnSeq) {
            addTo(ent.curTurn, prev, -1);
            addTo(ent.curTurn, merged, 1);
          }
          ent.lastCall = merged;
          const ri = ent.recent.findIndex((x) => x.id === id);
          if (ri >= 0) ent.recent[ri] = { id, ...merged };
          else if (merged.ts >= cut48) ent.recent.push({ id, ...merged });
        } else {
          const item = { ...ev, turnId: ent.curTurnSeq || 0 };
          ent.byId.set(id, item);
          addTo(ent.total, item, 1);
          addTo(ent.curTurn, item, 1);
          ent.lastCall = item;
          if (item.ts >= cut48) ent.recent.push({ id, ...item });
        }
        if (ev.ts > ent.ts) ent.ts = ev.ts;
      };

      const startTurn = () => {
        if (ent.curTurn.calls > 0) ent.prevTurn = ent.curTurn;
        ent.curTurnSeq = (ent.curTurnSeq || 0) + 1;
        ent.curTurn = zeroBucket();
        ent.sawBoundary = true;
      };

      const handleLine = (line) => {
        if (!line) return;
        const clean = kind === 'claude' && line.length > 8192 ? withoutImages(Buffer.from(line, 'utf8')).toString('utf8') : line;
        if (kind === 'claude') {
          const isAsst = clean.includes('"type":"assistant"') || clean.includes('"type": "assistant"');
          const isUser = clean.includes('"type":"user"') || clean.includes('"type": "user"');
          if (!isAsst && !isUser) return;
          if (isAsst && !clean.includes('"usage"')) return;
          let rec;
          try { rec = JSON.parse(clean); } catch { return; }
          if (!rec || typeof rec !== 'object') return;
          if (rec.type === 'user') {
            const c = rec.message && rec.message.content;
            const isToolRes = Array.isArray(c) && c.some((x) => x && x.type === 'tool_result');
            if (!rec.isMeta && !isToolRes) startTurn();
            return;
          }
          if (rec.type === 'assistant' && rec.message && isObj(rec.message.usage)) {
            const m = rec.message;
            if (rec.isApiErrorMessage === true || m.model === '<synthetic>') return;
            const u = m.usage;
            const model = str(m.model) || ent.curModel || '';
            if (model) ent.curModel = model;
            if (typeof rec.effort === 'string') ent.curEffort = rec.effort;
            const id = str(m.id) || `row:${ent.byId.size}`;
            const p = priceFor(model);
            recordUsage(id, {
              i: int(u.input_tokens),
              o: int(u.output_tokens),
              r: int(u.cache_read_input_tokens),
              w: int(u.cache_creation_input_tokens),
              t: int(u.output_tokens_details && u.output_tokens_details.thinking_tokens),
              cost: p ? costOf(model, u) : 0,
              priced: p !== null,
              ts: parseISO(rec.timestamp) || 0,
            });
          }
        } else if (kind === 'agy') {
          if (!clean.includes('PLANNER_RESPONSE') && !clean.includes('USER_INPUT')) return;
          let rec;
          try { rec = JSON.parse(clean); } catch { return; }
          if (!rec) return;
          if (rec.type === 'USER_INPUT') { startTurn(); return; }
          if (rec.type === 'PLANNER_RESPONSE') {
            const i = int(rec.input_tokens);
            const o = int(rec.output_tokens);
            const r = int(rec.cache_read_tokens);
            if (!(i + o + r > 0)) return;
            const model = str(rec.model) || ent.curModel || '';
            if (model) ent.curModel = model;
            const p = model ? priceFor(model) : null;
            const id = `${rec.step_index ?? ent.byId.size}`;
            recordUsage(id, {
              i, o, r, w: 0, t: 0,
              cost: p ? costOf(model, { input_tokens: i, output_tokens: o, cache_read_input_tokens: r }) : 0,
              priced: p !== null,
              ts: parseISO(rec.created_at || rec.timestamp) || 0,
            });
          }
        } else if (kind === 'codex') {
          if (!clean.includes('token_usage_record') && !clean.includes('token_count') && !clean.includes('turn_context') && !clean.includes('task_started') && !clean.includes('user_message') && !clean.includes('UserMessage')) return;
          let rec;
          try { rec = JSON.parse(clean); } catch { return; }
          const pl = rec && rec.payload;
          if (!pl) return;
          if (rec.type === 'turn_context' && typeof pl.model === 'string') { ent.curModel = pl.model; return; }
          if (rec.type === 'event_msg' && (pl.type === 'task_started' || pl.type === 'user_message' || (pl.type === 'item_completed' && pl.item && pl.item.type === 'UserMessage'))) { startTurn(); return; }
          if (rec.type === 'token_usage_record' && pl.usage) {
            if (ent.codexSource && ent.codexSource !== 'usage_record') return;
            ent.codexSource = 'usage_record';
            const u = pl.usage;
            const r = int(u.cached_input_tokens);
            const i = Math.max(0, int(u.input_tokens) - r);
            const o = int(u.output_tokens);
            const w = int(u.cache_write_input_tokens);
            const t = int(u.reasoning_output_tokens);
            const id = str(pl.response_id) || `tu:${ent.byId.size}`;
            recordUsage(id, { i, o, r, w, t, cost: 0, priced: false, ts: parseISO(rec.timestamp) || 0 });
            return;
          }
          if (rec.type === 'event_msg' && pl.type === 'token_count' && pl.info && pl.info.last_token_usage) {
            if (ent.codexSource && ent.codexSource !== 'token_count') return;
            ent.codexSource = 'token_count';
            const tu = pl.info.total_token_usage || {};
            const sig = `${tu.input_tokens || 0}:${tu.output_tokens || 0}:${tu.cached_input_tokens || 0}`;
            if (sig === ent.lastCodexSig) return;
            ent.lastCodexSig = sig;
            const u = pl.info.last_token_usage;
            const r = int(u.cached_input_tokens);
            const i = Math.max(0, int(u.input_tokens) - r);
            const o = int(u.output_tokens);
            const w = int(u.cache_write_input_tokens);
            const t = int(u.reasoning_output_tokens);
            if (!(i + o + r + w > 0)) return;
            recordUsage(`tc:${sig}`, { i, o, r, w, t, cost: 0, priced: false, ts: parseISO(rec.timestamp) || 0 });
          }
        } else if (kind === 'cursor') {
          if (!clean.includes('"stop"') && !clean.includes('beforeSubmitPrompt')) return;
          let rec;
          try { rec = JSON.parse(clean); } catch { return; }
          if (!rec) return;
          if (rec.e === 'beforeSubmitPrompt') { startTurn(); return; }
          const p = isObj(rec.p) ? rec.p : null;
          if (rec.e === 'stop' && p && (p.input_tokens || p.output_tokens)) {
            if (typeof p.model === 'string' && p.model && p.model !== 'unknown') {
              ent.curModel = p.model === 'default' ? 'auto' : p.model;
            }
            const r = int(p.cache_read_tokens);
            const w = int(p.cache_write_tokens);
            const i = Math.max(0, int(p.input_tokens) - r - w);
            const o = int(p.output_tokens);
            const id = str(p.generation_id) || `cur:${ent.byId.size}`;
            const ts = typeof rec.t === 'number' && rec.t > 0 ? rec.t : (parseISO(rec.ts || rec.timestamp) || 0);
            recordUsage(id, { i, o, r, w, t: 0, cost: 0, priced: false, ts });
          }
        }
      };

      if (st.size > ent.off) {
        const fh = await fsp.open(fp, 'r').catch(() => null);
        if (fh) {
          try {
            const CHUNK = 4 << 20;
            const buf = Buffer.alloc(Math.min(CHUNK, st.size - ent.off));
            let pos = ent.off;
            const decoder = ent.decoder || (ent.decoder = new StringDecoder('utf8'));
            while (pos < st.size) {
              const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
              if (bytesRead <= 0) break;
              pos += bytesRead;
              const strChunk = ent.rest + decoder.write(buf.subarray(0, bytesRead));
              const lines = strChunk.split('\n');
              ent.rest = lines.pop() || '';
              for (const l of lines) handleLine(l);
              ent.off = pos;
              if (pos < st.size) await new Promise((r) => setImmediate(r));
            }
          } catch {
            cache.delete(fp);
            return null;
          } finally {
            await fh.close().catch(() => {});
          }
        }
      }
      if (ent.recent.length > 400) ent.recent = ent.recent.filter((x) => x.ts >= cut48);
      return ent;
    };

    const total = zeroBucket();
    const last24h = zeroBucket();
    let lastTurn = zeroBucket();
    let lastTurnTs = 0;
    let subagentCalls = 0;
    let mainEnt = null;
    let model = (liveS && shortModel(liveS.model)) || (liveO && liveO.model) || '';
    let effort = (liveS && liveS.effort) || (liveO && liveO.effort) || '';

    for (const f of files) {
      const ent = await parseFile(f.fp, f.kind);
      if (!ent) continue;
      if (!f.sub) {
        mainEnt = ent;
        if (!model && ent.curModel) model = isClaude ? shortModel(ent.curModel) : ent.curModel;
        if (!effort && ent.curEffort) effort = ent.curEffort;
        if (ent.curTurn && ent.curTurn.calls > 0) {
          lastTurn = { ...ent.curTurn };
          lastTurnTs = (ent.lastCall && ent.lastCall.ts) || ent.ts || 0;
        } else if (ent.prevTurn && ent.prevTurn.calls > 0) {
          lastTurn = { ...ent.prevTurn };
          lastTurnTs = (ent.lastCall && ent.lastCall.ts) || ent.ts || 0;
        } else if (ent.lastCall) {
          lastTurn = {
            in: ent.lastCall.i, out: ent.lastCall.o, cr: ent.lastCall.r, cw: ent.lastCall.w,
            thinking: ent.lastCall.t || 0, calls: 1, cost: ent.lastCall.cost || 0, pricedAny: !!ent.lastCall.priced,
          };
          lastTurnTs = ent.lastCall.ts || ent.ts || 0;
        }
      } else {
        subagentCalls += ent.total.calls;
      }
      total.in += ent.total.in;
      total.out += ent.total.out;
      total.cr += ent.total.cr;
      total.cw += ent.total.cw;
      total.thinking += ent.total.thinking;
      total.calls += ent.total.calls;
      total.cost += ent.total.cost;
      if (ent.total.pricedAny) total.pricedAny = true;
      for (const ev of ent.recent) {
        if (ev.ts >= cut24) addTo(last24h, ev, 1);
      }
    }

    let ctxUsed = (liveS && liveS.ctx) || (liveO && liveO.ctx) || 0;
    let ctxMax = (liveS && liveS.ctxMax) || (liveO && liveO.ctxMax) || 0;
    if (!ctxUsed && mainEnt && mainEnt.lastCall) {
      ctxUsed = (mainEnt.lastCall.i || 0) + (mainEnt.lastCall.r || 0) + (mainEnt.lastCall.w || 0);
    }
    if (!ctxMax && mainEnt && mainEnt.curModel) {
      const cwd = q.cwd || (liveS && liveS.cwd) || (liveO && liveO.cwd) || '';
      ctxMax = contextLimit(mainEnt.curModel, cwd, this.userSettings) || 0;
    }
    const pack = (b) => ({
      in: b.in,
      out: b.out,
      cr: b.cr,
      cw: b.cw,
      thinking: b.thinking,
      calls: b.calls,
      cost: b.pricedAny ? Number(b.cost.toFixed(6)) : null,
      priced: !!b.pricedAny,
    });

    return {
      ok: true,
      tool: isClaude ? 'Claude Code' : isAgy ? 'Antigravity' : isCodex ? 'Codex' : isCursor ? 'Cursor' : (toolRaw || 'AI'),
      model,
      effort,
      resumed: !!(q.sessionId || q.convId),
      ctx: {
        used: ctxUsed,
        max: ctxMax,
        pct: ctxMax > 0 ? Math.min(100, Number(((ctxUsed / ctxMax) * 100).toFixed(1))) : null,
      },
      total: { ...pack(total), costKind: total.pricedAny ? 'api-eq' : null },
      last24h: pack(last24h),
      lastTurn: { ...pack(lastTurn), ts: lastTurnTs },
      subagentCalls,
      updatedAt: now,
    };
  }

  async transcriptItems(sessionId, limit = 140) {
    if (!SID.test(String(sessionId || ''))) return [];
    const n = Number.isInteger(limit) && limit > 0 ? limit : 140;
    const fp = this.transcriptPath(sessionId);
    if (!fp) return [];
    const st = await fsp.stat(fp).catch(() => null);
    if (!st) return [];
    // Screenshots and big tool outputs make lines huge, so widen the tail until enough items show up.
    let items = [];
    for (let span = 2 << 20; ; span *= 2) {
      const start = Math.max(0, st.size - span);
      items = await parseTail(fp, start, st.size);
      if (items.length >= n || start === 0 || span >= 64 << 20) break;
    }
    return items.slice(-n);
  }

  // ----- boot & timers -----

  async boot() {
    const t0 = Date.now();
    this.pollRegistry();
    for (const fp of this.bootPumps.splice(0)) await this.pump(fp);
    const files = new Set(await this.collectFiles(this.day0));
    for (const S of this.sessions.values()) if (S.live) files.add(this.transcriptFor(S.cwd, S.id));
    // Oldest transcript first, so copied history is credited to the session that made it, not its fork.
    const born = new Map();
    await Promise.all([...files].map(async (fp) => {
      const st = await fsp.stat(fp).catch(() => null);
      born.set(fp, st ? st.birthtimeMs : Infinity);
    }));
    const order = [...files].sort((a, b) => (born.get(a) === born.get(b) ? 0 : born.get(a) < born.get(b) ? -1 : 1));
    for (const fp of order) {
      if (this.stopped) return;
      if (born.get(fp) !== Infinity) await this.pump(fp);
    }
    if (this.stopped) return;
    this.settleRings();
    this.booted = true;
    this.pollProcesses();
    console.log(`engine: indexed ${files.size} transcripts in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (this.initWanted) this.sendInit();
    this.scanHistory(true).catch(report);
    this.startWatch();
    this.lastScan = Date.now();
    this.refreshCodexUsage();
    this.refreshAgyUsage();
    this.refreshCursorUsage();
    for (const k of ['registry', 'recent', 'scan']) this.lastRun[k] = Date.now();
    // The watches deliver transcript and registry changes as they happen; these timers are only safety nets, and the
    // way changes arrive where a watch couldn't start or broke (then at the old server's pace).
    let psTick = 0;
    this.every(1, () => {
      const m = global.__ftermPowerMode || (global.__ftermPowerSave ? 'ps' : 'normal');
      const step = m === 'ups' ? 5 : (m === 'ps' || global.__ftermSlowPoll ? 2 : 1);
      if (step > 1 && (++psTick % step) !== 0) return;
      const w = this.watchers;
      if (this.due('registry', w.registry ? 5000 : 1000)) this.pollRegistry();
      if (this.due('recent', w.projects ? 10_000 : 2000)) this.pumpRecent();
      if (this.due('scan', w.projects ? 60_000 : 10_000)) this.scanNew();
      this.pollOthers();
      this.publishState();
    });
    let procTick = 0;
    this.every(3, () => {
      const m = global.__ftermPowerMode || (global.__ftermPowerSave ? 'ps' : 'normal');
      const step = m === 'ups' ? 5 : (m === 'ps' || global.__ftermSlowPoll ? 2 : 1);
      if (step > 1 && (++procTick % step) !== 0) return;
      if (this.sessions.size > 0 || this.checking.size > 0) this.pollProcesses();
    });
    this.every(60, () => {
      this.maybeNewDay();
      this.startWatch();
    });
    this.every(300, () => this.scanHistory(false));
    let usageTick = 0;
    this.every(60, () => {
      const m = global.__ftermPowerMode || (global.__ftermPowerSave ? 'ps' : 'normal');
      const step = m === 'ups' ? 5 : (m === 'ps' ? 2 : 1);
      if (step > 1 && (++usageTick % step) !== 0) return;
      this.refreshCodexUsage();
      this.refreshAgyUsage();
      this.refreshCursorUsage();
    });
    this.scheduleLedger();
    this.every(3600, () => this.readLedger());
  }

  // ----- the spend ledger -----

  // Reads the ledger's days soon: ten minutes into the day, so the last replies of the day before are on disk.
  scheduleLedger() {
    clearTimeout(this.ledgerTimer);
    const wait = Math.max(0, this.day0 + 10 * MIN - Date.now()) + 1000;
    this.ledgerTimer = setTimeout(() => this.readLedger(), wait);
  }

  // The days before today the ledger doesn't have yet, read from the transcripts a piece at a time (the first time all
  // of them, a few seconds' work), then frozen.
  readLedger() {
    if (this.stopped || Date.now() - this.day0 < 10 * MIN) return;
    const span = this.ledger.beginReading(this.day0);
    if (!span) return;
    const t0 = Date.now();
    this.ledger
      .scan(this.projects, span.from, span.to)
      .catch((e) => {
        report(e);
        return {};
      })
      .then((days) => {
        this.ledger.freeze(days, span.to);
        console.log(`engine: spend ledger read ${Object.keys(days).length} days in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      });
  }

  /** For the dashboard's spend panel: the last 7 or 30 days, 12 weeks or 12 months by project, today live. */
  spendHistory(range) {
    return this.ledger.summary(typeof range === 'string' ? range : '30d', this.day0, this.G.byProject);
  }

  // Read Codex's current account snapshot through the same local app-server protocol used by its own clients.
  // The subprocess is isolated from the running chat and uses the user's existing Codex login. Only while a Codex runs:
  // here each read starts cmd.exe, Node and Codex itself, every minute, on a PC that may not even have Codex; in between
  // the last one read shows, with its time (the page drops a window's number once its reset has passed). No --stdio:
  // stdio is the default, and older Codex (0.104) refuses the flag and exits.
  refreshCodexUsage() {
    if (this.codexUsagePending || this.stopped || !this.codexRunning()) return;
    if (this.shouldRefreshUsage && !this.shouldRefreshUsage()) return;
    const now = Date.now();
    if (now - this.codexUsageAt < 180_000) return;
    const child = spawnHidden('codex', ['app-server'], ['pipe', 'pipe', 'ignore']);
    if (!child) return;
    this.codexUsageAt = now;
    this.codexUsagePending = true;
    // Without codex installed the shell exits at once and a write to it fails later (EPIPE); unheard, that error
    // would take the whole app down.
    child.stdin.on('error', () => {});
    let buffer = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      this.codexUsagePending = false;
      if (value) {
        this.codexUsage = value;
        saveLimits(this.limitsDir, 'codex', value);
        this.stateDirty = true;
        this.publishState();
      }
      // With shell on Windows, kill() only ends cmd.exe; the closed stdin is what ends codex itself.
      try { child.stdin.end(); } catch {}
      if (!child.killed) child.kill();
    };
    const send = (message) => {
      try { child.stdin.write(`${JSON.stringify(message)}\n`); return true; }
      catch { return false; }
    };
    const normalize = (result) => {
      const snapshot = result && (result.rateLimits || result.rate_limits);
      if (!snapshot) return null;
      const window = (name) => {
        const w = snapshot[name];
        if (!w || !Number.isFinite(Number(w.usedPercent ?? w.used_percent ?? w.used_percentage))) return null;
        const reset = Number(w.resetsAt ?? w.resets_at) || 0;
        return { pct: Number(w.usedPercent ?? w.used_percent ?? w.used_percentage),
          resetsAt: reset > 0 && reset < 1e12 ? reset * 1000 : reset,
          windowMinutes: Number(w.windowDurationMins ?? w.window_duration_mins ?? w.window_minutes) || 0 };
      };
      const primary = window('primary'), secondary = window('secondary');
      if (!primary && !secondary) return null;
      return { fiveHour: primary, week: secondary, at: Date.now(),
        plan: snapshot.planType || snapshot.plan_type || '', source: 'Codex' };
    };
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error || !send({ method: 'initialized', params: {} }) ||
              !send({ method: 'account/rateLimits/read', id: 2 })) finish(null);
        } else if (message.id === 2) {
          finish(message.error ? null : normalize(message.result));
        }
      }
    });
    child.on('error', () => finish(null));
    child.on('exit', () => { if (!settled) finish(null); });
    const timeout = setTimeout(() => finish(null), 20_000);
    if (!send({ method: 'initialize', id: 1,
      params: { clientInfo: { name: 'atalay-terminal', version: '0.17.0' } } })) finish(null);
  }

  codexRunning() {
    for (const O of this.others.values()) if (O.tool === 'Codex' && O.endedAt === 0) return true;
    return false;
  }

  // Antigravity's limits, the same way: only while an Antigravity chat runs, each read a run of its CLI (~3 s), which
  // runaways.js knows for no chat of the user's.
  refreshAgyUsage() {
    if (this.agyUsagePending || this.stopped || !this.agyRunning()) return;
    if (this.shouldRefreshUsage && !this.shouldRefreshUsage()) return;
    const now = Date.now();
    if (now - this.agyUsageAt < 180_000) return;
    // Not while an Antigravity turn works: each `agy -p /usage` writes the conversation's summary back as idle.
    for (const O of this.others.values()) if (O.tool === 'Antigravity' && O.endedAt === 0 && O.turnOpen === true) return;
    const child = spawnHidden('agy', ['-p', '/usage', '--output-format', 'json', '--log-file', 'NUL'], ['ignore', 'pipe', 'ignore']);
    if (!child) return;
    this.agyUsageAt = now;
    this.agyUsagePending = true;
    let out = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      this.agyUsagePending = false;
      const value = parseAgyUsage(out);
      if (!value) return;
      this.agyUsage = value;
      saveLimits(this.limitsDir, 'antigravity', { ...value, model: this.agyModel });
      this.stateDirty = true;
      this.publishState();
    };
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    child.on('error', finish);
    child.on('close', finish);
    const timeout = setTimeout(() => {
      try { child.kill(); } catch {}
      finish();
    }, 20_000);
  }

  agyRunning() {
    for (const O of this.others.values()) if (O.tool === 'Antigravity' && O.endedAt === 0) return true;
    return false;
  }

  // Cursor's usage limit, from its server (cursorusage.js, the Mac's refreshCursorUsage): every 5 minutes while a Cursor
  // runs, every 30 otherwise; only with a login (its auth.json), and after a failure not before its wait is over. No login
  // or a refusal clears it.
  refreshCursorUsage() {
    const now = Date.now();
    if (this.cursorUsagePending || this.stopped || now < this.cursorUsageNext) return;
    const running = this.cursorRunning();
    this.cursorUsagePending = true;
    Promise.resolve()
      .then(() => this.readCursorUsage({ cursorDir: this.cursorDir }))
      .catch(() => ({ kind: 'retry', after: 600 }))
      .then((outcome) => {
        this.cursorUsagePending = false;
        if (this.stopped) return;
        this.cursorUsageRetry = !(outcome && (outcome.kind === 'value' || outcome.kind === 'none'));
        if (outcome && outcome.kind === 'value') {
          this.cursorUsage = outcome.value;
          saveLimits(this.limitsDir, 'cursor', outcome.value);
          this.cursorUsageNext = Date.now() + (running ? 300_000 : 1_800_000);
        } else if (outcome && outcome.kind === 'none') {
          this.cursorUsage = null;
          try {
            fs.rmSync(path.join(this.limitsDir, 'limits-cursor.json'), { force: true });
          } catch {}
          this.cursorUsageNext = Date.now() + 1_800_000;
        } else {
          this.cursorUsageNext = Date.now() + (Number(outcome && outcome.after) || 600) * 1000;
        }
        this.stateDirty = true;
        this.publishState();
      });
  }

  cursorRunning() {
    for (const O of this.others.values()) if (O.tool === 'Cursor' && O.endedAt === 0) return true;
    return false;
  }

  // Cursor's hook program wrote an event, or Cursor its transcript: each running Cursor's turn, calls and subagents are
  // read again at once, once per 50 ms at most (the Mac's cursorChanged).
  cursorEventsChanged() {
    if (this.cursorTimer || this.stopped || !this.cursorRunning()) return;
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = null;
      if (this.stopped) return;
      try {
        const now = Date.now();
        for (const O of this.others.values()) {
          if (O.tool !== 'Cursor' || O.endedAt !== 0) continue;
          this.readCursorEvents(O);
          const shown = this.otherStatus(O, now).status;
          if (shown !== O.shown) {
            O.shown = shown;
            O.statusSince = now;
            this.stateDirty = true;
          }
        }
        this.publishState();
      } catch (e) {
        report(e);
      }
    }, 400);
  }

  // Codex's approval requests still waiting for the user: its hook's, less those its own log says were answered.
  refreshCodexWaits() {
    const waits = this.codexHooks.waiting();
    for (const [session, wait] of waits) {
      if (!this.codexHooks.answered(session, wait.since)) continue;
      waits.delete(session);
      this.codexHooks.drop(session, wait.since);
    }
    const key = (m) => JSON.stringify([...m].map(([s, w]) => [s, w.since, w.command]));
    if (key(waits) !== key(this.codexWaits)) this.stateDirty = true;
    this.codexWaits = waits;
  }

  // A Codex asked for an approval, or its answer came: its planet waits, or works again, now.
  codexWaitChanged() {
    if (this.codexWaitTimer || this.stopped) return;
    this.codexWaitTimer = setTimeout(() => {
      this.codexWaitTimer = null;
      if (this.stopped) return;
      try {
        this.refreshCodexWaits();
        const now = Date.now();
        for (const O of this.others.values()) {
          if (O.tool !== 'Codex' || O.endedAt !== 0) continue;
          const shown = this.otherStatus(O, now).status;
          if (shown !== O.shown) {
            O.shown = shown;
            O.statusSince = now;
            this.stateDirty = true;
          }
        }
        this.publishState();
      } catch (e) {
        report(e);
      }
    }, 400);
  }

  every(seconds, fn) {
    this.timers.push(setInterval(() => {
      if (this.stopped) return;
      try {
        const r = fn();
        if (r && typeof r.catch === 'function') r.catch(report);
      } catch (e) {
        report(e);
      }
    }, seconds * 1000));
  }

  due(name, ms) {
    const now = Date.now();
    if (now - (this.lastRun[name] || 0) < ms) return false;
    this.lastRun[name] = now;
    return true;
  }

  pumpRecent() {
    const now = Date.now();
    for (const c of this.cursors.values()) {
      if (now - (this.sessions.get(c.sid ?? '')?.lastTs ?? 0) < 30 * MIN) this.pumpSoon(c.path);
    }
  }

  async scanNew() {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const since = this.lastScan - 5000;
      this.lastScan = Date.now();
      for (const fp of await this.collectFiles(since)) this.pumpSoon(fp);
    } finally {
      this.scanning = false;
    }
  }

  // Starts the watches that aren't running (the folders may not exist yet on a new install).
  startWatch() {
    if (this.stopped) return;
    const watch = (key, dir, opts, onChange) => {
      if (this.watchers[key]) return;
      try {
        const w = fs.watch(dir, opts, onChange);
        w.on('error', () => {
          try {
            w.close();
          } catch {}
          if (this.watchers[key] === w) this.watchers[key] = null;
        });
        this.watchers[key] = w;
      } catch {}
    };
    watch('projects', this.projects, { recursive: true }, (_event, name) => {
      if (!name || !String(name).endsWith('.jsonl')) return;
      const fp = path.join(this.projects, String(name));
      // A transcript the engine wasn't reading: a new chat, or an old one resumed, for the chats list.
      if (!this.cursors.has(this.cursorKey(fp))) this.historySoon();
      this.pumpSoon(fp);
    });
    const codexSessions = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions');
    let codexWatchTimer = null;
    let codexWatchPending = new Set();
    watch('codex', codexSessions, { recursive: true }, (_event, name) => {
      if (!name || !String(name).endsWith('.jsonl') || this.stopped) return;
      codexWatchPending.add(String(name));
      if (codexWatchTimer) return;
      codexWatchTimer = setTimeout(() => {
        codexWatchTimer = null;
        if (this.stopped) return;
        const names = [...codexWatchPending];
        codexWatchPending.clear();
        try {
          const now = Date.now();
          for (const nm of names) {
            const file = path.join(codexSessions, nm);
            const unclaimed = ![...this.others.values()].some((x) => x.log && path.resolve(x.log).toLowerCase() === path.resolve(file).toLowerCase());
            const conv = codexSession(file);
            if (conv && !this.history.has(conv) && !this.codexAsked.has(conv)) {
              this.codexAsked.add(conv);
              this.historySoon();
            }
            if (unclaimed) {
              for (const O of this.others.values()) if (O.tool === 'Codex' && O.endedAt === 0 && O.cwd && !O.log && now - (O.logChecked || 0) > 1000) O.logChecked = 0;
            }
          }
          for (const O of this.others.values()) if (O.tool === 'Codex' && O.endedAt === 0 && O.cwd) {
            this.readCodexLog(O, O.cwd, O.firstTs, now);
            const shown = this.otherStatus(O, now).status;
            if (shown !== O.shown) { O.shown = shown; O.statusSince = now; this.stateDirty = true; }
          }
          this.publishState();
        } catch (e) { report(e); }
      }, 200);
    });
    watch('registry', this.registry, {}, () => this.registryChanged());
    // Another Claude account's folder: its registry (its chats come and go); the rest of it, the history included, is the
    // default account's by links.
    if (this.accounts && fs.existsSync(this.accounts.root)) {
      watch('accounts', this.accounts.root, { recursive: true }, (_event, name) => {
        if (/(^|[\\/])sessions([\\/]|$)/.test(String(name || ''))) this.registryChanged();
      });
    }
    // Codex's approval requests (codexhooks.js), the moment its hook writes or drops one, and its own log, where the
    // user's answer to one lands.
    watch('codexWaiting', this.codexHooks.dir, {}, () => this.codexWaitChanged());
    watch('codexHome', path.dirname(this.codexHooks.logDatabase), {}, (_event, name) => {
      if (this.codexWaits.size && String(name || '').startsWith(path.basename(this.codexHooks.logDatabase))) this.codexWaitChanged();
    });
    watch('agy', path.join(HOME, '.gemini', 'antigravity-cli'), { recursive: true }, (_event, name) => {
      const s = String(name || '');
      if (s && !s.includes('conversation_summaries.db') && !s.endsWith('transcript.jsonl') && !s.includes('cli-') && !s.includes('.db')) return;
      this.agyChanged();
      if (!s || s.includes('conversation_summaries.db') || s.endsWith('transcript.jsonl')) this.historySoon();
    });
    // Cursor's hooks events (cursorhooks.js), the moment its hook program writes them; its own transcripts, where its web
    // calls are (no hook fires for them); its saved chats (a new one, a title it gave), for the chats list.
    watch('cursorEvents', this.cursorHooks.dir, {}, () => this.cursorEventsChanged());
    watch('cursorProjects', path.join(this.cursorDir, 'projects'), { recursive: true }, (_event, name) => {
      if (String(name || '').endsWith('.jsonl')) this.cursorEventsChanged();
    });
    watch('cursorChats', path.join(this.cursorDir, 'chats'), { recursive: true }, () => this.historySoon());
  }

  agyChanged() {
    if (this.agyTimer || this.stopped) return;
    this.agyTimer = setTimeout(() => {
      this.agyTimer = null;
      if (this.stopped) return;
      try {
        const now = Date.now();
        const agyList = [...this.others.values()].filter((O) => O.tool === 'Antigravity' && O.endedAt === 0 && O.cwd).sort((a, b) => a.firstTs - b.firstTs);
        for (const O of agyList) {
          this.readAntigravity(O, O.cwd, now);
          const shown = this.otherStatus(O, now).status;
          if (shown !== O.shown) {
            O.shown = shown;
            O.statusSince = now;
            this.stateDirty = true;
          }
        }
        this.publishState();
      } catch (e) {
        report(e);
      }
    }, 400);
  }

  registryChanged() {
    if (this.regTimer || this.stopped) return;
    this.regTimer = setTimeout(() => {
      this.regTimer = null;
      if (this.stopped) return;
      try {
        this.pollRegistry();
        this.publishState();
      } catch (e) {
        report(e);
      }
    }, 400);
  }

  // ----- the chats list (the Mac's scanHistory) -----

  // A new transcript: the list scans again a little later, once its first records (cwd, prompt) are written.
  historySoon() {
    if (this.historyTimer || this.stopped) return;
    this.historyTimer = setTimeout(() => {
      this.historyTimer = null;
      this.scanHistory(false).catch(report);
    }, 8000);
  }

  // Every saved conversation (a transcript right under a project's folder), read again only when it changed. The list
  // gets the ones with a folder and a title or prompt, newest first. A scan asked for while one runs follows it.
  async scanHistory(force) {
    if (this.historyBusy) {
      this.historyAgain = true;
      return;
    }
    this.historyBusy = true;
    try {
      do {
        this.historyAgain = false;
        let changed = force;
        force = false;
        const present = new Set();
        let dirs = [];
        try {
          dirs = await fsp.readdir(this.projects, { withFileTypes: true });
        } catch {}
        for (const d of dirs) {
          if (this.stopped) return;
          if (!d.isDirectory()) continue;
          const dir = path.join(this.projects, d.name);
          let names = [];
          try {
            names = await fsp.readdir(dir);
          } catch {
            continue;
          }
          for (const n of names) {
            if (!n.endsWith('.jsonl')) continue;
            const sid = n.slice(0, -6);
            present.add(sid);
            const fp = path.join(dir, n);
            const st = await fsp.stat(fp).catch(() => null);
            if (!st) continue;
            const old = this.history.get(sid);
            if (old && old.mtime === st.mtimeMs && old.size === st.size) continue;
            const item = { id: sid, path: fp, cwd: '', mtime: st.mtimeMs, size: st.size, title: '', lastPrompt: '' };
            // Unreadable for a moment (Claude writing it): kept as it was, and read again next time.
            if (!(await readChat(item))) continue;
            this.history.set(sid, item);
            changed = true;
          }
        }
        for (const sid of this.history.keys()) {
          // Claude's only: Antigravity's and Codex's are looked after below.
          if (present.has(sid) || (this.history.get(sid)?.tool || 'claude') !== 'claude') continue;
          this.history.delete(sid);
          changed = true;
        }
        changed = this.scanAgyHistory(present) || changed;
        // And Codex's, and Cursor's.
        changed = this.scanCodexHistory() || changed;
        changed = this.scanCursorHistory() || changed;
        if (changed && !this.stopped) {
          // `path`: its transcript (Codex's: its log), which deleting a chat from the list goes by (chattrash.js).
          const items = [...this.history.values()]
            .filter((i) => i.cwd && (i.title || i.lastPrompt))
            .sort((a, b) => b.mtime - a.mtime)
            // `custom`: its title is Claude's own /rename (chatlist.js weighs it against a name typed in the list).
            .map(({ id, path: file, cwd, mtime, size, title, lastPrompt, tool, custom }) => ({ id, path: file, cwd, mtime, size, title, lastPrompt, tool: tool || 'claude', custom: custom === true }));
          this.call('onHistory', items);
        }
      } while (this.historyAgain && !this.stopped);
    } finally {
      this.historyBusy = false;
    }
  }

  scanAgyHistory(present) {
    const agyRoot = path.join(HOME, '.gemini', 'antigravity-cli');
    const db = agyOpen(path.join(agyRoot, 'conversation_summaries.db'));
    if (!db) return false;
    let changed = false;
    try {
      const { fileURLToPath } = require('url');
      const lastByConv = new Map();
      try {
        const last = JSON.parse(fs.readFileSync(path.join(agyRoot, 'cache', 'last_conversations.json'), 'utf8'));
        for (const [dir, cid] of Object.entries(last && typeof last === 'object' ? last : {})) {
          if (typeof cid === 'string' && dir) lastByConv.set(cid, dir);
        }
      } catch {}
      let rows = [];
      for (const where of [
        "nesting_depth = 0 AND IFNULL(app_data_dir, '') != 'antigravity' AND IFNULL(parent_conversation_id, '') = '' AND IFNULL(agent_name, '') = ''",
        "nesting_depth = 0 AND IFNULL(parent_conversation_id, '') = '' AND IFNULL(agent_name, '') = ''",
        "nesting_depth = 0 AND IFNULL(app_data_dir, '') != 'antigravity'",
        'nesting_depth = 0',
      ]) {
        try {
          rows = db.prepare(`SELECT conversation_id, title, preview, last_modified_time, workspace_uris FROM conversation_summaries WHERE ${where} ORDER BY last_modified_time DESC LIMIT 200`).all();
          break;
        } catch {}
      }
      for (const r of rows) {
        const id = r.conversation_id;
        if (!id) continue;
        present.add(id);
        let cwd = '';
        try {
          const uris = JSON.parse(r.workspace_uris || '[]');
          if (Array.isArray(uris) && uris[0]) cwd = fileURLToPath(uris[0]);
        } catch {}
        if (!cwd && lastByConv.has(id)) cwd = lastByConv.get(id);
        if (!cwd) continue;
        cwd = path.resolve(cwd);
        const tPath = path.join(agyRoot, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
        let st = null;
        try {
          st = fs.statSync(tPath);
        } catch {
          try {
            st = fs.statSync(path.join(agyRoot, 'conversations', `${id}.db`));
          } catch {}
        }
        // Listed with nothing of it on disk any more (deleted from the chats list, chattrash.js): it wouldn't open.
        if (!st) {
          present.delete(id);
          continue;
        }
        const size = st ? st.size : 0;
        const mtime = Math.max(parseISO(r.last_modified_time) || 0, st ? st.mtimeMs : 0);
        const old = this.history.get(id);
        // A rename (/rename) may not move the times: the title is compared too.
        if (old && old.mtime === mtime && old.size === size && old.title === clip(redact(r.title || ''), 90)) continue;
        let lastPrompt = clip(redact(r.preview || ''), 160);
        try {
          if (fs.existsSync(tPath)) {
            const tst = fs.statSync(tPath);
            if (tst.size > 0) {
              const readBytes = Math.min(tst.size, 65_536);
              const buf = Buffer.alloc(readBytes);
              const fd = fs.openSync(tPath, 'r');
              try {
                fs.readSync(fd, buf, 0, readBytes, tst.size - readBytes);
              } finally {
                fs.closeSync(fd);
              }
              const lines = buf.toString('utf8').split('\n');
              for (let i = lines.length - 1; i >= 0; i--) {
                if (!lines[i].includes('"USER_INPUT"')) continue;
                try {
                  const rec = JSON.parse(lines[i]);
                  if (rec && rec.type === 'USER_INPUT') {
                    const q = agyRequest(rec.content);
                    if (q) {
                      lastPrompt = clip(redact(q), 160);
                      break;
                    }
                  }
                } catch {}
              }
            }
          }
        } catch {}
        this.history.set(id, { id, path: tPath, cwd, mtime, size, title: clip(redact(r.title || ''), 90), lastPrompt, tool: 'antigravity' });
        changed = true;
      }
      for (const [sid, item] of this.history.entries()) {
        if (item.tool === 'antigravity' && !present.has(sid)) {
          this.history.delete(sid);
          changed = true;
        }
      }
    } finally {
      agyClose(db);
    }
    return changed;
  }

  // Codex's saved conversations, from its own state database (CODEX_HOME\state_<n>.sqlite, as `codex resume` lists
  // them), into the same list: the ones begun in a terminal (its TUI), not its desktop app's or `codex exec`'s, nor those
  // it archived, each with its log still on disk. A running one shows as this conversation too (otherConv). True when
  // anything changed.
  scanCodexHistory() {
    const home = process.env.CODEX_HOME || path.join(HOME, '.codex');
    const present = new Set();
    let changed = false;
    const prune = () => {
      for (const [sid, item] of this.history) {
        if (item.tool !== 'codex' || present.has(sid)) continue;
        this.history.delete(sid);
        changed = true;
      }
      return changed;
    };
    // The newest schema's database (state_5.sqlite today). One that can't be read just now keeps the list as it was.
    let newest = null;
    try {
      for (const name of fs.readdirSync(home)) {
        const m = /^state_(\d+)\.sqlite$/.exec(name);
        if (m && (!newest || Number(m[1]) > newest.v)) newest = { v: Number(m[1]), name };
      }
    } catch {}
    if (!newest) return prune();
    const db = agyOpen(path.join(home, newest.name));
    if (!db) return false;
    try {
      const cols = new Set(db.prepare("SELECT name FROM pragma_table_info('threads')").all().map((r) => r.name));
      if (!['id', 'rollout_path', 'cwd', 'source'].every((c) => cols.has(c))) return prune();
      const text = (name) => (cols.has(name) ? `IFNULL(${name}, '')` : "''");
      const number = (name) => (cols.has(name) ? `IFNULL(${name}, 0)` : '0');
      // Its TUI: "cli" before, and since it runs on Codex's app server, that server's source with the TUI as originator.
      const terminal = cols.has('originator') ? "(source = 'cli' OR originator = 'codex-tui')" : "source = 'cli'";
      const rows = db.prepare(
        `SELECT id, rollout_path AS log, cwd, ${text('name')} AS name, ${text('title')} AS title, ${text('first_user_message')} AS first, ` +
        `${text('preview')} AS preview, ${number('updated_at_ms')} AS at FROM threads ` +
        `WHERE ${number('archived')} = 0 AND ${terminal} ORDER BY ${number('updated_at_ms')} DESC LIMIT 300`,
      ).all();
      for (const r of rows) {
        const id = String(r.id || ''), file = plainPath(r.log);
        if (!isCodexLogIn(home, file, id)) continue;
        let st;
        try {
          st = fs.statSync(file);
        } catch {
          continue;
        }
        const cwd = plainPath(r.cwd);
        if (!cwd) continue;
        present.add(id);
        const mtime = Math.max(Number(r.at) || 0, st.mtimeMs);
        const old = this.history.get(id);
        const title = [r.name, r.title, r.first].find((s) => typeof s === 'string' && s) || '';
        // Codex's /rename sets `name` without moving the times: the title is compared too.
        if (old && old.mtime === mtime && old.size === st.size && old.title === clip(redact(title), 90)) continue;
        const prompt = (typeof r.preview === 'string' && r.preview) || (typeof r.first === 'string' ? r.first : '');
        this.history.set(id, {
          id, path: file, cwd: path.resolve(cwd), mtime, size: st.size, title: clip(redact(title), 90), lastPrompt: clip(redact(prompt), 160), tool: 'codex',
        });
        changed = true;
      }
    } catch {
      return changed;
    } finally {
      agyClose(db);
    }
    return prune();
  }

  // Cursor's saved chats, from the meta.json it keeps of each (chats\<key of the folder>\<chat id>\, the Mac's
  // scanCursorHistory): the folder, the title it gave (after the first turn), the last change; the first line of the
  // chat's transcript is its prompt. Not its subagents' chats, nor one nothing was said in. `path` is its meta.json, which
  // deleting it from the list goes by (chattrash.js). True when anything changed.
  scanCursorHistory() {
    const root = path.join(this.cursorDir, 'chats'), present = new Set();
    let changed = false;
    let keys = [];
    try {
      keys = fs.readdirSync(root);
    } catch {}
    for (const key of keys) {
      let ids = [];
      try {
        ids = fs.readdirSync(path.join(root, key));
      } catch {
        continue;
      }
      for (const id of ids) {
        if (!SID.test(id)) continue;
        const file = path.join(root, key, id, 'meta.json');
        let st;
        try {
          st = fs.statSync(file);
        } catch {
          continue;
        }
        const old = this.history.get(id);
        if (old && old.tool === 'cursor' && old.fileMtime === st.mtimeMs && old.size === st.size) {
          present.add(id);
          continue;
        }
        let j;
        try {
          j = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch {
          continue;
        }
        if (!isObj(j) || j.hasConversation !== true || j.isSubagent === true || typeof j.cwd !== 'string' || !j.cwd) continue;
        present.add(id);
        const cwd = path.resolve(j.cwd);
        const mtime = Math.max(int(j.updatedAtMs), st.mtimeMs);
        if (old && old.mtime === mtime) {
          old.fileMtime = st.mtimeMs;
          continue;
        }
        let title = String(str(j.title) || '').trim(), prompt = '';
        const transcript = path.join(this.cursorDir, 'projects', cursorProjectSlug(cwd), 'agent-transcripts', id, `${id}.jsonl`);
        try {
          const fd = fs.openSync(transcript, 'r');
          const buf = Buffer.alloc(16_384);
          let n = 0;
          try {
            n = fs.readSync(fd, buf, 0, buf.length, 0);
          } finally {
            fs.closeSync(fd);
          }
          const line = buf.subarray(0, n).toString('utf8').split('\n')[0];
          const rec = JSON.parse(line);
          const content = isObj(rec) && isObj(rec.message) && Array.isArray(rec.message.content) ? rec.message.content : [];
          const text = content.map((c) => isObj(c) && str(c.text)).find(Boolean);
          if (text) {
            const q = /<user_query>([\s\S]*?)<\/user_query>/.exec(text);
            prompt = (q ? q[1] : text).trim();
          }
        } catch {}
        if (!title) title = prompt;
        this.history.set(id, { id, path: file, cwd, mtime, fileMtime: st.mtimeMs, size: st.size, title: clip(redact(title), 90), lastPrompt: clip(redact(prompt), 160), tool: 'cursor' });
        changed = true;
      }
    }
    for (const [sid, item] of this.history) {
      if (item.tool !== 'cursor' || present.has(sid)) continue;
      this.history.delete(sid);
      changed = true;
    }
    return changed;
  }

  maybeNewDay() {
    const d = dayStart();
    if (d === this.day0) return;
    // The day that ended stays in the spend panel's history as counted, until its transcripts are read.
    this.ledger.holdProvisional(this.G.byProject, this.day0);
    this.day0 = d;
    this.G = freshGlobals();
    this.scheduleLedger();
    this.seenMsg.clear();
    this.seenMsgOut.clear();
    this.recOwner.clear();
    for (const S of this.sessions.values()) S.resetCounters();
    for (const A of this.agents.values()) A.resetCounters();
    this.otherSeen.clear();
    this.otherCalls.clear();
    this.otherChatsToday.clear();
    this.otherAgentsToday.clear();
    if (this.agentHints) this.agentHints.clear();
    if (this.externalBashAgent) this.externalBashAgent.clear();
    if (this.codexAsked) this.codexAsked.clear();
    if (typeof compactCache !== 'undefined' && compactCache) compactCache.clear();
    for (const O of this.others.values()) resetOther(O);
  }

  // ----- lookup helpers -----

  session(sid) {
    let S = this.sessions.get(sid);
    if (!S) this.sessions.set(sid, (S = new Session(sid)));
    return S;
  }

  agent(sid, aid) {
    const key = `${sid}:${aid}`;
    let A = this.agents.get(key);
    if (!A) {
      this.agents.set(key, (A = new SubAgent(sid, aid)));
      const t = this.earlyEnds.get(key);
      if (t !== undefined) {
        this.earlyEnds.delete(key);
        A.end(t);
      }
    }
    return A;
  }

  agentsBySession() {
    const m = new Map();
    for (const A of this.agents.values()) {
      if (!m.has(A.sid)) m.set(A.sid, []);
      m.get(A.sid).push(A);
    }
    return m;
  }

  minute(ts) {
    const k = Math.floor(ts / MIN);
    let m = this.G.minutes.get(k);
    if (!m) this.G.minutes.set(k, (m = { tools: 0, tok: 0, cost: 0, cats: {} }));
    return m;
  }

  ev(k, ts, S, A, extra = {}) {
    const e = { ...extra, k, t: ts, s: S.id };
    if (A) e.a = A.id;
    return e;
  }

  emit(e, today) {
    if (!today) return;
    const k = e.k;
    if (k === 'result') {
      const entry = this.logIndex.get(e.id);
      if (entry) {
        entry.ok = e.ok;
        if (e.d !== undefined) entry.d = e.d;
        entry.m = e.m;
      }
    } else if (LOGGED.has(k)) {
      // The log keeps its own copy: a result fills in the logged call, not the event still waiting in the outbox.
      const entry = { ...e };
      this.log.push(entry);
      if (k === 'tool' && typeof e.id === 'string') this.logIndex.set(e.id, entry);
      if (this.booted && this.log.length > 240) {
        const x = this.log.shift();
        if (typeof x.id === 'string') this.logIndex.delete(x.id);
      }
    }
    if (!this.booted) return;
    this.outbox.push(e);
    this.stateDirty = true;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushEvents();
      }, 120);
    }
  }

  ringPush(arr, item, n) {
    arr.push(item);
    if (this.booted && arr.length > n) arr.shift();
  }

  // Rings fill out of order while boot reads file after file, so they are trimmed by time once at the end.
  settleRings() {
    const byT = (a, b) => (a.t || 0) - (b.t || 0);
    this.log.sort(byT);
    if (this.log.length > 240) this.log.splice(0, this.log.length - 240);
    this.logIndex.clear();
    for (const e of this.log) if (typeof e.id === 'string') this.logIndex.set(e.id, e);
    const G = this.G;
    G.research = G.research.sort(byT).slice(-60);
    G.shells = G.shells.sort(byT).slice(-40);
    G.ticker = G.ticker.sort(byT).slice(-200);
  }

  // ----- transcript ingestion -----

  ingest(rec, c) {
    const sid = str(rec.sessionId) ?? c.sid;
    if (!sid) return;
    const uuid = str(rec.uuid);
    if (uuid !== undefined) {
      const owner = this.recOwner.get(uuid);
      if (owner !== undefined) {
        // Already seen in another session: Claude Code starts a new session id when a compacted or still open
        // conversation is resumed, and repeats its records there. The older one is the same chat.
        const O = this.sessions.get(owner);
        if (owner !== sid && !c.agentId && O && O.supersededBy == null) {
          O.supersededBy = sid;
          this.stateDirty = true;
        }
        return;
      }
      this.recOwner.set(uuid, sid);
    }
    const ts = parseISO(rec.timestamp);
    const S = this.session(sid);
    const aid = c.agentId ?? (rec.isSidechain === true ? str(rec.agentId) ?? null : null);
    const A = aid != null ? this.agent(sid, aid) : null;
    const today = ts >= this.day0;
    if (ts > 0) {
      S.lastTs = Math.max(S.lastTs, ts);
      if (S.firstTs === 0 || ts < S.firstTs) S.firstTs = ts;
      if (A) {
        A.lastTs = Math.max(A.lastTs, ts);
        if (A.firstTs === 0 || ts < A.firstTs) A.firstTs = ts;
      }
    }
    if (!S.cwd && typeof rec.cwd === 'string') S.cwd = rec.cwd;
    if (!A && typeof rec.gitBranch === 'string' && rec.gitBranch !== 'HEAD') S.branch = rec.gitBranch;

    switch (rec.type) {
      case 'ai-title':
        if (!S.titleIsCustom && typeof rec.aiTitle === 'string') {
          const next = clip(redact(rec.aiTitle), 90);
          if (next !== S.title) { S.title = next; this.stateDirty = true; }
        }
        break;
      case 'custom-title':
        // Claude's own /rename: it becomes the chat's title, and a later AI-written one doesn't replace it. One just written
        // (not the file's past, read first) is newer than a name typed in the list, which gives way to it (chatlist.js).
        if (typeof rec.customTitle === 'string' && rec.customTitle) {
          S.title = clip(redact(rec.customTitle), 90);
          S.titleIsCustom = true;
          this.stateDirty = true;
          if (c.caughtUp) this.call('onCustomTitle', { id: S.id, title: S.title });
        }
        break;
      case 'last-prompt':
        if (!A && typeof rec.lastPrompt === 'string') {
          const next = clip(redact(rec.lastPrompt), 220);
          if (next !== S.lastPrompt) { S.lastPrompt = next; this.stateDirty = true; }
        }
        break;
      case 'api-request':
        // A model call went out: the agent is working even if nothing is written for minutes (a long think, a big Write).
        if (A && ts > 0) {
          A.inFlight = true;
          A.workTs = Math.max(A.workTs, ts);
        }
        break;
      case 'assistant':
        this.onAssistant(rec, S, A, ts, today);
        break;
      case 'user':
        this.onUser(rec, S, A, ts, today);
        break;
      case 'system':
        this.onSystem(rec, S, A, ts, today);
        break;
    }
  }

  onAssistant(rec, S, A, ts, today) {
    const actor = A || S;
    const m = isObj(rec.message) ? rec.message : {};
    const model = str(m.model);
    const content = Array.isArray(m.content) ? m.content.filter(isObj) : [];
    if (rec.isApiErrorMessage === true || model === '<synthetic>') {
      const txt = clip(redact(content.map((b) => str(b.text)).filter((x) => x !== undefined).join(' ')), 100);
      this.emit(this.ev('sys', ts, S, A, { l: txt || 'API error', err: true }), today);
      // A 429 on the account's usage limit: the terminal window offers to go on with another account, on a click.
      if (!A && rec.error === 'rate_limit') S.limitHitAt = Math.max(S.limitHitAt, ts);
      // A subagent that died on a quota or API error writes nothing more.
      if (A) A.end(ts);
      return;
    }
    if (model !== undefined) {
      actor.model = model;
      // A normal reply after the limit's error: the limit is over.
      if (!A) {
        S.model = model;
        S.limitHitAt = 0;
      }
    }
    if (!A && typeof rec.effort === 'string') S.effort = rec.effort;

    const u = m.usage;
    const mid = str(m.id);
    if (isObj(u) && mid !== undefined) {
      const o = int(u.output_tokens);
      if (!this.seenMsg.has(mid)) {
        this.seenMsg.add(mid);
        this.seenMsgOut.set(mid, o);
        if (this.seenMsgOut.size > 4000) this.seenMsgOut.delete(this.seenMsgOut.keys().next().value);
        S.tokSeq = (S.tokSeq || 0) + 1;
        const i = int(u.input_tokens);
        const r = int(u.cache_read_input_tokens), w = int(u.cache_creation_input_tokens);
        if (!A) {
          S.ctx = i + r + w;
          S.ctxMax = contextLimit(model, S.cwd, this.userSettings);
        }
        if (today) {
          const G = this.G;
          const c = costOf(model, u);
          S.addTok(i, o, r, w);
          S.cost += c;
          if (A) {
            A.addTok(i, o, r, w);
            A.cost += c;
          }
          G.tokIn += i; G.tokOut += o; G.tokCr += r; G.tokCw += w;
          G.cost += c;
          G.saved += savedOf(model, u);
          const mk = shortModel(model) || '?';
          let bm = G.byModel.get(mk);
          if (!bm) G.byModel.set(mk, (bm = { model: mk, tool: 'Claude Code', priced: priceFor(model) !== null, tokIn: 0, tokOut: 0, tokCr: 0, tokCw: 0, cost: 0, calls: 0 }));
          bm.tokIn += i; bm.tokOut += o; bm.tokCr += r; bm.tokCw += w;
          bm.cost += c;
          bm.calls += 1;
          // A subagent's spend is its chat's project's.
          const project = (G.byProject[S.cwd || ''] ||= {});
          ledgerAdd((project[mk] ||= ledgerAgg()), c, i, o, r, w);
          const mb = this.minute(ts);
          mb.tok += i + o + r + w;
          mb.cost += c;
          this.emit(this.ev('usage', ts, S, A, { out: o, cr: r, cw: w, in: i, c, m: mk }), today);
        }
      } else {
        const prevOut = this.seenMsgOut.get(mid) || 0;
        if (o > prevOut) {
          this.seenMsgOut.set(mid, o);
          S.tokSeq = (S.tokSeq || 0) + 1;
          if (!A) {
            const i = int(u.input_tokens);
            const r = int(u.cache_read_input_tokens), w = int(u.cache_creation_input_tokens);
            const ctx = i + r + w;
            if (ctx > 0) S.ctx = ctx;
            S.ctxMax = contextLimit(model, S.cwd, this.userSettings);
          }
          this.stateDirty = true;
        }
      }
    }
    if (A && ts > 0) {
      A.inFlight = false;
      A.workTs = Math.max(A.workTs, ts);
    }
    if (typeof m.stop_reason === 'string') {
      actor.endTurn = m.stop_reason === 'end_turn';
      if (A && m.stop_reason === 'end_turn') A.end(ts);
    }
    for (const b of content) {
      switch (b.type) {
        case 'tool_use':
          this.onToolUse(b, S, A, ts, today, typeof rec.cwd === 'string' && rec.cwd ? rec.cwd : S.cwd);
          break;
        case 'text':
          if (typeof b.text === 'string' && b.text.trim()) this.emit(this.ev('say', ts, S, A, { l: clip(redact(b.text), 160) }), today);
          break;
        case 'thinking':
          this.emit(this.ev('think', ts, S, A), today);
          break;
      }
    }
  }

  onToolUse(b, S, A, ts, today, cwd = '') {
    const actor = A || S;
    const name = typeof b.name === 'string' ? b.name : '?';
    const id = typeof b.id === 'string' ? b.id : randomUUID();
    const c = catOf(name);
    const sm = summarize(name, b.input);
    const p = { n: name, c, l: sm.label, t: ts };
    actor.pendingSet(id, p);
    // Claude Code ends a subagent by calling SubagentHandback (its last record then has stop_reason "tool_use").
    if (A && name === 'SubagentHandback') A.end(ts);
    actor.last = p;
    actor.sig.push(`${name}|${sm.label}`);
    if (actor.sig.length > 4) actor.sig.shift();
    if (!today) return;

    for (const x of A ? [S, A] : [S]) {
      x.tools += 1;
      x.byCat[c] = (x.byCat[c] || 0) + 1;
      if (c === 'web') x.web += 1;
    }
    const sk = Math.floor(ts / 20_000);
    S.spark.set(sk, (S.spark.get(sk) || 0) + 1);
    const G = this.G;
    G.tools += 1;
    G.byCat[c] = (G.byCat[c] || 0) + 1;
    if (ts >= (G.lastByCat[c]?.t ?? 0)) G.lastByCat[c] = { l: sm.label, t: ts, s: S.id };
    const mb = this.minute(ts);
    mb.tools += 1;
    mb.cats[c] = (mb.cats[c] || 0) + 1;
    this.ringPush(G.ticker, { id, t: ts, c, st: 'run', n: name }, 200);
    if (c === 'web') {
      G.web += 1;
      const r = { id, t: ts, s: S.id, kind: name === 'WebSearch' ? 'search' : 'fetch', l: sm.label, m: '', ok: null, d: null, hosts: [] };
      if (A) r.a = A.id;
      this.ringPush(G.research, r, 60);
    }
    if (name === 'Bash' || name === 'PowerShell') {
      const r = { id, t: ts, s: S.id, l: sm.label, cmd: sm.cmd ?? '', ok: null, d: null };
      if (A) r.a = A.id;
      this.ringPush(G.shells, r, 40);
      // Claude running another AI CLI (codex, agy, gemini) in a shell: the shell is a subagent of this session, so a
      // drone orbits it while it works, as a Task's would. One already inside a subagent gets no drone of its own.
      const tool = !A && sm.cmd ? externalAISubAgentTool(sm.cmd) : null;
      if (tool) {
        const X = this.agent(S.id, `ext-${tool}-${id.slice(0, 16)}`);
        if (X.firstTs === 0) X.firstTs = ts;
        X.lastTs = ts;
        X.desc = tool;
        X.type = tool;
        if (!X.model) X.model = tool;
        X.bg = false;
        X.endTurn = false;
        X.endedAt = 0;
        X.workTs = ts;
        X.pendingSet(id, { n: tool, c: 'agent', l: clip(sm.label, 70), t: ts });
        this.externalBashAgent.set(id, X);
      }
    }
    if (sm.file !== undefined) this.touchFile(sm.file, name, S, A, ts);
    // The record's own folder, not the session's first: the shell may have moved on (cd).
    if ((name === 'Bash' || name === 'PowerShell') && isObj(b.input) && typeof b.input.command === 'string') this.touchShell(S.id, () => commandFiles(b.input.command, cwd));
    if ((name === 'Agent' || name === 'Task') && isObj(b.input)) {
      this.agentHints.set(id, { desc: clip(str(b.input.description), 70), type: str(b.input.subagent_type) ?? '' });
    }
    this.emit(this.ev('tool', ts, S, A, { id, n: name, c, l: sm.label }), today);
  }

  // Files a shell command wrote, deleted or moved: their repos are listed in Source Control (git.js) when they have changes.
  touchShell(sid, files) {
    const list = typeof files === 'function' ? files() : files;
    const map = this.G.shellFiles;
    for (const f of list || []) {
      let ids = map.get(f);
      if (!ids) {
        if (map.size >= 3000) break;
        map.set(f, (ids = []));
      }
      if (!ids.includes(sid)) ids.push(sid);
    }
  }

  touchFile(fp, name, S, A, ts) {
    let F = this.G.files.get(fp);
    if (!F) this.G.files.set(fp, (F = new FileHeat(fp)));
    if (name === 'Read' || name === 'NotebookRead') {
      F.r += 1;
    } else {
      F.w += 1;
      F.editors.set(A ? `${S.id}:${A.id}` : S.id, { t: ts, s: S.id, a: A ? A.id : null });
    }
    F.last = ts;
  }

  onUser(rec, S, A, ts, today) {
    const content = isObj(rec.message) ? rec.message.content : undefined;
    if (typeof content === 'string') {
      this.noteEnds(content, S, A, ts);
      if (!A) this.onPrompt(content, rec, S, ts, today);
      return;
    }
    if (!Array.isArray(content)) return;
    let hasResult = false;
    const texts = [];
    for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === 'tool_result') {
        hasResult = true;
        this.onToolResult(b, rec, S, A, ts, today);
      } else if (b.type === 'text' && typeof b.text === 'string') {
        texts.push(b.text);
      }
    }
    if (!hasResult && texts.length) this.noteEnds(texts.join(' '), S, A, ts);
    if (!hasResult && texts.length && !A) this.onPrompt(texts.join(' '), rec, S, ts, today);
  }

  // End signals in a user record's text: a subagent's own file says "[Request interrupted" when it was stopped, and a
  // <task-notification> (in the main file, or an outer subagent's for a nested one) names the agent by its task id.
  noteEnds(text, S, A, ts) {
    const t = text.trim();
    if (A && t.startsWith('[Request interrupted')) {
      A.end(ts);
      return;
    }
    if (!t.startsWith('<task-notification')) return;
    const id = /<task-id>([^<]+)<\/task-id>/.exec(t);
    const st = /<status>([^<]+)<\/status>/.exec(t);
    if (!id || !st || !['completed', 'failed', 'killed', 'stopped'].includes(st[1].trim())) return;
    const key = `${S.id}:${id[1].trim()}`;
    const X = this.agents.get(key);
    // A shell's background task notifies too: an id with no agent never gets a drone, it is only remembered in case the
    // agent's own transcript is read after this record.
    if (X) X.end(ts);
    else {
      if (this.earlyEnds.size > 500) this.earlyEnds.clear();
      this.earlyEnds.set(key, Math.max(this.earlyEnds.get(key) ?? 0, ts));
    }
  }

  onPrompt(text, rec, S, ts, today) {
    if (rec.isMeta === true) return;
    const t = text.trim();
    if (!t) return;
    if (t.startsWith('[Request interrupted')) {
      this.emit(this.ev('sys', ts, S, null, { l: 'interrupted by user', err: true }), today);
      return;
    }
    if (t.startsWith('<task-notification')) {
      this.emit(this.ev('sys', ts, S, null, { l: 'background task reported back' }), today);
      return;
    }
    if (t.startsWith('<') || t.startsWith('Caveat:')) {
      const cmd = /<command-name>([^<]+)<\/command-name>/.exec(t);
      if (cmd) this.emit(this.ev('prompt', ts, S, null, { l: trimWs(cmd[1]), cmd: true }), today);
      return;
    }
    S.endTurn = false;
    if (today) {
      S.prompts += 1;
      this.G.prompts += 1;
    }
    this.emit(this.ev('prompt', ts, S, null, { l: clip(redact(t), 180) }), today);
  }

  onToolResult(b, rec, S, A, ts, today) {
    const actor = A || S;
    const id = b.tool_use_id;
    if (typeof id !== 'string') return;
    const p = actor.pending.get(id) || S.pending.get(id) || null;
    actor.pending.delete(id);
    S.pending.delete(id);
    const ok = b.is_error !== true;
    const d = p ? (ts > 0 ? Math.max(0, ts - p.t) : 0) : null;
    // An AI CLI run in a shell (Codex, agy, Gemini as a subagent): its drone retires on the result.
    const X = this.externalBashAgent.get(id);
    if (X) {
      this.externalBashAgent.delete(id);
      X.pending.delete(id);
      X.lastTs = Math.max(X.lastTs, ts);
      X.endTurn = true;
      X.end(ts);
      if (!ok) X.errors += 1;
    }
    const tr = rec.toolUseResult;
    const { meta, hosts, agentId } = resultMeta(tr);
    if (agentId !== null) {
      const sub = this.agent(S.id, agentId);
      const hint = this.agentHints.get(id);
      if (!sub.desc) sub.desc = clip(str(tr.description) ?? hint?.desc, 70);
      if (!sub.type && hint?.type !== undefined) sub.type = hint.type;
      if (!sub.model && typeof tr.resolvedModel === 'string') sub.model = tr.resolvedModel;
      // A foreground Agent/Task call's result: the agent is done (a background launch answers "async_launched").
      if (typeof tr.status === 'string' && tr.status !== 'async_launched' && tr.status !== 'running') sub.end(ts);
    }
    if (!today) return;
    const G = this.G;
    if (!ok) {
      actor.errors += 1;
      if (A) S.errors += 1;
      G.errors += 1;
    }
    const tk = G.ticker.findLast((x) => x.id === id);
    if (tk) tk.st = ok ? 'ok' : 'err';
    const rs = G.research.findLast((x) => x.id === id);
    if (rs) Object.assign(rs, { ok, d, m: meta, hosts });
    const sh = G.shells.findLast((x) => x.id === id);
    if (sh) Object.assign(sh, { ok, d });
    const extra = { id, ok, m: meta };
    if (p) {
      extra.n = p.n;
      extra.c = p.c;
    }
    if (d !== null) extra.d = d;
    this.emit(this.ev('result', ts, S, A, extra), today);
  }

  onSystem(rec, S, A, ts, today) {
    const subtype = str(rec.subtype);
    if (subtype === 'turn_duration' && typeof rec.durationMs === 'number') {
      const ms = rec.durationMs;
      if (!A) S.turnMs = ms;
      if (today) {
        this.G.turns += 1;
        this.G.turnMs += ms;
      }
      this.emit(this.ev('turn', ts, S, null, { d: ms }), today);
    } else if (subtype === 'compact_boundary') {
      // Claude just put a summary in place of the running context: the last usage's `ctx` is stale (a 180k/200k bar for
      // a 5k context). It drops to 0, and the next assistant usage writes the summary's size.
      if (!A) S.ctx = 0;
      this.emit(this.ev('sys', ts, S, null, { l: 'context compacted' }), today);
    } else if (rec.level === 'error' || subtype === 'api_error') {
      this.emit(this.ev('sys', ts, S, null, { l: clip(redact(str(rec.content) ?? subtype), 100), err: true }), today);
    }
  }

  // ----- transcript files -----

  // NTFS doesn't care about case, so on Windows one transcript reached by two spellings keeps one read cursor.
  cursorKey(fp) {
    return WIN ? fp.toLowerCase() : fp;
  }

  newCursor(fp) {
    const c = { path: fp, off: 0, rest: null, sid: null, agentId: null, started: false, skipLine: false, busy: false, again: false, caughtUp: false };
    const rel = path.relative(this.projects, fp);
    const parts = !rel || rel.startsWith('..') || path.isAbsolute(rel) ? [] : rel.split(path.sep);
    if (parts.length === 2) {
      c.sid = parts[1].replace(/\.jsonl$/, '');
    } else if (parts.length >= 3) {
      c.sid = parts[1];
      c.agentId = parts[parts.length - 1].replace(/\.jsonl$/, '').replace(/^agent-/, '');
      this.loadAgentMeta(fp, c);
    }
    return c;
  }

  // A subagent's transcript has its description, type and model next to it. Read before its records, so those win
  // where they say more (the model it actually ran on).
  loadAgentMeta(fp, c) {
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(fp.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    } catch {
      return;
    }
    if (!isObj(meta)) return;
    const A = this.agent(c.sid, c.agentId);
    if (typeof meta.description === 'string') A.desc = clip(meta.description, 70);
    if (typeof meta.agentType === 'string') A.type = meta.agentType;
    if (typeof meta.model === 'string' && meta.model !== 'inherit') A.model = meta.model;
    A.bg = meta.requestShape === 'background';
    // Claude Code (since 14 Nov) writes "finished": true into the meta when the agent is done.
    if (meta.finished === true) {
      try {
        A.end(fs.statSync(fp.replace(/\.jsonl$/, '.meta.json')).mtimeMs);
      } catch {}
    }
  }

  // During boot, transcripts the registry points at are read first and in order; afterwards each read runs on its own.
  pumpSoon(fp) {
    if (this.booted) this.pump(fp).catch(report);
    else this.bootPumps.push(fp);
  }

  // Reads what was appended to a transcript since the last time, in chunks, and ingests every whole line. A read that
  // is asked for while one runs on the same file is done right after it.
  async pump(fp) {
    const key = this.cursorKey(fp);
    let c = this.cursors.get(key);
    if (!c) this.cursors.set(key, (c = this.newCursor(fp)));
    if (c.busy) {
      c.again = true;
      return;
    }
    c.busy = true;
    try {
      do {
        c.again = false;
        const st = await fsp.stat(c.path).catch(() => null);
        if (!st || this.stopped) return;
        if (st.size < c.off) {
          c.off = 0;
          c.rest = null;
          c.caughtUp = false;
        }
        if (!c.started) {
          c.started = true;
          if (st.size > BIG_FILE) {
            c.off = await seekTime(c.path, st.size, this.day0 - 10 * MIN);
            c.skipLine = c.off > 0;
          }
        }
        if (st.size > c.off) await this.readFrom(c, st.size);
        // Its first read (the file's past, from 0 or today) is done: what comes now was just written.
        if (c.off >= st.size) c.caughtUp = true;
      } while (c.again && !this.stopped);
    } catch {
      // Locked or removed for a moment: read again on the next change or poll.
    } finally {
      c.busy = false;
    }
  }

  async readFrom(c, size) {
    const fh = await fsp.open(c.path, 'r');
    try {
      let pos = c.off;
      while (pos < size && !this.stopped) {
        const want = Math.min(CHUNK, size - pos);
        const buf = Buffer.allocUnsafe(want);
        const { bytesRead } = await fh.read(buf, 0, want, pos);
        if (!bytesRead) break;
        pos += bytesRead;
        let data = buf.subarray(0, bytesRead);
        if (c.rest) data = Buffer.concat([c.rest, data]);
        c.rest = null;
        let start = 0;
        if (c.skipLine) {
          const nl = data.indexOf(10);
          if (nl < 0) continue;
          start = nl + 1;
          c.skipLine = false;
        }
        const lastNL = data.lastIndexOf(10);
        if (lastNL < start) {
          c.rest = Buffer.from(data.subarray(start));
          continue;
        }
        c.rest = lastNL + 1 < data.length ? Buffer.from(data.subarray(lastNL + 1)) : null;
        this.ingestLines(data, start, lastNL, c);
      }
      c.off = pos;
    } finally {
      await fh.close();
    }
  }

  ingestLines(data, start, end, c) {
    for (let off = start; off < end; ) {
      let nl = data.indexOf(10, off);
      if (nl < 0 || nl > end) nl = end;
      if (nl > off && !skipped(data, off, nl)) {
        const rec = parseLine(data, off, nl);
        if (rec) this.ingest(rec, c);
      }
      off = nl + 1;
    }
  }

  async collectFiles(since) {
    const out = [];
    const walk = async (dir, depth) => {
      let ents;
      try {
        ents = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.name.endsWith('.jsonl')) {
          const st = await fsp.stat(p).catch(() => null);
          if (st && st.mtimeMs >= since) out.push(p);
        } else if (depth < 6 && e.name !== 'memory' && !e.name.includes('.') && e.isDirectory()) {
          await walk(p, depth + 1);
        }
      }
    };
    await walk(this.projects, 0);
    return out;
  }

  // Claude Code names a project's folder after its cwd with every character but ASCII letters and digits made '-'
  // (`C:\Users\x\repo` -> `C--Users-x-repo`), per UTF-16 unit as JavaScript does it.
  transcriptFor(cwd, sid) {
    return path.join(this.projects, String(cwd || '').replace(/[^A-Za-z0-9]/g, '-'), `${sid}.jsonl`);
  }

  transcriptPath(sid) {
    for (const c of this.cursors.values()) if (c.sid === sid && !c.agentId) return c.path;
    const S = this.sessions.get(sid);
    if (S?.cwd) {
      const fp = this.transcriptFor(S.cwd, sid);
      if (fs.existsSync(fp)) return fp;
    }
    let dirs = [];
    try {
      dirs = fs.readdirSync(this.projects);
    } catch {}
    for (const d of dirs) {
      const fp = path.join(this.projects, d, `${sid}.jsonl`);
      if (fs.existsSync(fp)) return fp;
    }
    return null;
  }

  // ----- live registry + processes -----

  // Claude Code keeps one small JSON file per running process in sessions/<pid>.json. Unchanged files (same mtime)
  // are not read again.
  pollRegistry() {
    const seen = new Set();
    const present = new Set();
    // Each real registry folder once: two accounts whose folders lead to one place (a link) are not read twice.
    const regs = new Set();
    const acc = this.accounts && this.accounts.multiple() ? this.accounts.dirs() : [{ id: '', dir: null }];
    if (acc.length > 1 && this.ensureScript) this.ensureScript();
    for (const { id, dir } of acc) {
      const registry = dir ? path.join(dir, 'sessions') : this.registry;
      let real = registry;
      try {
        real = fs.realpathSync.native(registry);
      } catch {}
      if (regs.has(real.toLowerCase())) continue;
      regs.add(real.toLowerCase());
      this.pollRegistryOf(id, registry, seen, present);
    }
    for (const n of this.regCache.keys()) if (!present.has(n)) this.regCache.delete(n);
    const entries = new Set([...this.regCache.values()].map((c) => `${c.pid}:${c.procStart}`));
    for (const key of this.verified.keys()) if (!entries.has(key)) this.verified.delete(key);
    for (const S of this.sessions.values()) {
      if (S.live && !seen.has(S.id)) {
        S.live = false;
        S.reg = null;
        S.hostTab = null;
        S.endedAt = Date.now();
        this.stateDirty = true;
      }
    }
  }

  // One account's registry folder: its files are known by the account too (the same pid can't be in two, but the cache is
  // kept apart all the same).
  pollRegistryOf(account, registryDir, seen, present) {
    let names = [];
    try {
      names = fs.readdirSync(registryDir);
    } catch {}
    for (const fname of names) {
      if (!REG_FILE.test(fname)) continue;
      const n = `${account}/${fname}`;
      present.add(n);
      const file = path.join(registryDir, fname);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const cached = this.regCache.get(n);
      if (cached && cached.mtime === st.mtimeMs) {
        if (!cached.chat || !this.running(cached.pid, cached.procStart)) continue;
        seen.add(cached.sid);
        const S = this.sessions.get(cached.sid);
        const owner = S ? S.pid : null;
        if (owner === cached.pid || (owner != null && alive(owner))) {
          if (S && (S.reg === 'idle' || S.reg === 'shell') && S.pending.size) {
            S.pending.clear();
            this.stateDirty = true;
          }
          continue;
        }
        // The process that carried this chat is gone; this one holds the same conversation: read it again.
      }
      let j;
      try {
        j = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        // Half written: read again next time. The chat is still what it said last (unseen, its planet would blow up
        // and come back).
        if (cached && cached.chat && this.running(cached.pid, cached.procStart)) seen.add(cached.sid);
        continue;
      }
      if (!isObj(j) || typeof j.sessionId !== 'string' || typeof j.pid !== 'number') continue;
      const sid = j.sessionId;
      const pid = Math.trunc(j.pid);
      // Only the user's chats: Claude Code also registers background jobs and daemons (`kind`), pre-started spare
      // processes and sessions hosted inside another session.
      const chat = (str(j.kind) ?? 'interactive') === 'interactive' && j.spare !== true && !str(j.hostSessionId);
      // Same process, new session id: Claude moved this chat on (e.g. after compacting), not a new chat.
      if (cached && cached.pid === pid && cached.sid !== sid && chat) {
        const old = this.sessions.get(cached.sid);
        if (old) old.supersededBy = sid;
      }
      // When this Claude's process started (a Windows FILETIME): see `verified`.
      const procStart = WIN && typeof j.procStart === 'string' && /^\d+$/.test(j.procStart) ? j.procStart : null;
      this.regCache.set(n, { mtime: st.mtimeMs, sid, pid, chat, procStart });
      if (!chat || !this.running(pid, procStart)) continue;
      seen.add(sid);
      const S = this.session(sid);
      // A second live process on this conversation that was updated earlier doesn't take the card over.
      const updated = typeof j.updatedAt === 'number' ? j.updatedAt : 0;
      if (S.live && S.pid != null && S.pid !== pid && alive(S.pid) && S.regUpdated > updated) continue;
      S.regUpdated = updated;
      S.account = account;
      S.procStartedAt = typeof j.startedAt === 'number' ? j.startedAt : 0;
      this.stateDirty = true;
      S.live = true;
      S.endedAt = 0;
      S.pid = pid;
      if (typeof j.name === 'string') S.name = j.name;
      // A file without a status says nothing about work: idle until Claude says busy (its transcript still shows real
      // work as it comes).
      S.reg = str(j.status) ?? 'idle';
      S.waitingFor = str(j.waitingFor) ?? null;
      S.statusSince = typeof j.statusUpdatedAt === 'number' ? j.statusUpdatedAt : typeof j.updatedAt === 'number' ? j.updatedAt : S.statusSince;
      S.kind = str(j.kind) ?? '';
      S.entry = str(j.entrypoint) ?? '';
      if (!S.cwd && typeof j.cwd === 'string') S.cwd = j.cwd;
      if (S.firstTs === 0) S.firstTs = typeof j.startedAt === 'number' ? j.startedAt : 0;
      if (S.reg === 'idle' || S.reg === 'shell') S.pending.clear();
      const fp = this.transcriptFor(S.cwd, sid);
      if (!this.cursors.has(this.cursorKey(fp)) && fs.existsSync(fp)) this.pumpSoon(fp);
    }
  }

  // A registry entry's Claude is running: its pid is alive and, where the entry says when that Claude started
  // (procStart, on Windows), the process under the pid started then (see `verified`). An entry not matched to the
  // process list yet waits for the next one (pollProcesses asks for it) instead of showing a session that may be a ghost.
  running(pid, procStart) {
    const key = `${pid}:${procStart}`;
    if (!alive(pid)) {
      this.verified.delete(key);
      return false;
    }
    if (!procStart) return true;
    const ok = this.verified.get(key);
    if (ok !== undefined) return ok;
    // No process list to be had for now (see pollProcesses): taken as it is.
    if (Date.now() < this.procRetryAt) return true;
    if (!this.checking.has(key)) {
      this.checking.add(key);
      // Asked for at once rather than at the next round, so a new chat shows within a moment.
      setImmediate(() => !this.stopped && this.pollProcesses());
    }
    return false;
  }

  // The Mac engine reads each live Claude's parent, terminal, CPU and memory from the kernel here. Node can't, so only
  // the parents are looked up (once per Claude process, see processTable), for the app's own chats, with when each
  // started for the registry's new entries. The CPU and memory come with runaways.js's process reading every 5 seconds
  // instead (setOthers' `usage`); tty stays null, which the page shows as nothing.
  pollProcesses() {
    const pids = new Set();
    for (const S of this.sessions.values()) if (S.live && S.pid != null) pids.add(S.pid);
    // /autocompact changed the window mid-session: the gauge follows within seconds, not at Claude's next reply.
    for (const S of this.sessions.values()) {
      if (!S.live || !S.model) continue;
      const limit = contextLimit(S.model, S.cwd, this.userSettings);
      if (limit !== S.ctxMax) {
        S.ctxMax = limit;
        this.stateDirty = true;
      }
    }
    for (const pid of this.chains.keys()) if (!pids.has(pid)) this.chains.delete(pid);
    const want = this.isAppPid ? [...pids].filter((pid) => !this.chains.has(pid)) : [];
    const check = [...this.checking];
    if ((want.length || check.length) && !this.procBusy && Date.now() >= this.procRetryAt) {
      this.procBusy = true;
      processTable().then((table) => {
        this.procBusy = false;
        if (this.stopped) return;
        // Without a process list the entries are taken as they are: better a ghost now and then than no sessions.
        for (const key of check) {
          const [pid, start] = key.split(':').map(Number);
          const seen = table && table.starts.get(pid);
          this.verified.set(key, !table || (seen !== undefined && sameStart(seen, start)));
          this.checking.delete(key);
        }
        if (check.length) {
          this.pollRegistry();
          this.publishState();
        }
        if (!table) {
          this.procRetryAt = Date.now() + 60_000;
          return;
        }
        for (const pid of want) this.chains.set(pid, ancestors(pid, table.parents));
        this.matchTabs();
      }, (e) => {
        this.procBusy = false;
        report(e);
      });
    }
    this.matchTabs();
  }

  // The other AI tools running (Codex, Antigravity…; runaways.js finds them in its process readings), each a session as
  // on the Mac: busy while it uses the CPU, idle once it has been quiet for 10 seconds; one that quits leaves the
  // dashboard at once and is kept two more minutes as ended, so its window turns back into a terminal. Codex's and Antigravity's own records tell more (readCodexLog,
  // readAntigravity): their turn, their calls and tokens, counted with Claude's (otherTool). No cost: no list price.
  // `usage(pid)` (runaways.usage) is the same reading's CPU and memory of one process: each live Claude's, for its card
  // (the Mac reads them in pollProcesses), so they cost no process query of their own.
  setOthers(list, usage) {
    const now = Date.now(), seen = new Set();
    if (typeof usage === 'function') {
      for (const S of this.sessions.values()) {
        if (!S.live || S.pid == null) continue;
        const u = usage(S.pid);
        S.cpu = u ? u.cpu : 0;
        S.mem = u ? u.mem : 0;
      }
    }
    if (this.codexRunning()) this.refreshCodexWaits();
    else this.codexWaits = new Map();
    for (const a of [...list].sort((x, y) => (x.started || 0) - (y.started || 0))) {
      const id = `ai:${a.pid}:${a.started}`;
      seen.add(id);
      let O = this.others.get(id);
      if (!O) {
        O = { id, tool: a.tool, pid: a.pid, cwd: '', cpu: 0, busy: false, busyUntil: 0, statusSince: now, firstTs: a.started, lastTs: now, endedAt: 0, hostTab: null, chain: [], ...(a.tool === 'Antigravity' ? { turnOpen: false } : {}) };
        resetOther(O);
        if (a.tool === 'Cursor') this.newCursorSession(O, a);
        this.others.set(id, O);
        this.stateDirty = true;
      } else if (O.endedAt !== 0) {
        // Missed for one look, not gone: it is the same session again, not an ended one for good.
        O.endedAt = 0;
        this.stateDirty = true;
      }
      O.cpu = a.pct;
      // Its own process's memory (MB), as the Mac's O.mem.
      O.mem = a.mem || 0;
      O.chain = a.chain;
      if (a.cmd) O.cmd = a.cmd;
      if ((a.command || null) !== (O.command || null)) {
        O.command = a.command || null;
        O.commandSince = now;
        this.stateDirty = true;
      }
      O.commandStarted = a.commandStarted || 0;
      // An Antigravity's processes, and when a command it started last used the CPU: a background task still at work
      // though it writes nothing (agyPendingWork).
      if (a.procs) O.procs = a.procs;
      if (a.childBusy) O.childCpuAt = now;
      if (O.tool === 'Codex' && a.cwd) this.readCodexLog(O, a.cwd, a.started, now);
      if (O.tool === 'Antigravity' && a.cwd) this.readAntigravity(O, a.cwd, now);
      if (O.tool === 'Cursor') {
        // Its screen alone draws 2-3 % all the time: more than that, with everything under it, is a call at work (an MCP
        // server, a web fetch in-process), as the Mac's cursorWorkAt.
        if (a.pct >= 8) O.cursorWorkAt = now;
        if (a.cwd && a.cwd !== O.cwd) {
          O.cwd = a.cwd;
          this.stateDirty = true;
        }
        this.readCursorEvents(O);
      }
      if (a.pct >= 1) O.busyUntil = now + 10_000;
      const busy = now < O.busyUntil;
      if (busy) O.lastTs = now;
      const cwd = a.cwd || O.cwd;
      if (busy !== O.busy || cwd !== O.cwd) {
        O.busy = busy;
        O.cwd = cwd;
        this.stateDirty = true;
      }
      // Since when it shows what it shows (your.call's clock), its records' turn included, not only its CPU.
      const shown = this.otherStatus(O, now).status;
      if (shown !== O.shown) {
        O.shown = shown;
        O.statusSince = now;
        this.stateDirty = true;
      }
    }
    for (const O of this.others.values()) {
      if (O.endedAt === 0 && !seen.has(O.id)) {
        O.endedAt = now;
        O.busy = false;
        this.stateDirty = true;
      }
      if (O.endedAt > 0 && now - O.endedAt >= 120_000) {
        this.others.delete(O.id);
        this.codexOutputAt.delete(O.id);
        this.agyConfirms.delete(O.id);
        this.agyTurns.delete(O.id);
        this.stateDirty = true;
      }
    }
    // A Codex or an Antigravity just started has its limits at once, not at the next minute's read.
    const codex = this.codexRunning();
    if (codex && !this.codexWasRunning) this.refreshCodexUsage();
    this.codexWasRunning = codex;
    const agyModel = [...this.others.values()].filter((O) => O.tool === 'Antigravity' && O.model).sort((a, b) => b.lastTs - a.lastTs)[0]?.model;
    if (agyModel && agyModel !== this.agyModel) {
      this.agyModel = agyModel;
      this.stateDirty = true;
    }
    const agy = this.agyRunning();
    if (agy && !this.agyWasRunning) this.refreshAgyUsage();
    this.agyWasRunning = agy;
    // A Cursor just started has its limit at once when the last one read is older than its 5 minutes (not while the
    // server's own wait after a failure runs).
    const cursor = this.cursorRunning();
    if (cursor && !this.cursorWasRunning && !this.cursorUsageRetry && !(this.cursorUsage && now - (Number(this.cursorUsage.at) || 0) < 300_000)) {
      this.cursorUsageNext = 0;
      this.refreshCursorUsage();
    }
    this.cursorWasRunning = cursor;
    this.matchTabs();
    this.publishState();
  }

  // Reads Codex's and Antigravity's own records every second between the 5 s process readings so a fast turn (or a turn
  // ending) shows and chimes without waiting for the next process scan.
  pollOthers() {
    const now = Date.now();
    for (const O of this.others.values()) {
      if (O.endedAt > 0 || !O.cwd) continue;
      if (O.tool === 'Codex') this.readCodexLog(O, O.cwd, O.firstTs, now);
      if (O.tool === 'Antigravity') this.readAntigravity(O, O.cwd, now);
      if (O.tool === 'Cursor') this.readCursorEvents(O);
      const shown = this.otherStatus(O, now).status;
      if (shown !== O.shown) {
        O.shown = shown;
        O.statusSince = now;
        this.stateDirty = true;
      }
    }
  }

  // Its status: ended, or what its records say (over is the user's turn, unless its subagents still work, as Claude's
  // background ones; a step waiting for the user's permission, its own or a subagent's, waits; without Antigravity's
  // steps to tell, a tool call that runs nothing and burns nothing for a few seconds does), else busy while it works the
  // CPU or runs a command.
  otherStatus(O, now = Date.now()) {
    if (O.endedAt > 0) return { status: 'ended', waiting: null };
    if (O.turnOpen != null && (O.waitsForUser || O.agentWaiting)) {
      const p = O.waitsForUser ? O.call && O.call.p : O.agentWaiting;
      return { status: 'waiting', waiting: `approval: ${p ? p.l : 'a step'}` };
    }
    const command = this.otherCommand(O);
    const stale = !!(O.lastTs && now - O.lastTs > 120_000 && !command && !O.busy && !(O.agents || []).some((a) => a.running));
    // A recorded Codex turn is authoritative: screen redraws, MCP servers and leftover shells can't restart a finished one,
    // nor does low CPU prove that a tool waits for approval (its PermissionRequest hook says so).
    if (O.tool === 'Codex' && O.turnOpen != null) {
      const asked = O.turnOpen ? this.codexWait(O) : null;
      if (asked) return { status: 'waiting', waiting: `approval: ${asked}` };
      return { status: O.turnOpen && !stale ? 'busy' : 'idle', waiting: null };
    }
    // Cursor's hooks tell its turns exactly (beforeSubmitPrompt, stop). It asks before a shell command, an edit, a web
    // fetch or an MCP tool, and no hook says so: a call of those it has out that runs nothing (no shell below it, no CPU)
    // for a few seconds waits for the user (its screen draws all the time, 2-3 % CPU: no use as a sign). A web, MCP or
    // browser call waits on the network or a server of its own: one that works the CPU isn't asking. Its subagents at
    // work keep the session working after its turn. (The Mac's otherStatus.)
    if (O.tool === 'Cursor' && O.turnOpen != null) {
      if (O.turnOpen) {
        if (stale) return { status: 'idle', waiting: null };
        const call = O.call && O.call.p;
        const wait = call ? (CURSOR_ASK_AFTER[call.c] ?? Infinity) * 1000 : Infinity;
        if (call && !String(O.call.id).startsWith('cursor:tr:') && !command && now - call.t > wait &&
            (call.c === 'bash' || call.c === 'edit' || now - Math.max(O.childCpuAt || 0, O.cursorWorkAt || 0) > wait)) {
          return { status: 'waiting', waiting: `approval: ${call.l}` };
        }
        return { status: 'busy', waiting: null };
      }
      return { status: (O.agents || []).some((a) => a.running) ? 'busy' : 'idle', waiting: null };
    }
    if (O.turnOpen === false) return { status: (O.tool !== 'Antigravity' && command) || (O.agents || []).some((a) => a.running) ? 'busy' : 'idle', waiting: null };
    if (O.turnOpen === true) {
      if (stale) return { status: 'idle', waiting: null };
      if (O.tool !== 'Antigravity' && !O.stepsKnown && !command && !O.busy && O.call && now - O.call.p.t > 4000) return { status: 'waiting', waiting: `approval: ${O.call.p.l}` };
      return { status: 'busy', waiting: null };
    }
    return { status: (O.tool !== 'Antigravity' && O.busy) || command ? 'busy' : 'idle', waiting: null };
  }

  // What a Codex waits for the user to approve (codexhooks.js): its session's request, until it's answered. Codex's own
  // hooks drop it once the tool ran, the turn stopped or was interrupted, or a new prompt came; before those, a command
  // it started after the request (allowed: a long one would keep the request on screen until it ends), a tool's output
  // in its log after it (allowed and done, or denied), or a new turn answer it too.
  codexWait(O) {
    const session = O.log ? codexSession(O.log) : null;
    const wait = session && this.codexWaits.get(session);
    if (!wait) return null;
    if ((O.commandStarted || 0) > wait.since || (this.codexOutputAt.get(O.id) || 0) > wait.since || (O.turnStart || 0) > wait.since) return null;
    return clip(redact(wait.command), 120) || 'a step';
  }

  // The command it has a shell run, when that's work. Where its records tell its turns (Codex, Antigravity), a shell
  // started before its last turn, or with none yet, is a server it keeps by it (an MCP server under `cmd /c npx …`), and
  // would show it working for good. A turn counts from a few seconds after the tool's start: one it resumed began earlier,
  // and the servers it starts with would pass for that turn's commands.
  otherCommand(O) {
    if (!O.command) return null;
    if (O.tool === 'Antigravity') return O.turnOpen === true && O.turnStart && O.commandStarted >= Math.max(O.turnStart, O.firstTs + 5000) ? O.command : null;
    if (O.tool !== 'Codex' && O.tool !== 'Cursor') return O.command;
    return O.turnOpen === true && O.turnStart && O.commandStarted >= Math.max(O.turnStart, O.firstTs + 5000) ? O.command : null;
  }

  // What it runs: a shell of its own right now, else the tool call its log has it on. Cursor's hooks name its call
  // exactly; the shell under it runs its command inside a wrapper of its own.
  otherRunning(O) {
    if (O.tool === 'Cursor' && O.call) return O.call.p;
    const command = this.otherCommand(O);
    return command ? { n: 'Bash', c: 'bash', l: command, t: O.commandSince || Date.now() } : O.call ? O.call.p : null;
  }

  // ----- the other AI tools' work, counted as Claude's is -----
  // Every panel Claude's calls fill (tool.mix, the ticker, research.feed, files.heat, session.log, the card's tools, web
  // and errors, the tokens) gets Codex's and Antigravity's too, from their own records: someone working only with one of
  // them saw them all empty. Each call, prompt or reply has a name of its own (`key`), so a record read again (another
  // conversation and back, the tool started again on the same one) counts nothing twice; only today's count, as
  // Claude's. `A`: the subagent it's from, if any ({ id }).

  // Whether `key` is new to the day's counts (`all`) and to the session's (`mine`); either way it's counted from here.
  otherOnce(O, key) {
    const all = !this.otherSeen.has(key), mine = !O.counted.has(key);
    this.otherSeen.add(key);
    O.counted.add(key);
    return { all, mine };
  }

  // A tool call (`p`: { n, c, l } as agyTool and codexCall make it), on `file` if it reads or edits one.
  otherTool(O, key, p, ts, file, A = null, shell = null) {
    if (!(ts >= this.day0) || this.otherCalls.has(key) && O.counted.has(key)) return;
    const c = p.c ?? 'plan';
    if (!O.counted.has(key)) {
      O.counted.add(key);
      O.tools += 1;
      O.byCat[c] = (O.byCat[c] || 0) + 1;
      if (c === 'web') O.web += 1;
      const sk = Math.floor(ts / 20_000);
      O.spark.set(sk, (O.spark.get(sk) || 0) + 1);
      this.stateDirty = true;
    }
    if (this.otherCalls.has(key)) return;
    this.otherCalls.set(key, { p, t: ts, done: false });
    const G = this.G;
    G.tools += 1;
    G.byCat[c] = (G.byCat[c] || 0) + 1;
    if (ts >= (G.lastByCat[c]?.t ?? 0)) G.lastByCat[c] = { l: p.l, t: ts, s: O.id };
    const mb = this.minute(ts);
    mb.tools += 1;
    mb.cats[c] = (mb.cats[c] || 0) + 1;
    this.ringPush(G.ticker, { id: key, t: ts, c, st: 'run', n: p.n }, 200);
    if (c === 'web') {
      G.web += 1;
      const r = { id: key, t: ts, s: O.id, kind: p.n === 'WebSearch' ? 'search' : 'fetch', l: p.l, m: '', ok: null, d: null, hosts: [] };
      if (A) r.a = A.id;
      this.ringPush(G.research, r, 60);
    }
    if (c === 'bash') {
      const r = { id: key, t: ts, s: O.id, l: p.l, cmd: p.l, ok: null, d: null };
      if (A) r.a = A.id;
      this.ringPush(G.shells, r, 40);
    }
    for (const f of Array.isArray(file) ? file : file ? [file] : []) this.touchFile(f, c === 'read' ? 'Read' : 'Edit', O, A, ts);
    // The files its shell command changes: worked out only for a call not seen yet (a subagent's log is read again whole).
    if (shell) this.touchShell(O.id, shell);
    this.emit(this.ev('tool', ts, O, A, { id: key, n: p.n, c, l: p.l }), true);
  }

  // A call over: a failed one counts as an error; the ticker, research.feed and session.log get how it went.
  otherResult(O, key, ok, ts, d, A = null) {
    if (O.counted.has(key) && !O.resulted.has(key)) {
      O.resulted.add(key);
      if (!ok) O.errors += 1;
    }
    const call = this.otherCalls.get(key);
    if (!call || call.done) return;
    call.done = true;
    const G = this.G;
    if (!ok) G.errors += 1;
    const tk = G.ticker.findLast((x) => x.id === key);
    if (tk) tk.st = ok ? 'ok' : 'err';
    const rs = G.research.findLast((x) => x.id === key);
    if (rs) Object.assign(rs, { ok, d: d ?? null });
    const sh = G.shells.findLast((x) => x.id === key);
    if (sh) Object.assign(sh, { ok, d: d ?? null });
    const extra = { id: key, ok, m: '', n: call.p.n, c: call.p.c ?? 'plan' };
    if (d != null) extra.d = d;
    this.emit(this.ev('result', ts, O, A, extra), true);
  }

  // A reply's tokens: the day's (the top bar, spend.ledger's line of the model, at no price: none is listed) and the card's.
  otherTokens(O, key, ts, i, o, r) {
    if (!(ts >= this.day0) || !(i + o + r > 0)) return;
    const { all, mine } = this.otherOnce(O, key);
    if (mine) {
      O.tok.in += i;
      O.tok.out += o;
      O.tok.cr += r;
      O.tokSeq = (O.tokSeq || 0) + 1;
      this.stateDirty = true;
    }
    if (!all) return;
    const G = this.G;
    G.tokIn += i;
    G.tokOut += o;
    G.tokCr += r;
    // Its own row in spend.ledger: keyed by the tool too, as another tool may name a model the same way.
    const mk = O.model || O.tool, row = `${O.tool}|${mk}`;
    let bm = G.byModel.get(row);
    if (!bm) G.byModel.set(row, (bm = { model: mk, tool: O.tool, priced: false, tokIn: 0, tokOut: 0, tokCr: 0, tokCw: 0, cost: 0, calls: 0 }));
    bm.tokIn += i;
    bm.tokOut += o;
    bm.tokCr += r;
    bm.calls += 1;
    this.minute(ts).tok += i + o + r;
    this.stateDirty = true;
  }

  // What the user asked, or what it answered, into session.log (a prompt counts as Claude's do).
  otherText(O, key, kind, text, ts) {
    const t = String(text || '').trim();
    if (!(ts >= this.day0) || !t) return;
    const { all, mine } = this.otherOnce(O, key);
    if (kind === 'prompt' && mine) O.prompts += 1;
    if (!all) return;
    if (kind === 'prompt') this.G.prompts += 1;
    this.emit(this.ev(kind, ts, O, null, { l: clip(redact(t), kind === 'prompt' ? 180 : 160) }), true);
  }

  // The model Antigravity's CLI runs on, as its log names it at the start and on each change ("Propagating selected model
  // override to backend: label="Gemini 3.8 Flash (High)""): the card's model and effort, and its context window for the
  // gauge (Gemini's 1M tokens, Claude's 200k), which its records don't give. Read again only when the log changes, its
  // last 256 KB (cli.log is the newest run's).
  readAgyModel(O, root) {
    const file = path.join(root, 'cli.log');
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return;
    }
    const mark = `${st.size}:${st.mtimeMs}`;
    if (O.agyLogMark === mark) return;
    O.agyLogMark = mark;
    const from = Math.max(0, st.size - (256 << 10));
    const buf = Buffer.alloc(st.size - from);
    try {
      const fd = fs.openSync(file, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, from);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }
    const all = [...buf.toString('utf8').matchAll(/selected model override to backend: label="([^"]+)"/g)];
    if (!all.length) return;
    const label = all[all.length - 1][1];
    const m = /^(.*?)\s*\((low|medium|high|xhigh|max|thinking)\)\s*$/i.exec(label);
    const model = m ? m[1] : label, effort = m ? m[2].toLowerCase() : '';
    const window = /gemini|argon/i.test(model) ? 1_048_576 : 200_000;
    if (model !== O.model || effort !== O.effort || window !== O.ctxMax) {
      O.model = model;
      O.effort = effort;
      O.ctxMax = window;
      this.stateDirty = true;
    }
  }

  // Antigravity's own records (~/.gemini/antigravity-cli), as the Mac engine reads them: its newest conversation in this
  // folder from conversation_summaries.db (its title and run status: RUNNING or BUSY while it works, IDLE once it's the
  // user's turn); that conversation's transcript.jsonl for the prompt, the context and its last reply's tool calls; and
  // its own database (conversations\<id>.db) for the steps not over yet, which the transcript only gets once they're
  // done: the tool call that runs, or one WAITING for the user's permission. Its subagents (the conversation's children)
  // show as Claude's do. Its screen redrawing while the user types is no work.
  readAntigravity(O, cwd, now) {
    const root = path.join(HOME, '.gemini', 'antigravity-cli');
    this.readAgyModel(O, root);
    this.readAgyConfirmations(O, root);
    const db = agyOpen(path.join(root, 'conversation_summaries.db'));
    if (!db) return;
    try {
      const sameDir = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
      const claimed = new Set();
      let sharedFolder = false;
      for (const other of this.others.values()) {
        if (other === O || other.tool !== 'Antigravity' || other.endedAt !== 0) continue;
        if (other.convId) claimed.add(other.convId);
        if (other.cwd && sameDir(other.cwd, cwd)) sharedFolder = true;
      }
      let stickyId = O.convId && !claimed.has(O.convId) ? O.convId : null;
      const tabMeta = O.hostTab && this.chatMeta ? this.chatMeta(O.hostTab) : null;
      if (tabMeta && tabMeta.sessionId && !claimed.has(tabMeta.sessionId)) stickyId = tabMeta.sessionId;
      // The conversation its CLI's log says it resumed, streamed, or sent the user's message to (exact PID match).
      const logged = this.agyTurns.get(O.id);
      if (logged && logged.conversation) stickyId = logged.conversation;
      const row = agyConversation(db, cwd, root, O.firstTs - 5000, O.cmd || '', claimed, stickyId);
      if (!row) {
        // Nothing sent from this folder yet: the user's turn (its screen redrawing is no work, as its CPU said).
        if (O.turnOpen !== false || O.convId != null) {
          O.turnOpen = false;
          O.transcriptOpen = false;
          if (O.runningBgTasks) O.runningBgTasks.clear();
          O.convId = null;
          this.stateDirty = true;
        }
        return;
      }
      const id = row.conversation_id;
      this.readAgyTranscript(O, root, id, now);
      const steps = agySteps(root, id, O.userStepIdx || 0, O.plan ? O.plan.idx : null);
      if (steps && steps.canceled) {
        O.transcriptOpen = false;
        if (O.runningBgTasks) O.runningBgTasks.clear();
      }
      const summaryOpen = /_(RUNNING|BUSY|CANCELING)$/.test(row.status || '');
      const stepsActive = !!(steps && steps.active);
      let open = summaryOpen || stepsActive || !!O.transcriptOpen || !!(O.runningBgTasks && O.runningBgTasks.size);
      let turn = this.agyTurns.get(O.id);
      // Antigravity 1.5.26 logs nothing when a turn ends (no doRefreshQuota): the turn its log began is over once its
      // summary went back to IDLE after the message was sent, and the transcript has that message and nothing open after
      // it. An IDLE written before the send (its CLI ignores that one too) or a transcript without the message yet ends
      // nothing. A turn it woke up for by itself (`[Sonar]`, a background task done) has no message of the user's: there
      // the transcript's SYSTEM_MESSAGE the wake-up brings stands for it.
      const began = turn && turn.wake ? O.wakeAt : O.turnStart;
      if (turn && turn.working === true && /_IDLE$/.test(row.status || '') && !open && (began || 0) >= turn.since - 2000) {
        const idleAt = parseISO(row.last_modified_time);
        if (idleAt > turn.since) {
          turn = { working: false, since: idleAt, conversation: turn.conversation };
          this.agyTurns.set(O.id, turn);
        }
      }
      if (turn && turn.working === true) open = true;
      else if (turn && turn.working === false && Date.now() - turn.since >= 700) {
        // Its CLI is back at its prompt (a declined tool's ERROR or a background step's RUNNING in the transcript say
        // nothing then): it still works on what it goes on with by itself, a timer it set or a background task at work
        // ("I'll share the plan once that's done"), as its database tells (agyPendingWork).
        open = agyPendingWork(root, id, now, O.childCpuAt || 0, O.procs || null);
        O.transcriptOpen = false;
        if (O.runningBgTasks) O.runningBgTasks.clear();
      }
      const nextTitle = clip(redact(row.title || row.preview || O.prompt || ''), 90);
      if (O.turnOpen !== open || O.title !== nextTitle || O.convId !== id) {
        O.turnOpen = open;
        O.title = nextTitle;
        O.convId = id;
        this.stateDirty = true;
      }
      if (!open && O.plan) this.closeAgyCalls(O, id, O.plan, root, null);
      // What runs, or waits for the user, right now: its steps not over yet, and what its CLI shows.
      const was = `${O.call ? O.call.p.l : ''}|${O.waitsForUser}`;
      const confirm = this.agyConfirms.get(O.id);
      const shown = confirm ? confirm.pending : null;
      if (!open) {
        O.call = null;
        O.waitsForUser = false;
        // A turn over asks nothing any more.
        if (confirm) confirm.pending = null;
      } else {
        O.stepsKnown = !!steps;
        if (steps) {
          const p = O.plan ? agyCall(O.plan, steps.waiting ?? steps.open) : null;
          if (p) O.call = { id: '', p };
          // The CLI's own log says when it shows a confirmation, for any tool (writing a file outside the workspace asks
          // too); without it, a waiting step of a tool that isn't a read, a search or an edit.
          const canWait = O.call && O.call.p ? !['read', 'search', 'edit'].includes(O.call.p.c) : true;
          O.waitsForUser = !!shown || (steps.waiting != null && canWait);
          const asked = shown && O.plan ? agyCall(O.plan, shown.step) : null;
          if (asked) O.call = { id: '', p: asked };
        } else {
          O.waitsForUser = !!shown;
        }
      }
      if (was !== `${O.call ? O.call.p.l : ''}|${O.waitsForUser}`) this.stateDirty = true;
      this.readAntigravityAgents(O, db, id, root, now);
    } finally {
      agyClose(db);
    }
  }

  // The calls of a conversation's last reply still open once it has stopped (its turn over, or a subagent the session
  // killed): their steps never reached its transcript, so its own database says how they ended (3 done, 6 canceled; 1, 2,
  // 8, 9 and 11 haven't yet).
  closeAgyCalls(O, id, plan, root, A) {
    const keys = plan.calls.map((_, k) => `agy:${id}:${plan.idx}:${k}`);
    const open = (key) => {
      const c = this.otherCalls.get(key);
      return c && !c.done;
    };
    if (!keys.some(open)) return;
    const db = agyOpen(path.join(root, 'conversations', `${id}.db`));
    if (!db) return;
    let rows = [];
    try {
      rows = db.prepare(`SELECT idx, status FROM steps WHERE idx > ${Number(plan.idx) || 0} AND status NOT IN (0, 1, 2, 8, 9, 11)`).all();
    } catch {
    } finally {
      agyClose(db);
    }
    const ended = new Map(rows.map((r) => [Number(r.idx), Number(r.status)]));
    keys.forEach((key, k) => {
      const status = ended.get(plan.idx + 1 + k);
      if (open(key) && status != null) this.otherResult(O, key, status === 3, Date.now(), null, A);
    });
  }

  // What an Antigravity CLI's own log says, as it writes it the moment it happens: its turn (`Sending user message to
  // conversation <id>` starts one, as a background task's wake-up `[Sonar] Resolved active tags` does; the first
  // `doRefreshQuota:` after it, not a forced one, ends it, as `Cancelling …` does: true of every turn end across 13 logs,
  // a declined tool's too, and never mid-turn), and the confirmation or question it shows (`Surfacing tool
  // confirmation: "WriteFile" at step 4`, `Surfacing ask_question at step 7`) until the user answers. Its log is the one
  // whose language server's start names its pid ("Starting language server process with pid 17732", its first line or
  // one of the first few), read from the start once; one
  // named for a time before the CLI started (cli-20261111_015629.log) is an earlier run's and isn't opened.
  readAgyConfirmations(O, root) {
    let c = this.agyConfirms.get(O.id);
    if (!c) {
      const dir = path.join(root, 'log'), tag = `with pid ${O.pid}`;
      let names = [];
      try {
        names = fs.readdirSync(dir).filter((n) => /^cli-.*\.log$/.test(n)).sort().reverse();
      } catch {
        return;
      }
      const born = (n) => {
        const m = /^cli-(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)/.exec(n);
        return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : Infinity;
      };
      const name = names.find((n) => {
        if (born(n) < (O.firstTs || 0) - 120_000) return false;
        const head = Buffer.alloc(4096);
        let got = 0;
        try {
          const fd = fs.openSync(path.join(dir, n), 'r');
          try {
            got = fs.readSync(fd, head, 0, head.length, 0);
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          return false;
        }
        // The line that starts its language server names it: the first one, unless something came before it (`--model`
        // with a model its config doesn't list writes two lines first).
        return head
          .subarray(0, got)
          .toString('utf8')
          .split('\n')
          .slice(0, 12)
          .map((l) => l.replace(/\r$/, ''))
          .some((l) => l.includes('Starting language server process') && (l.endsWith(tag) || l.includes(`${tag} `)));
      });
      if (!name) return;
      c = { log: path.join(dir, name), offset: 0, pending: null };
      this.agyConfirms.set(O.id, c);
      this.agyTurns.set(O.id, { working: null, since: 0, conversation: null });
    }
    let st;
    try {
      st = fs.statSync(c.log);
    } catch {
      return;
    }
    if (st.size <= c.offset) return;
    const from = Math.max(c.offset, st.size > 2 << 20 ? st.size - (2 << 20) : 0);
    const buf = Buffer.alloc(st.size - from);
    try {
      const fd = fs.openSync(c.log, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, from);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return;
    c.offset = from + end + 1;
    let turn = this.agyTurns.get(O.id) || { working: null, since: 0, conversation: null };
    const mark = () => (c.pending ? `${c.pending.step}:${c.pending.tool}` : '');
    const was = mark(), wasTurn = turn.working, wasConv = turn.conversation;
    for (const raw of buf.subarray(0, end).toString('utf8').split('\n')) {
      const line = raw.replace(/\r$/, '');
      const at = glogTime(line) ?? Date.now();
      let m;
      if ((m = /Sending user message to conversation ([^\s(]+)/.exec(line))) {
        turn = { working: true, since: at, conversation: m[1] };
      } else if ((m = /(?:Streaming conversation|Starting conversation update stream for|Full redraw completed \(RerenderAll\) for conversation) ([0-9a-fA-F-]{36})/.exec(line))) {
        if (turn.conversation !== m[1]) turn = { ...turn, since: turn.since || at, conversation: m[1] };
      } else if (line.includes('[Sonar] Resolved active tags') && turn.working !== true) {
        turn = { working: true, since: at, conversation: turn.conversation, wake: true };
      } else if ((m = /Surfacing tool confirmation: "([^"]*)"(?:.*? at step (\d+))?/.exec(line))) {
        c.pending = { step: m[2] != null ? Number(m[2]) : -1, tool: m[1], since: at };
      } else if ((m = /Surfacing ask_question at step (\d+)/.exec(line))) {
        c.pending = { step: Number(m[1]), tool: 'a question', since: at };
      } else if (/Responding to tool confirmation|\] Tool confirmation for conversation|cleared pending tool confirmation|Responding to pending ask_question|AskQuestion response for conversation|cancelled ask_question|AskQuestion cancelled/.test(line)) {
        c.pending = null;
      } else if (
        turn.working === true &&
        ((line.includes('] doRefreshQuota:') && !line.includes('force=true') && !line.includes('not logged in')) ||
          line.includes('Cancelling in-progress response') || line.includes('] Cancelling conversation '))
      ) {
        turn = { working: false, since: at, conversation: turn.conversation };
        c.pending = null;
      }
    }
    this.agyTurns.set(O.id, turn);
    if (was !== mark() || wasTurn !== turn.working || wasConv !== turn.conversation) this.stateDirty = true;
    // Queued input goes out a moment after a turn ends: an idle that short is no turn of the user's. Look again then.
    if (turn.working === false && Date.now() - turn.since < 700 && !this.agyAgainTimer) {
      this.agyAgainTimer = setTimeout(() => {
        this.agyAgainTimer = null;
        this.agyChanged();
      }, 750);
    }
  }

  // The conversation's transcript, read on from where it was (a new conversation: from the start): the prompt, the
  // context, its last reply's tool calls (the last of them runs until a step is over, when its steps can't be read), and
  // the subagents it started.
  readAgyTranscript(O, root, id, now) {
    const file = path.join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    if (O.log !== file) {
      O.log = file;
      O.logOffset = 0;
      O.plan = null;
      O.transcriptOpen = false;
      O.userStepIdx = 0;
      O.wakeAt = 0;
      O.runningBgTasks = new Set();
    }
    O.runningBgTasks = O.runningBgTasks || new Set();
    const lines = readNewLines(O);
    for (const j of lines) {
      const step = j.status || '';
      const ts = parseISO(j.created_at) || now;
      const idx = Number(j.step_index) || 0;
      if (j.type === 'USER_INPUT') {
        O.turnStart = ts;
        O.userStepIdx = idx;
        O.transcriptOpen = true;
        O.runningBgTasks.clear();
        O.prompt = clip(agyRequest(j.content), 200);
        this.otherText(O, `agy:${id}:${idx}:in`, 'prompt', agyRequest(j.content), ts);
        O.call = null;
        O.plan = null;
      } else if (j.type === 'PLANNER_RESPONSE') {
        if (j.input_tokens != null) O.ctx = (Number(j.input_tokens) || 0) + (Number(j.cache_read_tokens) || 0);
        this.otherTokens(O, `agy:${id}:${idx}:tok`, ts, Number(j.input_tokens) || 0, Number(j.output_tokens) || 0, Number(j.cache_read_tokens) || 0);
        if (typeof j.content === 'string') this.otherText(O, `agy:${id}:${idx}:say`, 'say', j.content, ts);
        // A reply that calls tools: they run (or wait) next, a step each.
        const calls = Array.isArray(j.tool_calls) ? j.tool_calls : [];
        O.plan = calls.length ? { idx, calls, ts } : null;
        O.call = calls.length ? { id: '', p: agyTool(calls[calls.length - 1], ts) } : null;
        O.transcriptOpen = calls.length > 0 || O.runningBgTasks.size > 0;
        calls.forEach((call, k) => {
          const p = agyTool(call, ts);
          const command = agyCommand(call, p.c);
          this.otherTool(O, `agy:${id}:${idx}:${k}`, p, ts, agyFile(call, p.c), null, command ? () => commandFiles(command, O.cwd) : null);
        });
      } else {
        if (j.type === 'SYSTEM_MESSAGE' && typeof j.content === 'string') {
          const m = /task-\d+/.exec(j.content);
          if (m) O.runningBgTasks.delete(m[0]);
          O.transcriptOpen = true;
          // What a turn it wakes up for by itself begins with (readAntigravity).
          O.wakeAt = ts;
        } else {
          if (step === 'RUNNING' && typeof j.content === 'string') {
            const m = /task-\d+/.exec(j.content);
            if (m) O.runningBgTasks.add(m[0]);
          }
          // A tool the user declined ends the turn there, with no reply after it.
          O.transcriptOpen = step !== 'CANCELED' && !(step === 'ERROR' && String(j.content || '').includes('user denied permission'));
        }
        // A tool's own step: done, it no longer waits; still running or waiting, it does. Its call's result counts.
        if (['DONE', 'ERROR', 'CANCELED'].includes(step)) {
          O.call = null;
          const k = O.plan && j.type !== 'SYSTEM_MESSAGE' ? idx - O.plan.idx - 1 : -1;
          if (k >= 0 && k < O.plan.calls.length) this.otherResult(O, `agy:${id}:${O.plan.idx}:${k}`, step === 'DONE', ts, agyDuration(j.content));
        }
        // One that started subagents says which, in the order the call asked for them (their roles, prompts).
        const call = O.plan && agyPlanned(O.plan, idx);
        if (!call || call.name !== 'invoke_subagent' || typeof j.content !== 'string') continue;
        const args = call.args || {};
        const listed = agyValue(args.Subagents);
        const asked = Array.isArray(listed) && listed.length ? listed : [args];
        const children = [...j.content.matchAll(/"conversationId"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
        O.agentRoles = O.agentRoles || new Map();
        children.forEach((child, k) => {
          const spec = asked[Math.min(k, asked.length - 1)] || {};
          O.agentRoles.set(child, { role: agyArg(spec.Role) || '', prompt: agyArg(spec.Prompt) || '' });
        });
      }
    }
    if (lines.length) this.stateDirty = true;
  }

  // Antigravity's subagents: its conversation's children in conversation_summaries.db, each running or done, with its
  // role, what it was asked and the tool it's on (its steps; its transcript, read again when it changes), as Claude's
  // subagents are shown. One waiting for the user's permission is the session's wait.
  readAntigravityAgents(O, db, parent, root, now) {
    let rows = [];
    try {
      rows = db.prepare('SELECT conversation_id, title, status, agent_name, killed FROM conversation_summaries WHERE parent_conversation_id = ? ORDER BY last_modified_time DESC LIMIT 12').all(parent);
    } catch {
      return;
    }
    O.agentLogs = O.agentLogs || new Map();
    const views = [], seen = new Set();
    let waiting = null;
    for (const r of rows) {
      const id = r.conversation_id, title = r.title || '', agent = r.agent_name || '';
      seen.add(id);
      const killed = Number(r.killed) === 1;
      const file = path.join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {}
      // Running: its summary says so, or it goes on by itself though its turn is over (its summary says IDLE then), as a
      // subagent that set a `schedule` timer or waits on a background task does (agyPendingWork): its parent's planet
      // must not park meanwhile. One that hasn't written for six hours isn't looked into.
      let running = /_(RUNNING|BUSY)$/.test(r.status || '') && !killed;
      if (!running && !killed && now - mtime < 360 * MIN) running = agyPendingWork(root, id, now, O.childCpuAt || 0, O.procs || null);
      let log = O.agentLogs.get(id);
      if (!log || log.mtime !== mtime) {
        log = agyLog(file, mtime, id);
        O.agentLogs.set(id, log);
        this.stateDirty = true;
        // Its calls and tokens count as the session's, as a Claude subagent's do.
        const A = { id };
        for (const u of log.usage) this.otherTokens(O, u.key, u.ts, u.i, u.o, u.r);
        for (const c of log.calls) this.otherTool(O, c.key, c.p, c.ts, c.file, A, c.command ? () => commandFiles(c.command, O.cwd) : null);
        for (const r of log.results) this.otherResult(O, r.key, r.ok, r.ts, r.d, A);
      }
      if (!running && log.plan) this.closeAgyCalls(O, id, log.plan, root, { id });
      // Done more than 15 minutes ago: off the list, as Claude's.
      if (!running && now - mtime >= 15 * MIN) continue;
      let call = null, waits = false;
      if (running && log.plan) {
        const steps = agySteps(root, id, log.plan.idx, log.plan.idx);
        if (steps) {
          call = agyCall(log.plan, steps.waiting ?? steps.open);
          const canWait = call ? !['read', 'search', 'edit'].includes(call.c) : true;
          waits = steps.waiting != null && canWait;
        } else call = agyTool(log.plan.calls[log.plan.calls.length - 1], log.plan.ts);
      }
      if (waits && !waiting) waiting = call || { n: 'Agent', c: 'agent', l: 'a step', t: now };
      const asked = O.agentRoles && O.agentRoles.get(id);
      const firstLine = ((asked && asked.prompt) || log.prompt).split(/\r?\n/)[0];
      const desc = [asked && asked.role, title, firstLine, agent].find((x) => x) || 'subagent';
      views.push({
        id, sid: O.id, desc: clip(desc, 90), type: agent === 'self' ? '' : agent, model: O.model || '', bg: true, running,
        firstTs: log.firstTs || mtime, lastTs: Math.max(log.lastTs, mtime), tools: log.tools, errors: log.errors, web: log.web, cost: 0,
        tok: { in: log.tokIn, out: log.tokOut, cr: log.tokCache, cw: 0 }, pending: call ? [call] : [], loop: false,
        ...(call && { last: call }),
      });
    }
    for (const id of [...O.agentLogs.keys()]) if (!seen.has(id)) O.agentLogs.delete(id);
    const key = (list) => (list || []).map((a) => `${a.id}${a.running}${a.last ? a.last.l : ''}`).join('|');
    if (key(views) !== key(O.agents) || (waiting && waiting.l) !== (O.agentWaiting && O.agentWaiting.l)) this.stateDirty = true;
    O.agents = views;
    O.agentWaiting = waiting;
  }

  // Codex's own log (CODEX_HOME\sessions\<date>\rollout-….jsonl), as the Mac engine reads it: its turn open or over,
  // the tool call it's on, the prompt, the context and the model. Matched to the process by folder and start, looked for
  // again every 30 s until found; read on from where it was.
  readCodexLog(O, cwd, started, now) {
    if (!O.log && now - (O.logChecked || 0) > 30_000) {
      O.logChecked = now;
      const claimed = new Set([...this.others.values()].filter((x) => x !== O && x.endedAt === 0 && x.log).map((x) => x.log));
      const found = codexLog(cwd, started, claimed);
      if (found) {
        O.log = found;
        O.logOffset = 0;
      }
    }
    if (!O.log) return;
    let st;
    try {
      st = fs.statSync(O.log);
    } catch {
      return;
    }
    if (st.size <= (O.logOffset || 0)) return;
    const from = Math.max(O.logOffset || 0, st.size > 2 << 20 ? st.size - (2 << 20) : 0);
    const fd = fs.openSync(O.log, 'r');
    const buf = Buffer.alloc(st.size - from);
    try {
      fs.readSync(fd, buf, 0, buf.length, from);
    } finally {
      fs.closeSync(fd);
    }
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return;
    O.logOffset = from + end + 1;
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      const p = j && j.payload;
      if (!p || typeof p !== 'object') continue;
      const ts = parseISO(j.timestamp) || now;
      // A line's own name for the day's counts: its log, and when in it. A turn's prompt and answers are named by the
      // turn and what they say: Codex writes each as an event, as an item, or (some versions) both.
      const at = `codex:${O.log}:${j.timestamp}`, turn = `codex:${O.log}:turn${O.turns || 0}`;
      if (j.type === 'event_msg') {
        if (p.type === 'task_started') {
          O.turnOpen = true;
          O.turnStart = ts;
          O.call = null;
          O.turns = (O.turns || 0) + 1;
        } else if (p.type === 'task_complete' || p.type === 'turn_aborted') {
          O.turnOpen = false;
          O.call = null;
        } else if (p.type === 'item_completed' && p.item && p.item.type === 'UserMessage') {
          const text = (p.item.content || []).map((c) => c && c.text).find(Boolean);
          if (text) {
            O.prompt = clip(text, 200);
            this.otherText(O, `${turn}:in`, 'prompt', text, ts);
          }
        } else if (p.type === 'item_completed' && p.item && p.item.type === 'AgentMessage') {
          // Its answer, as newer Codex writes it (older ones: agent_message).
          const text = (p.item.content || []).map((c) => c && c.text).find(Boolean);
          if (text) this.otherText(O, `${turn}:say:${text}`, 'say', text, ts);
        } else if (p.type === 'user_message' && typeof p.message === 'string' && p.message.trim()) {
          // Older Codex logs (0.10x, still what many Windows users run) write the prompt this way.
          O.prompt = clip(p.message.trim(), 200);
          this.otherText(O, `${turn}:in`, 'prompt', p.message, ts);
        } else if (p.type === 'agent_message' && typeof p.message === 'string') {
          this.otherText(O, `${turn}:say:${p.message}`, 'say', p.message, ts);
        } else if (p.type === 'token_count') {
          const u = p.info && p.info.last_token_usage;
          if (u) {
            O.ctx = Number(u.input_tokens) || 0;
            // Its input counts the cached part too: the rest is what was new.
            const cached = Number(u.cached_input_tokens) || 0;
            const total = p.info.total_token_usage;
            const mark = total ? JSON.stringify(Object.keys(total).sort().map((k) => [k, total[k]])) : null;
            if (mark === null || mark !== O.codexTokenTotal) {
              this.otherTokens(O, `${at}:tok`, ts, Math.max(0, (Number(u.input_tokens) || 0) - cached), Number(u.output_tokens) || 0, cached);
            }
            O.codexTokenTotal = mark;
          }
          if (p.info && p.info.model_context_window) O.ctxMax = Number(p.info.model_context_window) || 0;
        } else if (p.type === 'thread_settings_applied' && p.thread_settings && p.thread_settings.model) {
          O.model = String(p.thread_settings.model);
        }
      } else if (j.type === 'session_meta' || j.type === 'turn_context') {
        // The folder its latest turn runs in, which a patch's relative file names are from.
        if (typeof p.cwd === 'string' && p.cwd) O.codexCwd = p.cwd;
        // Older Codex logs give the model with every turn instead.
        if (j.type === 'turn_context' && typeof p.model === 'string' && p.model) O.model = p.model;
      } else if (j.type === 'response_item' && typeof p.type === 'string') {
        const key = `codex:${p.call_id || at}`;
        if (p.type.endsWith('_call_output')) {
          if (O.call && O.call.id === p.call_id) O.call = null;
          this.codexOutputAt.set(O.id, Math.max(this.codexOutputAt.get(O.id) || 0, ts));
          const call = this.otherCalls.get(key);
          this.otherResult(O, key, codexOk(p.output), ts, call ? Math.max(0, ts - call.t) : null);
        } else if (p.type === 'web_search_call') {
          // Logged once the search is over, with no output line to end it: nothing left running.
          const call = codexCall(p.type, p, ts);
          this.otherTool(O, key, call, ts);
          if (p.status !== 'completed') O.call = { id: p.call_id || '', p: call };
          else this.otherResult(O, key, true, ts, null);
        } else if (p.type.endsWith('_call')) {
          const call = codexCall(p.name || p.type, p, ts);
          O.call = { id: p.call_id || '', p: call };
          // Today's Codex runs its tools inside an `exec` script (tools.apply_patch, tools.exec_command): a patch or a
          // command is looked for in any call, not only in one named for it.
          // Only today's: a log's first read goes back up to 2 MB, and each call's arguments would be parsed for nothing.
          const { files, shell } = ts >= this.day0 ? codexChanges(p, O.codexCwd || O.cwd) : { files: null, shell: null };
          this.otherTool(O, key, call, ts, files, null, shell);
        }
      }
    }
    this.stateDirty = true;
  }

  // ----- Cursor (cursor-agent): its hooks' events -----

  // A Cursor seen for the first time (the Mac's pollOthers): its hooks go in now too (it may have been installed after the
  // app started; main.js does it only for the app's usual profile). With its hooks in, its turns are told exactly: idle
  // until one begins (its CPU, 2-3 % always, says nothing); not for one that began before they went in, which never read
  // them, and whose CPU is all there is. `--resume <id>` starts in that chat, and Cursor fires no sessionStart for it.
  newCursorSession(O, a) {
    cursorFresh(O);
    // A Cursor seen with no limit shown (no login when it was last asked, maybe made just now): ask again at once.
    if (!this.cursorUsage && !this.cursorUsagePending) this.cursorUsageNext = 0;
    try {
      this.installCursorHooks();
    } catch (e) {
      report(e);
    }
    const at = this.cursorHooks.installedAt();
    if (at != null && at < a.started) O.turnOpen = false;
    const w = [...String(a.cmd || '').matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
    const i = w.findIndex((x) => x === '--resume' || x.startsWith('--resume='));
    const id = i < 0 ? '' : w[i].startsWith('--resume=') ? w[i].slice(9) : w[i + 1] || '';
    if (/^[A-Za-z0-9._-]{8,128}$/.test(id)) {
      O.convId = id;
      O.log = this.cursorHooks.log(id);
      // From this process's own start: a turn it is in the middle of still counts.
      O.logOffset = this.cursorHooks.offset(O.log, a.started - 2000);
    }
  }

  // Cursor's hooks events for the conversation this cursor-agent is in (the Mac's readCursorEvents): the turn open or over,
  // the prompt, the tools it calls and their results, its subagents, its tokens. The conversation is the one its process
  // last announced; a new one (`/new`, a resume) starts the reading again.
  readCursorEvents(O) {
    if (!O.cursorSubs) cursorFresh(O);
    const conv = this.cursorHooks.conversation(O.pid, O.firstTs);
    if (conv && conv !== O.convId) {
      O.convId = conv;
      O.log = this.cursorHooks.log(conv);
      O.logOffset = 0;
      O.turnOpen = false;
      O.call = null;
      cursorFresh(O);
      O.agents = [];
      O.title = '';
      O.prompt = '';
      this.stateDirty = true;
    }
    if (!O.log) return;
    // Its transcript first, once it's known: it says which server an MCP call goes to, the hook's own event doesn't.
    if (O.cursorTrOffset.size) this.readCursorTranscripts(O);
    const read = cursorLines(O.log, O.logOffset || 0);
    O.logOffset = read.offset;
    for (const j of read.lines) this.applyCursorEvent(O, j, null);
    this.readCursorSubFiles(O);
    this.readCursorTranscripts(O);
    this.readCursorTitle(O);
    const now = Date.now(), views = [];
    for (const s of [...O.cursorSubs.values()].sort((a, b) => a.start - b.start)) {
      // Finished more than 15 minutes ago: off the list, as Claude's.
      if (s.ended && now - s.last >= 15 * MIN) continue;
      const v = {
        id: s.id, sid: O.id, desc: s.desc || s.type || 'subagent', type: s.type, model: s.model || O.model || '', bg: s.background,
        running: !s.ended, parked: false, ended: s.ended, firstTs: s.start, lastTs: s.last, tools: s.tools, errors: s.errors, web: s.web,
        cost: 0, tok: { in: s.tokIn, out: s.tokOut, cr: s.tokCache, cw: 0 }, pending: s.call ? [s.call.p] : [], loop: false,
      };
      if (s.call) v.last = s.call.p;
      views.push(v);
    }
    const key = (list) => (list || []).map((a) => `${a.id}${a.running}${a.ended}${a.last ? a.last.l : ''}${a.tools}`).join('|');
    if (key(views) !== key(O.agents)) this.stateDirty = true;
    O.agents = views;
  }

  // One hooks event (the Mac's applyCursorEvent); `sub` is the subagent whose own file it is from.
  applyCursorEvent(O, j, sub) {
    const e = str(j.e), p = j.p;
    if (!e || !isObj(p)) return;
    const ts = typeof j.t === 'number' && j.t > 0 ? j.t : Date.now();
    const gen = str(p.generation_id) || '';
    const A = sub ? { id: sub } : null;
    const S = sub ? O.cursorSubs.get(sub) : null;
    // Its hooks call the model it picks for itself "default": the TUI says Auto.
    if (!sub && typeof p.model === 'string' && p.model && p.model !== 'unknown') O.model = p.model === 'default' ? 'auto' : p.model;
    if (S) S.last = Math.max(S.last, ts);
    const turnKey = `cursor:${gen || `${O.convId || ''}:${Math.trunc(ts)}`}`;
    switch (e) {
      case 'sessionStart':
        if (O.turnOpen == null) O.turnOpen = false;
        break;
      case 'beforeSubmitPrompt': {
        if (sub) break;
        this.closeCursorWeb(O, ts);
        O.turnOpen = true;
        O.turnStart = ts;
        O.call = null;
        O.turns = (O.turns || 0) + 1;
        const text = String(str(p.prompt) || '').trim();
        if (text) {
          O.prompt = clip(text, 200);
          this.otherText(O, `${turnKey}:in`, 'prompt', text, ts);
        }
        break;
      }
      case 'afterAgentResponse':
        if (!sub && typeof p.text === 'string') this.otherText(O, `${turnKey}:say:${createHash('sha1').update(p.text).digest('hex').slice(0, 16)}`, 'say', p.text, ts);
        break;
      case 'stop': {
        if (sub) break;
        O.turnOpen = false;
        O.call = null;
        this.closeCursorWeb(O, ts);
        // Its chat's meta.json, with the title Cursor gives it after the first turn, is looked for again now.
        if (!O.cursorMeta) O.cursorMetaLooked = 0;
        // The turn is over: a subagent still out (its result lost, or interrupted) isn't running any more.
        for (const s of O.cursorSubs.values()) if (!s.ended && !s.background) s.ended = true;
        // Its input counts the cache reads and writes too: what's left is new input (the writes are in it already).
        const cached = int(p.cache_read_tokens);
        const i = Math.max(0, int(p.input_tokens) - cached), o = int(p.output_tokens);
        if (i + o + cached > 0) this.otherTokens(O, `${turnKey}:tok`, ts, i, o, cached);
        break;
      }
      case 'sessionEnd':
        O.turnOpen = false;
        O.call = null;
        this.closeCursorWeb(O, ts);
        for (const s of O.cursorSubs.values()) s.ended = true;
        break;
      case 'preCompact':
        if (!sub) {
          O.ctx = int(p.context_tokens);
          O.ctxMax = int(p.context_window_size);
        }
        break;
      case 'preToolUse': {
        const id = str(p.tool_use_id);
        if (!id || cursorInternal(p)) break;
        const name = str(p.tool_name) || 'tool';
        const server = name.startsWith('MCP:') ? O.cursorMcpServer.get(name.slice(4)) || null : null;
        // A payload cut down by the hook program (a big file written) keeps its names at the top, not under tool_input.
        const { call, file } = cursorCall(name, isObj(p.tool_input) ? p.tool_input : p, ts, O.cwd, server);
        const key = `cursor:${id}`;
        const isNew = !O.counted.has(key);
        if (sub) {
          if (S) {
            S.call = { id, p: call };
            if (isNew) {
              S.tools += 1;
              if (call.c === 'web') S.web += 1;
            }
          }
        } else {
          O.call = { id, p: call };
          // A Task call is a subagent, running until its result.
          if (call.n === 'Task') {
            const input = isObj(p.tool_input) ? p.tool_input : {};
            const sid = createHash('sha1').update(id).digest('hex').slice(0, 8);
            const s = O.cursorSubs.get(sid) || cursorSub(sid);
            s.callId = id;
            if (typeof input.subagent_type === 'string') s.type = input.subagent_type;
            s.desc = clip(str(input.description) || String(str(input.prompt) || '').split(/\r?\n/)[0] || '', 90);
            if (typeof input.model === 'string' && input.model && input.model !== 'inherit') s.model = input.model;
            s.background = input.run_in_background === true;
            if (!s.start) s.start = ts;
            s.last = Math.max(s.last, ts);
            O.cursorSubs.set(sid, s);
          }
        }
        // Its edit tool reads the file first and writes it after, both under ONE call id: one edit, not a read and an edit.
        const old = this.otherCalls.get(key);
        if (old && old.p.c === 'read' && call.c === 'edit') {
          this.cursorReadBecameEdit(O, key, old, call, file, A);
        } else {
          if (file && call.c === 'read') O.cursorFiles.set(key, file);
          // A shell call's command, from the folder the hook names (or the chat's).
          let shell = null;
          if (call.c === 'bash') {
            const input = isObj(p.tool_input) ? p.tool_input : p;
            const dir = ['working_directory', 'workdir', 'cwd'].map((k) => (typeof input[k] === 'string' && input[k] ? input[k] : typeof p[k] === 'string' ? p[k] : '')).find(Boolean) || O.cwd;
            if (typeof input.command === 'string') shell = () => commandFiles(input.command, dir);
          }
          this.otherTool(O, key, call, ts, file, A, shell);
        }
        break;
      }
      case 'postToolUse':
      case 'postToolUseFailure': {
        const id = str(p.tool_use_id);
        if (!id || cursorInternal(p)) break;
        const key = `cursor:${id}`;
        if (sub) {
          if (S) {
            if (S.call && S.call.id === id) S.call = null;
            if (e === 'postToolUseFailure' && O.counted.has(key) && !O.resulted.has(key)) S.errors += 1;
          }
        } else {
          if (O.call && O.call.id === id) O.call = null;
          const s = [...O.cursorSubs.values()].find((x) => x.callId === id);
          if (s) {
            // The Task is over, and its result names the subagent's conversation.
            let out = null;
            try {
              out = typeof p.tool_output === 'string' ? JSON.parse(p.tool_output) : p.tool_output;
            } catch {}
            if (isObj(out)) {
              if (typeof out.agentId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(out.agentId)) s.conv = out.agentId;
              if (out.isBackground === true) s.background = true;
            }
            if (!s.background || e === 'postToolUseFailure') s.ended = true;
            s.last = Math.max(s.last, ts);
            s.call = null;
          }
        }
        const call = this.otherCalls.get(key);
        this.otherResult(O, key, e === 'postToolUse', ts, call ? Math.max(0, ts - call.t) : null, A);
        break;
      }
      default:
        break;
    }
    this.stateDirty = true;
  }

  // The Read and the Write Cursor fires for one edit call are the same call (one id): what was counted as a read of the
  // file becomes the edit it was part of, in the day's counts, the ticker, the files and on the map (the Mac's
  // cursorReadBecameEdit).
  cursorReadBecameEdit(O, key, old, p, file, A) {
    const ts = p.t, G = this.G;
    O.resulted.delete(key);
    O.byCat.read = Math.max(0, (O.byCat.read || 0) - 1);
    O.byCat.edit = (O.byCat.edit || 0) + 1;
    G.byCat.read = Math.max(0, (G.byCat.read || 0) - 1);
    G.byCat.edit = (G.byCat.edit || 0) + 1;
    const mb = this.minute(old.t);
    mb.cats.read = Math.max(0, (mb.cats.read || 0) - 1);
    mb.cats.edit = (mb.cats.edit || 0) + 1;
    const tk = G.ticker.findLast((x) => x.id === key);
    if (tk) Object.assign(tk, { c: 'edit', n: p.n, st: 'run' });
    const f = O.cursorFiles.get(key);
    if (f !== undefined) {
      O.cursorFiles.delete(key);
      const heat = G.files.get(f);
      if (heat) heat.r = Math.max(0, heat.r - 1);
    }
    if (ts >= (G.lastByCat.edit?.t ?? 0)) G.lastByCat.edit = { l: p.l, t: ts, s: O.id };
    // The read line on the map and in the log ends there, the edit starts under the same name.
    this.emit(this.ev('result', ts, O, A, { id: key, ok: true, m: '', n: old.p.n, c: old.p.c }), true);
    this.otherCalls.set(key, { p, t: ts, done: false });
    if (file) this.touchFile(file, 'Edit', O, A, ts);
    this.emit(this.ev('tool', ts, O, A, { id: key, n: p.n, c: p.c, l: p.l }), true);
    this.stateDirty = true;
  }

  // The web calls still open (their end isn't in any hook) end with the turn.
  closeCursorWeb(O, ts) {
    for (const [key, open] of O.cursorWebOpen) {
      this.otherResult(O, key, true, ts, Math.max(0, ts - open.start), open.aid ? { id: open.aid } : null);
      const s = open.aid && O.cursorSubs.get(open.aid);
      if (s) s.call = null;
    }
    O.cursorWebOpen.clear();
    if (O.call && O.call.p.c === 'web') O.call = null;
  }

  // A subagent's own tool events (the Mac's readCursorSubFiles): Cursor runs it as a conversation of its own, in an event
  // file of the same cursor-agent process (each event names it) that begins with a tool call, not a session. Its file goes
  // to the Task call whose result names it (agentId), or while that is out, to the oldest Task call without one.
  readCursorSubFiles(O) {
    const subs = [...O.cursorSubs.values()];
    if (!subs.some((s) => !s.ended || s.background) && !O.cursorSubFiles.size) return;
    let names = [];
    try {
      names = fs.readdirSync(this.cursorHooks.dir).filter((n) => n.endsWith('.jsonl'));
    } catch {}
    for (const name of names) {
      const file = path.join(this.cursorHooks.dir, name);
      if (file === O.log || O.cursorSubFiles.has(file) || O.cursorSkip.has(file)) continue;
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (st.mtimeMs < O.firstTs) continue;
      const first = cursorFirstLine(file);
      // Its first line not written whole yet: looked at again next time.
      if (first === null) continue;
      if (!first || first.agent !== O.pid || first.e !== 'preToolUse') {
        O.cursorSkip.add(file);
        continue;
      }
      O.cursorSubFiles.set(file, typeof first.t === 'number' ? first.t : st.mtimeMs);
    }
    // Which subagent each file is: by the Task result's agentId, else in order.
    const owned = new Set(subs.filter((s) => s.conv).map((s) => this.cursorHooks.log(s.conv)));
    const free = [...O.cursorSubFiles.entries()].sort((a, b) => a[1] - b[1]).map(([f]) => f).filter((f) => !owned.has(f));
    for (const s of subs.sort((a, b) => a.start - b.start)) if (!s.conv && free.length) s.conv = path.basename(free.shift(), '.jsonl');
    for (const s of O.cursorSubs.values()) {
      if (!s.conv) continue;
      const read = cursorLines(this.cursorHooks.log(s.conv), s.offset);
      s.offset = read.offset;
      for (const j of read.lines) this.applyCursorEvent(O, j, s.id);
      // A background one has no result at its end: quiet for two minutes, it's over.
      if (s.background && !s.ended && Date.now() - s.last > 2 * MIN) s.ended = true;
    }
  }

  // The folder of a Cursor chat's transcripts (projects\<folder>\agent-transcripts\<id>): under its folder's name with
  // every other character a dash, else looked for under every project (every 10 s at most), and kept once found.
  cursorTranscriptDir(O) {
    if (!O.convId || !O.cwd) return null;
    if (O.cursorTrBase) return O.cursorTrBase;
    const projects = path.join(this.cursorDir, 'projects');
    const guess = path.join(projects, cursorProjectSlug(O.cwd), 'agent-transcripts', O.convId);
    if (fs.existsSync(guess)) return (O.cursorTrBase = guess);
    const now = Date.now();
    if (now - O.cursorTrLooked < 10_000) return null;
    O.cursorTrLooked = now;
    let names = [];
    try {
      names = fs.readdirSync(projects);
    } catch {}
    for (const n of names) {
      const dir = path.join(projects, n, 'agent-transcripts', O.convId);
      if (fs.existsSync(dir)) return (O.cursorTrBase = dir);
    }
    return null;
  }

  // Web calls (WebSearch, WebFetch) fire no hook at all in Cursor (the Mac's readCursorTranscripts). They are in its
  // transcript of the chat, which it writes as it goes (agent-transcripts\<chat id>\<chat id>.jsonl, a subagent's under
  // subagents\) as a CallDynamicTool of the `cursor` namespace: read from there, each named by where its line starts.
  // The transcript has no times and no results: a call began when its line was first seen, and ended when the next line
  // came or the turn did.
  readCursorTranscripts(O) {
    const base = this.cursorTranscriptDir(O);
    if (!base) return;
    const files = [[path.join(base, `${O.convId}.jsonl`), O.convId, null]];
    for (const s of O.cursorSubs.values()) if (s.conv) files.push([path.join(base, 'subagents', `${s.conv}.jsonl`), s.conv, s.id]);
    const now = Date.now();
    for (const [file, owner, aid] of files) {
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (!st.size) continue;
      // First time this process sees the file (the app was reopened, Cursor was found running, a chat was resumed): what's
      // in it is history, not live. Only the turn in progress counts, from the last prompt line on, at that turn's start,
      // and its calls are over at once: nothing replays beams or waits for a result.
      const first = !O.cursorTrOffset.has(file);
      const offset = O.cursorTrOffset.get(file) || 0;
      if (st.size <= offset) {
        O.cursorTrOffset.set(file, offset);
        continue;
      }
      const from = Math.max(offset, st.size > 2 << 20 ? st.size - (2 << 20) : 0);
      const buf = Buffer.alloc(st.size - from);
      const fd = fs.openSync(file, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, from);
      } finally {
        fs.closeSync(fd);
      }
      const end = buf.lastIndexOf(0x0a);
      if (end < 0) continue;
      O.cursorTrOffset.set(file, from + end + 1);
      // Each line with the byte offset it starts at: the name of its calls (a resumed chat counts from where it is).
      let lines = [];
      for (let off = 0; off <= end; ) {
        const nl = buf.indexOf(0x0a, off);
        if (nl < 0 || nl > end) break;
        try {
          const j = JSON.parse(buf.subarray(off, nl).toString('utf8'));
          if (isObj(j)) lines.push({ at: from + off, j });
        } catch {}
        off = nl + 1;
      }
      if (first) {
        if (aid === null && !(O.turnOpen === true && O.turnStart > 0)) continue;
        const u = lines.findLastIndex((x) => x.j.role === 'user');
        if (u >= 0) lines = lines.slice(u);
        else if (aid === null) continue;
      }
      if (!lines.length) continue;
      const when = first ? (aid && O.cursorSubs.get(aid)?.start) || O.turnStart : now;
      const A = aid ? { id: aid } : null;
      // A line after the open web calls tells they're over.
      for (const [key, open] of O.cursorWebOpen) {
        if (open.aid !== aid) continue;
        this.otherResult(O, key, true, now, Math.max(0, now - open.start), A);
        O.cursorWebOpen.delete(key);
      }
      if (aid === null && O.call && O.call.p.c === 'web') O.call = null;
      for (const { at, j } of lines) {
        if (j.type === 'turn_ended') continue;
        const content = isObj(j.message) && Array.isArray(j.message.content) ? j.message.content : null;
        if (!content) continue;
        content.forEach((item, k) => {
          if (!isObj(item) || item.type !== 'tool_use' || item.name !== 'CallDynamicTool' || !isObj(item.input)) return;
          const ns = str(item.input.namespace), tool = str(item.input.toolName);
          if (!ns || !tool) return;
          // An MCP tool's server is the namespace Cursor calls it in (its hook says only the tool).
          if (ns !== 'cursor') {
            O.cursorMcpServer.set(tool, ns);
            return;
          }
          if (tool !== 'WebSearch' && tool !== 'WebFetch') return;
          let args = item.input.arguments;
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args);
            } catch {}
          }
          // Named as the hook calls are (Claude's labels: a URL as host and path, a query with its secrets masked).
          const { call } = cursorCall(tool, isObj(args) ? args : {}, when, O.cwd);
          const key = `cursor:tr:${owner}:${at}:${k}`;
          this.otherTool(O, key, call, when, null, A);
          const s = aid ? O.cursorSubs.get(aid) : null;
          if (first) {
            this.otherResult(O, key, true, when, 0, A);
          } else {
            O.cursorWebOpen.set(key, { start: now, aid });
            if (!aid) O.call = { id: key, p: call };
            else if (s) s.call = { id: key, p: call };
          }
          if (s) {
            s.tools += 1;
            s.web += 1;
          }
        });
      }
      this.stateDirty = true;
    }
  }

  // Cursor's own record of the chat: its title, from the meta.json of its saved chat, read again when it changes (the Mac's
  // readCursorTitle).
  readCursorTitle(O) {
    if (!O.convId) return;
    if (!O.cursorMeta) O.cursorMeta = this.cursorChatMeta(O);
    if (!O.cursorMeta) return;
    let st;
    try {
      st = fs.statSync(O.cursorMeta);
    } catch {
      O.cursorMeta = null;
      return;
    }
    if (st.mtimeMs === O.cursorMetaMark) return;
    O.cursorMetaMark = st.mtimeMs;
    let j;
    try {
      j = JSON.parse(fs.readFileSync(O.cursorMeta, 'utf8'));
    } catch {
      return;
    }
    if (!isObj(j) || typeof j.title !== 'string') return;
    const t = clip(j.title.trim(), 90);
    if (t !== O.title) {
      O.title = t;
      this.stateDirty = true;
    }
  }

  // The meta.json of the chat a Cursor is in (chats\<key>\<id>\meta.json): Cursor's key is an md5 of its folder's path,
  // and how it writes a Windows path for it isn't something to guess, so the chat is looked for under every key, every
  // 10 s at most.
  cursorChatMeta(O) {
    const now = Date.now();
    if (now - O.cursorMetaLooked < 10_000) return null;
    O.cursorMetaLooked = now;
    const root = path.join(this.cursorDir, 'chats');
    let keys = [];
    try {
      keys = fs.readdirSync(root);
    } catch {}
    for (const k of keys) {
      const file = path.join(root, k, O.convId, 'meta.json');
      if (fs.existsSync(file)) return file;
    }
    return null;
  }

  // A live session whose Claude process is one the app started, or under one, runs in the app's own window.
  matchTabs() {
    for (const S of this.sessions.values()) {
      let tab = null;
      if (S.live && S.pid != null && this.isAppPid) {
        for (const pid of [S.pid, ...(this.chains.get(S.pid) || [])]) {
          let hit = false;
          try {
            hit = this.isAppPid(pid);
          } catch (e) {
            report(e);
          }
          if (hit) {
            tab = hit;
            break;
          }
        }
      }
      if (tab !== S.hostTab) this.stateDirty = true;
      S.hostTab = tab;
    }
    // An AI tool under one of the app's terminals runs in that window.
    for (const O of this.others.values()) {
      let tab = null;
      if (O.endedAt === 0 && this.isAppPid) {
        for (const pid of [O.pid, ...O.chain]) {
          let hit = false;
          try {
            hit = this.isAppPid(pid);
          } catch (e) {
            report(e);
          }
          if (hit) {
            tab = hit;
            break;
          }
        }
      }
      if (tab !== O.hostTab) this.stateDirty = true;
      O.hostTab = tab;
    }
  }

  // ----- snapshot -----

  // The session's name, or its folder's with the start of its id.
  displayName(S) {
    return S.name || clip(baseName(S.cwd) + '-' + S.id.slice(0, 2), 24);
  }

  statusOf(S, now) {
    if (S.live) {
      switch (S.reg) {
        // "shell": Claude's turn is over and only a background shell (a server, a watcher) is still running.
        case 'idle': case 'shell': return 'idle';
        case 'waiting': return 'waiting';
        default: return S.lastTs && now - S.lastTs > 120_000 ? 'idle' : 'busy';
      }
    }
    return now - S.lastTs < 90_000 ? 'busy' : 'ended';
  }

  // Claude ended its turn to wait for its background subagents: not the user's turn yet. Nor right after one has
  // finished; Claude picks its result up a moment later.
  shownStatus(S, agents, now) {
    const status = this.statusOf(S, now);
    if (status === 'idle' && agents.some((A) => A.bg && !A.ended && (A.pending.size > 0 || A.inFlight || now - A.lastTs < 3 * MIN || now - A.lastTs < 20_000))) return 'busy';
    return status;
  }

  hostLabel(S) {
    return S.hostTab != null ? 'app' : S.live ? 'term' : null;
  }

  pendingList(t, now) {
    const out = [];
    for (const p of t.pending.values()) if (now - p.t < 3 * 3_600_000) out.push(p);
    return out;
  }

  // A finished agent is "ended" and leaves the map at once. One still open is "running" while it has a tool call out,
  // a model call open (it can be silent for 13 minutes inside one) or wrote within 3 minutes; else "parked" (dim, not
  // orbiting) until 30 minutes of silence. The chat's own busy/idle no longer matters: Claude keeps a chat "busy" for as
  // long as any background agent lives.
  agentLife(A, now) {
    const quiet = now - A.lastTs;
    const alive = !A.ended && (quiet < 30 * MIN || (A.pending.size > 0 && quiet < 180 * MIN));
    return { alive, running: alive && (A.pending.size > 0 || A.inFlight || quiet < 3 * MIN) };
  }

  agentView(A, S, now) {
    const { alive, running } = this.agentLife(A, now);
    const v = {
      id: A.id, sid: A.sid, desc: A.desc || A.type || A.id.slice(0, 8), type: A.type, model: shortModel(A.model), bg: A.bg,
      running, parked: alive && !running, ended: A.ended, firstTs: A.firstTs, lastTs: A.lastTs, tools: A.tools, errors: A.errors, web: A.web,
      cost: A.cost, tok: A.tokDict(), pending: this.pendingList(A, now), loop: A.isLoop,
    };
    if (A.last) v.last = A.last;
    return v;
  }

  snapshot() {
    const now = Date.now();
    const list = [];
    let runningAgents = 0;
    const pendingByCat = Object.fromEntries(CATS.map((c) => [c, 0]));
    const agentsBySession = this.agentsBySession();

    for (const S of this.sessions.values()) {
      if (this.dismissed.has(S.id)) {
        if (!(S.live && S.pid != null && S.pid !== this.dismissed.get(S.id))) continue;
        this.dismissed.delete(S.id);
      }
      // A compacted conversation shows once, as the session it continues in.
      if (S.supersededBy != null && !S.live) continue;
      // Claude quit (Ctrl+C, /exit, its terminal closed): the chat leaves the dashboard now, its planet blowing up, as
      // one ended from a chat window does (the Mac's 8699846). It stayed 30 more minutes as a dim "ended" planet. Its
      // window hears it from live(), and it comes back if the conversation is resumed.
      if (!S.live && S.endedAt > 0) continue;
      const mine = agentsBySession.get(S.id) || [];
      const status = this.shownStatus(S, mine, now);
      const host = this.hostLabel(S);
      if (!(S.live || now - S.lastTs < 30 * MIN)) continue;
      const subs = mine
        .map((A) => this.agentView(A, S, now))
        .filter((a) => a.running || a.parked || now - a.lastTs < 15 * MIN)
        .sort((a, b) => (a.running !== b.running ? (a.running ? -1 : 1) : b.lastTs - a.lastTs));
      const nRun = subs.filter((a) => a.running).length;
      runningAgents += nRun;
      const pending = this.pendingList(S, now);
      for (const p of pending) pendingByCat[p.c ?? 'plan'] = (pendingByCat[p.c ?? 'plan'] || 0) + 1;
      for (const a of subs) for (const p of a.pending) pendingByCat[p.c ?? 'plan'] = (pendingByCat[p.c ?? 'plan'] || 0) + 1;
      const k0 = Math.floor(now / 20_000);
      const spark = [];
      for (let k = k0 - 29; k <= k0; k++) spark.push(S.spark.get(k) || 0);
      const flags = [];
      if (S.isLoop || subs.some((a) => a.loop)) flags.push('loop?');
      if (status === 'busy' && pending.some((p) => now - p.t > 3 * MIN)) flags.push('slow tool');
      if (S.ctxMax > 0 && S.ctx / S.ctxMax > 0.8) flags.push('ctx 80%+');
      const tabTitle = S.hostTab && this.chatMeta ? this.chatMeta(S.hostTab)?.title : '';
      const item = {
        id: S.id, name: this.displayName(S),
        tool: 'Claude Code',
        title: this.named(S.id, null, S.title || tabTitle), lastPrompt: S.lastPrompt, cwd: cwdLabel(S.cwd), branch: S.branch,
        model: shortModel(S.model), effort: S.effort, status, live: S.live,
        statusSince: S.live ? S.statusSince : S.endedAt > 0 ? S.endedAt : S.lastTs,
        cpu: S.cpu, mem: S.mem, kind: S.kind, entry: S.entry,
        firstTs: S.firstTs, lastTs: S.lastTs, ctx: S.ctx, ctxMax: S.ctxMax, turnMs: S.turnMs,
        tok: S.tokDict(), cost: S.cost, tools: S.tools, errors: S.errors, web: S.web, prompts: S.prompts,
        byCat: S.byCat, pending, spark, flags, agents: subs, agentsRunning: nRun,
        waitingFor: S.waitingFor ?? null, tty: S.tty ?? null, pid: S.pid ?? null, host,
        tab: typeof S.hostTab === 'string' ? S.hostTab : null,
        account: S.account || '',
        limitHit: S.live && S.limitHitAt > 0 && S.limitHitAt >= S.procStartedAt && now - S.limitHitAt < 6 * 3_600_000,
        ...(S.live ? this.memOf(S.pid) : {}),
      };
      if (S.last) item.last = S.last;
      list.push(item);
    }
    // The other AI tools: what Claude's sessions show, minus what only a transcript would tell.
    for (const O of this.others.values()) {
      if (this.dismissed.has(O.id) && this.dismissed.get(O.id) === O.pid) continue;
      const live = O.endedAt === 0;
      // One that quit (Ctrl+C, its terminal closed) leaves the dashboard now, its planet blowing up, as Claude's does; it
      // stayed two minutes as a dim "ended" planet. Only its window still hears of it (live() and setOthers keep it).
      if (!live) continue;
      const { status, waiting } = this.otherStatus(O, now);
      const running = this.otherRunning(O);
      // Its subagents end with it.
      const agents = (O.agents || []).map((a) => (live ? a : { ...a, running: false, pending: [] }));
      const nRun = agents.filter((a) => a.running).length;
      runningAgents += nRun;
      for (const p of [...(running ? [running] : []), ...agents.flatMap((a) => a.pending)]) pendingByCat[p.c ?? 'plan'] = (pendingByCat[p.c ?? 'plan'] || 0) + 1;
      const k0 = Math.floor(now / 20_000), spark = [];
      for (let k = k0 - 29; k <= k0; k++) spark.push(O.spark.get(k) || 0);
      const flags = O.ctxMax > 0 && O.ctx / O.ctxMax > 0.8 ? ['ctx 80%+'] : [];
      const tabMeta = O.hostTab && this.chatMeta ? this.chatMeta(O.hostTab) : null;
      const convId = otherConv(O) || (tabMeta && tabMeta.sessionId) || null;
      list.push({
        id: O.id, name: O.tool, title: this.named(O.id, convId, O.title || O.prompt || (tabMeta && tabMeta.title) || baseName(O.cwd)), lastPrompt: O.prompt || '', cwd: cwdLabel(O.cwd), branch: '',
        tool: O.tool,
        model: O.model || O.tool, effort: O.effort || '', status, live, statusSince: live ? O.statusSince : O.endedAt,
        cpu: O.cpu, mem: O.mem || 0, kind: '', entry: '', firstTs: O.firstTs, lastTs: O.lastTs, ctx: O.ctx || 0, ctxMax: O.ctxMax || 0, turnMs: 0,
        tok: { ...O.tok }, cost: 0, tools: O.tools, errors: O.errors, web: O.web, prompts: O.prompts,
        byCat: O.byCat, pending: running ? [running] : [], spark, flags, agents, agentsRunning: nRun,
        waitingFor: waiting, tty: null, pid: O.pid, host: O.hostTab != null ? 'app' : live ? 'term' : null,
        tab: typeof O.hostTab === 'string' ? O.hostTab : null, convId: otherConv(O),
        ...(running && { last: running }),
        ...this.memOf(O.pid),
      });
    }
    list.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.lastTs - a.lastTs);

    const G = this.G;
    const m0 = Math.floor(now / MIN);
    for (const k of G.minutes.keys()) if (k < m0 - 90) G.minutes.delete(k);
    const catSpark = Object.fromEntries(CATS.map((c) => [c, []]));
    const toolSpark = [], tokSpark = [], costSpark = [];
    for (let k = m0 - 29; k <= m0; k++) {
      const b = G.minutes.get(k);
      toolSpark.push(b ? b.tools : 0);
      tokSpark.push(b ? b.tok : 0);
      costSpark.push(Math.round((b ? b.cost : 0) * 10_000) / 10_000);
      if (k > m0 - 15) for (const c of CATS) catSpark[c].push(b ? b.cats[c] || 0 : 0);
    }
    const last5 = (a) => a.slice(-5).reduce((x, y) => x + y, 0) / 5;
    const cost15 = costSpark.slice(-15).reduce((x, y) => x + y, 0);

    // A collision: two chats wrote the file in the last 20 minutes. A chat and its own subagents are one chat (each of
    // them was an editor of its own, so a chat's subagent writing its file was taken for another chat), and `clash`
    // names the chats, for their cards' ⚠, as on the Mac.
    const files = [...G.files.values()]
      .map((F) => {
        const chats = [...new Set([...F.editors.values()].filter((e) => now - e.t < 20 * MIN).map((e) => e.s))].sort();
        return { F, clash: chats.length > 1 ? chats : [] };
      })
      .sort((a, b) => {
        const ca = a.clash.length > 0, cb = b.clash.length > 0;
        if (ca !== cb) return ca ? -1 : 1;
        const wa = a.F.w * 3 + a.F.r, wb = b.F.w * 3 + b.F.r;
        return wa !== wb ? wb - wa : b.F.last - a.F.last;
      })
      .slice(0, 14)
      .map(({ F, clash }) => ({
        p: tildify(F.p), short: shortPath(F.p), r: F.r, w: F.w, last: F.last, collision: clash.length > 0, clash,
        editors: [...F.editors.values()].map((e) => ({ s: e.s, a: e.a ?? null })),
      }));

    const promptTok = G.tokIn + G.tokCr + G.tokCw;
    let sessionsToday = 0, agentsToday = 0, agentCost = 0;
    for (const S of this.sessions.values()) if (S.lastTs >= this.day0 && (S.tools > 0 || S.prompts > 0)) sessionsToday++;
    for (const A of this.agents.values()) {
      if (A.lastTs >= this.day0 && A.tools > 0) agentsToday++;
      agentCost += A.cost;
    }
    // The other AI tools' chats and subagents count too, also once they're gone from the list.
    for (const O of this.others.values()) {
      if (!(O.lastTs >= this.day0 && (O.tools > 0 || O.prompts > 0))) continue;
      this.otherChatsToday.add(O.id);
      for (const a of O.agents || []) if (a.lastTs >= this.day0 && a.tools > 0) this.otherAgentsToday.add(`${O.id}:${a.id}`);
    }
    sessionsToday += this.otherChatsToday.size;
    agentsToday += this.otherAgentsToday.size;
    const totals = {
      live: list.filter((s) => s.live).length, sessionsToday, agentsToday,
      runningAgents, cost: G.cost, saved: G.saved,
      tok: { in: G.tokIn, out: G.tokOut, cr: G.tokCr, cw: G.tokCw },
      tools: G.tools, errors: G.errors, web: G.web, prompts: G.prompts,
      cacheHit: promptTok > 0 ? G.tokCr / promptTok : 0,
      okRate: G.tools > 0 ? (G.tools - G.errors) / G.tools : 1,
      avgTurn: G.turns > 0 ? G.turnMs / G.turns : 0, turns: G.turns,
      toolsPerMin: last5(toolSpark), tokPerMin: last5(tokSpark), costPerHour: cost15 * 4,
      agentShare: G.cost > 0 ? agentCost / G.cost : 0,
    };
    const out = {
      day0: this.day0, booted: this.booted, app: true,
      sessions: list, totals,
      byCat: G.byCat, lastByCat: G.lastByCat, pendingByCat, catSpark,
      toolSpark, tokSpark, costSpark,
      byModel: [...G.byModel.values()].sort((a, b) => b.cost - a.cost).map((m) => ({
        model: m.model, tool: m.tool, priced: m.priced, cost: m.cost, calls: m.calls,
        tok: { in: m.tokIn, out: m.tokOut, cr: m.tokCr, cw: m.tokCw },
      })),
      research: G.research.slice(-30).reverse(),
      shells: G.shells.slice(-14).reverse(),
      ticker: G.ticker.slice(-200),
      files,
    };
    const limits = this.readLimits();
    if (limits) out.limits = limits;
    // Every AI's usage limits for the top bar, in its order, whichever chat is in front: Claude's from its status line,
    // Codex's, Antigravity's and Cursor's as last read, Antigravity's a column per group in use (agyPools), Cursor's a
    // monthly one (its plan's included usage). One not heard from in a week is left out.
    const pools = [...this.claudePools(limits), ['Codex', this.codexUsage && { ...this.codexUsage, id: 'codex', name: 'codex' }],
      ...(this.agyUsage ? agyPools(this.agyUsage, this.agyModel) : []).map((p) => ['Antigravity', p]),
      ['Cursor', this.cursorUsage && { ...this.cursorUsage, id: 'cursor', name: 'cursor' }]];
    out.limitsByAI = pools.filter(([, v]) => v && (v.accounts || now - (Number(v.at) || 0) < 7 * 24 * 3_600_000)).map(([tool, v]) => ({ ...v, tool }));
    return out;
  }

  // Claude's limit pools for the top bar. One account: the status line's file, as before. Two or more: a pool per quota, one
  // per organization (accounts of one organization share it), else one per account; the accounts' order is Settings'. A column
  // for each account, even before it has data.
  claudePools(limits) {
    const A = this.accounts;
    if (!A || !A.multiple()) return [['Claude Code', limits && { ...limits, id: 'claude', name: 'claude' }]];
    const order = [];
    const byKey = new Map();
    for (const a of A.all()) {
      const k = a.orgId ? a.orgId : a.id;
      const data = A.limits(a);
      const pool = byKey.get(k) || { id: `claude:${k}`, name: 'claude', accounts: [], at: 0 };
      pool.accounts.push({ id: a.id, label: a.label, initial: a.initial, hue: a.hue, email: a.email, plan: a.plan, orgName: a.orgName });
      // The newest reading of the pool's accounts (one organization, one quota).
      if (data && (data.at || 0) >= pool.at) {
        pool.fiveHour = data.fiveHour;
        pool.week = data.week;
        pool.at = data.at;
      }
      if (!byKey.has(k)) order.push(k);
      byKey.set(k, pool);
    }
    return order.map((k) => ['Claude Code', byKey.get(k)]);
  }

  // The usage limits, read again when the file changes; none while there is no file (the page then hides them).
  readLimits() {
    if (!this.limitsFile) return null;
    let st;
    try {
      st = fs.statSync(this.limitsFile);
    } catch {
      this.limits = { mtime: -1, json: null };
      return null;
    }
    if (st.mtimeMs !== this.limits.mtime) this.limits = { mtime: st.mtimeMs, json: parseLimits(this.limitsFile, st.mtimeMs) };
    return this.limits.json;
  }

  // ----- publishing -----

  call(name, json) {
    const f = this.handlers[name];
    if (typeof f !== 'function' || this.stopped) return;
    try {
      f(json);
    } catch (e) {
      report(e);
    }
  }

  // A chat's shown name: the one typed for it in the list, else `raw` (the AI's own).
  named(id, alt, raw) {
    let n = null;
    try {
      n = this.nameOf ? this.nameOf(id) || (alt ? this.nameOf(alt) : null) : null;
    } catch {}
    return typeof n === 'string' && n ? n : raw;
  }

  sendInit() {
    this.initWanted = false;
    this.call('onInit', JSON.stringify({ state: this.snapshot(), log: this.log.slice(-160) }));
  }

  // Builds and sends the state when something changed (and every few seconds for the time-based figures), and skips
  // the page entirely when the result is identical.
  publishState() {
    if (!this.booted || this.stopped) return;
    const now = Date.now();
    if (!this.stateDirty && now - this.lastStateAt <= 5000) return;
    this.stateDirty = false;
    this.lastStateAt = now;
    const snap = this.snapshot();
    // An AI session that was busy and no longer is: the notes drop it from the notes it was working in.
    const busyNow = new Set(snap.sessions.filter((s) => s.status === 'busy' && Number.isInteger(s.pid)).map((s) => s.pid));
    for (const pid of this.busyPids) if (!busyNow.has(pid)) this.call('onSessionIdle', pid);
    this.busyPids = busyNow;
    const js = JSON.stringify(snap);
    if (js === this.lastStateJSON) return;
    this.lastStateJSON = js;
    this.call('onState', js);
  }

  flushEvents() {
    if (!this.outbox.length) return;
    const batch = this.outbox;
    this.outbox = [];
    this.call('onEvents', JSON.stringify(batch));
  }
}

function createEngine(opts = {}) {
  const e = new RadarEngine(opts);
  return {
    start: () => e.start(),
    requestInit: () => e.requestInit(),
    stop: () => e.stop(),
    gitSources: () => e.gitSources(),
    gitSessions: () => e.gitSessions(),
    written: () => e.written(),
    shellWritten: () => e.shellWritten(),
    live: () => e.live(),
    setOthers: (list, usage) => e.setOthers(list, usage),
    sessionCwd: (sessionId) => e.sessionCwd(sessionId),
    sessionTool: (sessionId) => e.sessionTool(sessionId),
    // Chats were deleted from the disk (chattrash.js): the list is read again now, not at the engine's next look.
    refreshHistory: () => e.scanHistory(false).catch(report),
    // A chat's name was typed or gave way (nameOf): the state goes out again at the next tick, with it.
    namesChanged: () => {
      e.stateDirty = true;
    },
    dismiss: (sessionId, pid) => e.dismiss(sessionId, pid),
    transcriptItems: (sessionId, limit) => e.transcriptItems(sessionId, limit),
    sessionTokenStats: (q) => e.sessionTokenStats(q),
    spendHistory: (range) => e.spendHistory(range),
    // The local MCP server's read_session (mcp.js): a Claude chat's transcript (found as the Mac's LastReply finds it),
    // and the record the engine matched to another AI's session, Codex's log or Antigravity's transcript (the Mac's
    // RadarEngine.logPath(ofOther:)).
    transcriptPath: (sessionId) => e.transcriptPath(String(sessionId || '')),
    otherLog: (id) => (e.others.get(id) || {}).log || null,
  };
}

// redact and clip go to the local MCP server too: mcpshared.js's redactMore masks on top of redact, as Support.swift's does.
module.exports = { createEngine, redact, clip, renamedAt, codexLog };
