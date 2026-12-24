'use strict';
// Where Claude Code's command-line program is. Looked for off the main thread, once per sign-in.
const fs = require('fs');
const os = require('os');
const path = require('path');

const fullWin = (d) =>
  /^[A-Za-z]:[\\/]/.test(d) || /^\\\\(?!\?\\)[^\\/]+\\[^\\/]+/.test(d) || /^\\\\\?\\(?:[A-Za-z]:\\|UNC\\[^\\/]+\\[^\\/]+)/i.test(d);

async function whichAsync(name, opts = {}) {
  if (typeof name !== 'string' || !name || /[\\/]/.test(name)) return null;
  const win = (opts.platform || process.platform) === 'win32';
  const env = opts.env || process.env;
  const stat = opts.stat || fs.promises.stat;
  const P = win ? path.win32 : path.posix;
  const get = (k) => {
    if (!win) return env[k];
    const key = Object.keys(env).find((x) => x.toUpperCase() === k.toUpperCase() && env[x]);
    return key === undefined ? undefined : env[key];
  };
  const raw = String(get('PATH') || '');
  const entries = win
    ? (raw.match(/(?:"[^"]*"?|[^;"])+/g) || []).map((d) => d.replace(/"/g, '').replace(/%([^%]+)%/g, (m, k) => get(k) || m))
    : raw.split(P.delimiter);
  const dirs = [];
  const had = new Set();
  for (const d of entries) {
    if (!d || !(win ? fullWin(d) : P.isAbsolute(d))) continue;
    const key = (win ? d.toLowerCase() : d).replace(/[\\/]+$/, '');
    if (!had.has(key)) (had.add(key), dirs.push(d));
  }
  let exts = [''];
  if (win && !P.extname(name)) {
    const seen = new Set();
    exts = String(get('PATHEXT') || '')
      .split(';')
      .map((e) => e.trim())
      .filter((e) => e.length > 1 && e.startsWith('.') && !seen.has(e.toUpperCase()) && seen.add(e.toUpperCase()));
    if (!exts.length) exts = ['.COM', '.EXE', '.BAT', '.CMD'];
  }
  const scan = async () => {
    for (const dir of dirs) {
      for (const ext of exts) {
        const file = P.join(dir, name + ext);
        if (await stat(file).then((s) => s.isFile(), () => false)) return file;
      }
    }
    return null;
  };
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(() => resolve(null), opts.timeout ?? 3000)));
  try {
    return await Promise.race([scan(), late]);
  } finally {
    clearTimeout(timer);
  }
}

const existsAsync = (p) => fs.promises.stat(p).then((s) => s.isFile(), () => false);

let found = null;
let looking = null;

function findClaudeAsync(deps) {
  if (deps) return look(deps);
  if (!looking) looking = look({}).finally(() => (looking = null));
  return looking;
}
async function look(deps) {
  const which = deps.which || whichAsync;
  const exists = deps.exists || existsAsync;
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return (found = await which('claude'));
  const home = deps.home || os.homedir();
  const appData = deps.appData || process.env.APPDATA || path.win32.join(home, 'AppData', 'Roaming');
  const own = path.win32.join(home, '.local', 'bin', 'claude.exe');
  const npm = path.win32.join(appData, 'npm', 'claude.cmd');
  found = (await which('claude.exe')) || ((await exists(own)) ? own : null) || (await which('claude.cmd')) || ((await exists(npm)) ? npm : null);
  return found;
}

const lastFound = () => found;

function commandFor(p, platform = process.platform) {
  if (typeof p !== 'string' || !p.trim()) return 'claude';
  return platform === 'win32' ? `& ${quoteFor(p, platform)}` : quoteFor(p, platform);
}

const quoteFor = (s, platform) =>
  platform === 'win32' ? `'${String(s).replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'` : `'${String(s).replace(/'/g, `'\\''`)}'`;

module.exports = { findClaudeAsync, lastFound, commandFor, quoteFor, whichAsync, existsAsync };
