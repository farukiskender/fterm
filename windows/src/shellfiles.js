'use strict';

// The files a shell command writes, deleted or moved (the Mac's commandFiles, Support.swift), for Source Control: a repo
// where an AI only ran `rm`, `mv` or `> file` still has to show. The shells here are Git Bash (Claude Code's Bash tool),
// PowerShell and cmd, so their words are understood too: Remove-Item, Move-Item, Copy-Item, Set-Content, del, ren…
//
//   commandFiles(command, base) -> [absolute path, …]   (a deleted one needs no longer exist; at most 40)

const os = require('node:os');
const path = require('node:path');

const WIN = process.platform === 'win32';
const P = WIN ? path.win32 : path.posix;
const HOME = os.homedir();

// Marks the words the shell itself makes (a quoted word never starts with it): a subshell's parentheses (a segment of
// their own), a redirect's operator ("\u0001>", "\u00012>&"…) and "<" (the word after either is its file).
const MARK = '\u0001';
const OPEN = `${MARK}(`, CLOSE = `${MARK})`, READ = `${MARK}<`;

// Wrappers that run the real command, and the shell's own words before it.
const LEAD = new Set(['sudo', 'command', 'builtin', 'exec', 'env', 'time', 'nohup', 'nice', 'xargs', 'call', 'start',
  'if', 'elif', 'then', 'else', 'while', 'until', 'do', '!', '{']);
// Commands that change what a relative path means.
const CD = new Set(['cd', 'chdir', 'set-location', 'sl']);
const PUSH = new Set(['pushd', 'push-location']);
const POP = new Set(['popd', 'pop-location']);
// PowerShell's own names (and aliases): their words are separated by commas too (`Remove-Item a,b`).
const PS_ONLY = new Set(['ri', 'mi', 'cpi', 'rni', 'sc', 'ac', 'ni']);
// What a command does to its words: every one is changed, only the first, only the last (a target), all but the last
// (a source and then where it goes: both sides), or a name given in the same folder (`ren a b`).
const DELETE = new Set(['rm', 'unlink', 'rmdir', 'trash', 'del', 'erase', 'rd', 'remove-item', 'ri', 'touch', 'tee',
  'tee-object']);
const FIRST = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni', 'clear-content']);
const BOTH = new Set(['mv', 'move', 'move-item', 'mi']);
const TARGET = new Set(['cp', 'copy', 'xcopy', 'copy-item', 'cpi', 'robocopy']);
const RENAME = new Set(['ren', 'rename', 'rename-item', 'rni']);
// PowerShell parameters that name a file, and the ones that take a value which isn't one.
const NAMED_FILE = new Set(['path', 'literalpath', 'filepath', 'lp']);
const NAMED_DEST = new Set(['destination']);
const NAMED_VALUE = new Set(['value', 'itemtype', 'type', 'include', 'exclude', 'filter', 'encoding', 'stream', 'name', 'newname',
  'erroraction', 'ea', 'warningaction', 'wa', 'width', 'depth', 'credential', 'inputobject', 'pathtype', 'hash']);

// A shell's `cmd /c` style flags (`/q`, `/s`, `/MIR`, `/EXCLUDE:x`): not a file, where a Git Bash path would be
// `/c/Users` (a second slash). A one-word `/x` is never a project's file here anyway (resolve drops it).
const CMD_FLAG = /^\/[a-z?]+(:\S*)?$/i;

// Whether a file is no project's: devices and scratch space (/tmp, %TEMP%, AppData\Local\Temp).
function isScratch(p) {
  const s = p.replace(/\\/g, '/').toLowerCase();
  const tmp = os.tmpdir().replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  if (tmp && (s === tmp || s.startsWith(`${tmp}/`))) return true;
  if (/(^|\/)appdata\/local\/temp(\/|$)/.test(s) || /^[a-z]:\/windows\/temp(\/|$)/.test(s)) return true;
  if (/^\/(dev|tmp|var\/tmp|private\/tmp|var\/folders|private\/var\/folders)(\/|$)/.test(s)) return true;
  return /^(nul|con|prn|aux)(\.[^/]*)?$/.test(s.slice(s.lastIndexOf('/') + 1));
}

// A word as a path: absolute, or from `dir`; null for what can't be told (a variable, another user's home, an unknown
// folder) and for a Git Bash path with no drive in it (/usr/bin: the bash's own tree).
function resolve(raw, dir) {
  let p = raw.replace(/\$\{HOME\}|\$HOME(?![\w])|\$\{?env:(?:USERPROFILE|HOME)\}?(?![\w])|%USERPROFILE%/gi, () => HOME)
    .replace(/\$\{?env:(?:TEMP|TMP)\}?(?![\w])|%(?:TEMP|TMP)%/gi, () => os.tmpdir());
  if (!p || p.startsWith(MARK) || p.includes('$') || p.includes('`') || p.includes('%')) return null;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = HOME + p.slice(1);
  else if (p.startsWith('~')) return null;
  if (WIN) {
    // Git Bash writes C:\x as /c/x (Cygwin: /cygdrive/c/x, WSL: /mnt/c/x).
    const m = /^\/(?:cygdrive\/|mnt\/)?([a-z])(?:\/(.*))?$/i.exec(p);
    if (m) p = `${m[1].toUpperCase()}:\\${m[2] || ''}`;
    else if (/^\/(dev|tmp|var\/tmp)(\/|$)/.test(p)) return '/dev/scratch';
    else if (p.startsWith('/') && !p.startsWith('//')) return null;
    // `D:` or `D:x` is relative to that drive's own current folder, which isn't known (joined to `dir` it'd be a folder
    // named "D:" in it).
    else if (/^[a-z]:(?![\\/])/i.test(p)) return null;
  }
  if (!P.isAbsolute(p)) {
    // A relative folder to start from (a log that gave none) isn't one: the app's own folder would be taken for it.
    if (!dir || !P.isAbsolute(dir)) return null;
    p = P.join(dir, p);
  }
  // A drive's root keeps its separator: "C:" alone is a drive-relative path, not C:\.
  const n = P.normalize(p);
  return n === P.parse(n).root ? n : n.replace(/[\\/]+$/, '') || null;
}

// A command line as words, one list per simple command (split at ; && || | & and line ends), quotes, escapes, comments and
// PowerShell's here-strings honoured. A heredoc's body is skipped: it's text, not commands.
function segments(s) {
  const out = [];
  let words = [], word = '', quote = null, inWord = false;
  let heredocs = [];
  const endWord = () => {
    if (inWord) {
      words.push(word);
      word = '';
      inWord = false;
    }
  };
  const endSegment = () => {
    endWord();
    if (words.length) {
      out.push(words);
      words = [];
    }
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i++];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && (s[i] === '"' || s[i] === '\\' || s[i] === '$') && (s[i] !== '"' || s.indexOf('"', i + 1) >= 0)) {
        // `\"` is a quote in the string, unless it's the end of a Windows path ("C:\dir\") with no quote after it.
        word += s[i++];
      } else {
        word += ch;
      }
      continue;
    }
    switch (ch) {
      case '\\':
        // At a line's end it continues the line; before a character the shell would take as its own, that character as
        // it is; before anything else it's a Windows path's separator.
        if (s[i] === '\n') i++;
        else if (s[i] === '\r' && s[i + 1] === '\n') i += 2;
        else if ((s[i] === ' ' || s[i] === '\t') && /^[a-z]:/i.test(word)) {
          // A drive path's last separator (`cd C:\ && …`, `dir D:\x\ `), not an escaped space.
          word += ch;
          inWord = true;
        } else if (i < s.length && ' "\'$;&|<>()#'.includes(s[i])) {
          word += s[i++];
          inWord = true;
        } else {
          word += ch;
          inWord = true;
        }
        break;
      case '`':
        // PowerShell's escape: a line's end continues the line.
        if (s[i] === '\n') i++;
        else if (s[i] === '\r' && s[i + 1] === '\n') i += 2;
        else {
          word += ch;
          inWord = true;
        }
        break;
      case "'": case '"':
        quote = ch;
        inWord = true;
        break;
      case ' ': case '\t': case '\r':
        endWord();
        break;
      case '#':
        if (!inWord) {
          while (i < s.length && s[i] !== '\n') i++;
        } else {
          word += ch;
        }
        break;
      case '@':
        // A PowerShell here-string (@' … '@ or @" … "@): its body is text, up to the line that starts with its end.
        if (!inWord && (s[i] === "'" || s[i] === '"') && /^[ \t]*\r?\n/.test(s.slice(i + 1, i + 40))) {
          const end = `${s[i]}@`;
          i = s.indexOf('\n', i);
          while (i >= 0 && i < s.length) {
            const nl = s.indexOf('\n', i + 1);
            const line = s.slice(i + 1, nl < 0 ? s.length : nl);
            i = nl < 0 ? s.length : nl;
            if (line.trimStart().startsWith(end)) break;
          }
          if (i < 0) i = s.length;
          word += '@here';
          inWord = true;
        } else {
          word += ch;
          inWord = true;
        }
        break;
      case '(':
        if (word.endsWith('$')) {
          // `$(…)` is part of its word (one that can't be told, so no file): `rm $(ls *.tmp) x` still removes x.
          let depth = 1;
          word += ch;
          while (i < s.length && depth > 0) {
            if (s[i] === '(') depth++;
            else if (s[i] === ')') depth--;
            word += s[i++];
          }
        } else {
          endSegment();
          out.push([OPEN]);
        }
        break;
      case ')':
        endSegment();
        out.push([CLOSE]);
        break;
      case ';': case '|':
        endSegment();
        break;
      case '\n': {
        endSegment();
        // The heredocs named on the line just ended: their bodies, up to each one's end word.
        for (const h of heredocs) {
          while (i < s.length) {
            let j = s.indexOf('\n', i);
            if (j < 0) j = s.length;
            let line = s.slice(i, j);
            i = Math.min(j + 1, s.length);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            if ((h.tabs ? line.replace(/^\t+/, '') : line) === h.end) break;
          }
        }
        heredocs = [];
        break;
      }
      case '&':
        // `&>file` sends both streams to the file; `&&` and a lone `&` end the command.
        if (s[i] === '>') {
          endWord();
          word = '&';
          inWord = true;
        } else {
          endSegment();
        }
        break;
      case '>': {
        // An operator of its own, with its stream (`2>`, `&>`) and what follows it (`>>`, `>|`, `>&`).
        // PowerShell's `*>` sends every stream: `*` is part of the operator, not a file.
        let op = inWord && (word === '&' || /^[\d*]$/.test(word)) ? word : '';
        if (!op) {
          endWord();
        } else {
          word = '';
          inWord = false;
        }
        op += '>';
        while (i < s.length && '>|&'.includes(s[i]) && op.length < 4) op += s[i++];
        words.push(MARK + op);
        break;
      }
      case '<':
        endWord();
        if (s[i] === '<' && s[i + 1] === '<') {
          i += 2;
          words.push(READ);
        } else if (s[i] === '<') {
          // A heredoc: its end word (quotes and `-` aside); the rest of the line goes on as commands.
          i++;
          const tabs = s[i] === '-';
          if (tabs) i++;
          while (s[i] === ' ' || s[i] === '\t') i++;
          let end = '';
          while (i < s.length && !' \t\r\n;|&<>()'.includes(s[i])) {
            if (s[i] !== "'" && s[i] !== '"' && s[i] !== '\\') end += s[i];
            i++;
          }
          if (end) heredocs.push({ end, tabs });
        } else {
          words.push(READ);
        }
        break;
      default:
        word += ch;
        inWord = true;
    }
  }
  endSegment();
  return out;
}

const isAssignment = (w) => /^[A-Za-z0-9_]+=/.test(w);

// A `cd` earlier in the command (only until its subshell ends) and `git -C` change the folder relative paths mean. What a
// command merely reads, or a script writes on its own, isn't here: only the AI's own changes. `depth`: a script run by a
// shell the command starts (`bash -c "…"`) is read too, twice over at most.
function commandFiles(command, base, depth = 0) {
  let cwd = base || '';
  const out = [];
  const outer = [];
  const add = (raw, dir) => {
    const p = resolve(raw, dir);
    if (!p || p === '/dev/scratch' || p === P.parse(p).root || isScratch(p)) return;
    out.push(p);
  };
  for (const segment of segments(String(command).slice(0, 6000))) {
    // A subshell's `cd` ends with it: `(cd sub && make); rm x` removes x where the command began.
    if (segment.length === 1 && segment[0] === OPEN) {
      outer.push(cwd);
      continue;
    }
    if (segment.length === 1 && segment[0] === CLOSE) {
      if (outer.length) cwd = outer.pop();
      continue;
    }
    // Redirects: `> f`, `>> f`, `2> f`, `&> f` write f; `2>&1` and `>&2` go to a stream, and `< f` only reads f.
    let words = [];
    for (let i = 0; i < segment.length; ) {
      const w = segment[i++];
      if (!w.startsWith(MARK)) {
        words.push(w);
        continue;
      }
      const target = i < segment.length ? segment[i] : '';
      i++;
      if (w !== READ && !w.endsWith('&')) add(target, cwd);
    }
    // Environment assignments, the wrappers that run the real command and the shell's own words before it.
    while (words.length && (words[0].startsWith('-') || LEAD.has(words[0].toLowerCase()) || isAssignment(words[0]))) words.shift();
    if (!words.length) continue;
    const first = words[0];
    const head = P.basename(first.replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');
    const args = words.slice(1);
    // `bash -c "rm x"`, `cmd /c del x`, `powershell -Command "Remove-Item x"`: the script is a command line of its own.
    if (depth < 2 && /^(bash|sh|zsh|dash|cmd|powershell|pwsh)$/.test(head)) {
      // Each shell's own flag: Git Bash needs `cmd //c` (one slash is a drive to it), and PowerShell's `-exec bypass`
      // (-ExecutionPolicy) ends in a c too but isn't its -Command.
      const script = head === 'cmd' ? /^\/\/?[ck]$/i : /^(powershell|pwsh)$/.test(head) ? /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i : /^-[a-z]*c$/;
      const at = args.findIndex((a) => script.test(a));
      if (at >= 0 && at + 1 < args.length) {
        const inner = head === 'cmd' ? args.slice(at + 1).join(' ') : args[at + 1];
        out.push(...commandFiles(inner, cwd, depth + 1));
        continue;
      }
    }
    // PowerShell's named parameters: `-Path x`, `-Destination y`; a switch has no value (`-Force`, `-Recurse`).
    const positional = [];
    const named = {};
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      const flag = /^-([a-z]+)(?::(.*))?$/i.exec(a);
      if (flag && !CMD_FLAG.test(a)) {
        const key = flag[1].toLowerCase();
        if (NAMED_FILE.has(key) || NAMED_DEST.has(key) || NAMED_VALUE.has(key)) {
          const value = flag[2] ?? args[++k];
          if (value !== undefined) named[key] = value;
        }
        continue;
      }
      if (CMD_FLAG.test(a) || a === '}' || a === '--') continue;
      positional.push(a);
    }
    const ps = head.includes('-') || PS_ONLY.has(head);
    const split = (list) => (ps ? list.flatMap((f) => f.split(',')) : list).filter(Boolean);
    const files = split([...(named.path ? [named.path] : []), ...(named.literalpath ? [named.literalpath] : []),
      ...(named.filepath ? [named.filepath] : []), ...positional]);
    if (CD.has(head)) {
      // Somewhere it can't tell (`cd "$DIR"`, `cd -`): what comes after is relative to an unknown folder, not the old one.
      cwd = !files.length ? HOME : resolve(files[0], cwd) || '';
    } else if (PUSH.has(head)) {
      cwd = files.length ? resolve(files[0], cwd) || '' : '';
    } else if (POP.has(head)) {
      cwd = '';
    } else if (/^[a-z]:$/i.test(first)) {
      // cmd's drive switch (`D:`): its folder there isn't known.
      cwd = '';
    } else if (DELETE.has(head)) {
      for (const f of files) add(f, cwd);
    } else if (FIRST.has(head)) {
      const isDir = /^dir(ectory)?$/i.test(named.itemtype || named.type || '');
      if (files.length && !isDir) {
        // New-Item -Path dir -Name n makes dir\n.
        if (head.startsWith('n') && named.name && named.path) add(P.join(files[0], named.name), cwd);
        else add(files[0], cwd);
      }
    } else if (BOTH.has(head)) {
      for (const f of [...files, ...(named.destination ? [named.destination] : [])]) add(f, cwd);
    } else if (TARGET.has(head)) {
      // robocopy's target is its second word (file names may follow it); the others' is the last.
      const target = named.destination || (files.length >= 2 ? files[head === 'robocopy' ? 1 : files.length - 1] : null);
      if (target) add(target, cwd);
    } else if (RENAME.has(head)) {
      if (files.length) add(files[0], cwd);
      // The new name is one in the same folder: `ren a.txt b.txt`, `Rename-Item a.txt -NewName b.txt`.
      const to = named.newname || files[1];
      const from = resolve(files[0] || '', cwd);
      if (to && from && !/[\\/]/.test(to)) add(P.join(P.dirname(from), to), cwd);
      else if (to) add(to, cwd);
    } else if (head === 'git') {
      // `git -C dir …` and `git -c k=v …` come before the subcommand.
      let dir = cwd, k = 0;
      while (k < args.length && args[k].startsWith('-')) {
        if (args[k] === '-C' && k + 1 < args.length) {
          dir = resolve(args[k + 1], dir) || '';
          k += 2;
        } else if (args[k] === '-c') {
          k += 2;
        } else {
          k++;
        }
      }
      if (k < args.length && (args[k] === 'rm' || args[k] === 'mv')) {
        for (const f of args.slice(k + 1)) if (!f.startsWith('-')) add(f, dir);
      }
    }
    if (out.length > 40) break;
  }
  return out.slice(0, 40);
}

module.exports = { commandFiles };
