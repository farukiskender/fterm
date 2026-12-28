'use strict';

// The secrets in a note's text, for notes.js to show as dots until the cursor is in them: the value after a password-like
// name and ":" or "=" (English and Turkish), and keys in the well-known formats the app already masks before text goes
// to an AI (windows/src/engine.js redact and mcpshared.js redactMore, the Mac's the same). Places { s, e } in the text, in
// order, none overlapping. A plain git hash (hex) is left alone: notes hold commits more often than keys.
//   node windows/tests/notes-secrets.selfcheck.js
(() => {
  // The name may be part of a longer one joined by "_", "." or "-" (db_password, TOKEN_SECRET), bounded so a long run of
  // letters can't backtrack for long; "bypass:" and "passport:" are not names. A quoted name ("password": in JSON) counts.
  // The value: quoted (spaces and all, only what's inside, an escaped quote kept in; no closing quote: to the line's end),
  // or up to the next space (quotes in it and all: it'sMyP@ss).
  const NAMED =
    /(^|[^\p{L}\p{N}])((?:[\p{L}\p{N}]{1,32}[_.-]){0,3}(?:password|passwd|pass|pwd|[sş][iİ]fre|parola|secret|token|api[ _-]?key)(?:s[iıİ]?|m)?(?:[_.-][\p{L}\p{N}]{1,32}){0,3}["'`]?[ \t]*[:=][ \t]*)(?:"((?:[^"\\\n]|\\[^\n]?)+)(?:"|(?=\n|$))|'((?:[^'\\\n]|\\[^\n]?)+)(?:'|(?=\n|$))|`((?:[^`\\\n]|\\[^\n]?)+)(?:`|(?=\n|$))|([^\s"'`]\S*))/giu;
  // (text before the value)(the value), or the whole match. Nothing unbounded before a literal: a long run of "a-a-a…"
  // would be tried again from each of its letters; a class that runs into the literal after it is bounded, and one that can
  // hold "-" starts after a character it can't hold (not \b, which comes again after every "-").
  const KEYS = [
    /-----BEGIN [A-Z ]{0,64}(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?(?:-----END [A-Z ]{0,64}-----|$)/g,
    /(\b[a-zA-Z][a-zA-Z0-9+.-]{0,30}:\/\/[^\s:/@?#]{1,256}:)([^\s@/?#]{1,4096})@/g,
    // Only a value that looks made, not a word: long, or with a digit, a sign inside it or a capital past its first letter.
    /(\b[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+)((?=[A-Za-z0-9._~+/=-]{20}|[A-Za-z]*(?:[0-9]|[._~+/=-][A-Za-z0-9._~+/=-])|[A-Za-z]*[a-z][A-Za-z]*[A-Z]|[A-Za-z]+[A-Z][A-Za-z]*[a-z])[A-Za-z0-9._~+/=-]{8,})/g,
    /sk-ant-[A-Za-z0-9_-]{10,}/g,
    /\bsk-[A-Za-z0-9_-]{20,}/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
    /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/g,
    /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /(^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{4,1024})/g,
    /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
    /\bwhsec_[A-Za-z0-9]{16,}/g,
    /\brpa_[A-Za-z0-9]{16,}/g,
    /\bAIza[0-9A-Za-z_-]{30,}/g,
    /\bGOCSPX-[A-Za-z0-9_-]{16,}/g,
    /\b(?:npm|pypi)_[A-Za-z0-9]{30,}/g,
    /\bglpat-[A-Za-z0-9_-]{16,}/g,
    /\bvercel_[A-Za-z0-9_]{20,}/g,
    /\bsbp_[a-f0-9]{30,}/g,
  ];
  function secretsIn(text) {
    const all = [];
    let m;
    NAMED.lastIndex = 0;
    while ((m = NAMED.exec(text))) {
      const v = m[3] ?? m[4] ?? m[5] ?? m[6];
      const s = m.index + m[1].length + m[2].length + (m[6] === undefined ? 1 : 0);
      all.push({ s, e: s + v.length });
    }
    for (const rx of KEYS) {
      rx.lastIndex = 0;
      while ((m = rx.exec(text))) {
        const s = m.index + (m[2] === undefined ? 0 : m[1].length);
        all.push({ s, e: s + (m[2] ?? m[0]).length });
      }
    }
    all.sort((a, b) => a.s - b.s || b.e - a.e);
    const out = [];
    for (const x of all) if (!out.length || x.s >= out[out.length - 1].e) out.push(x);
    return out;
  }
  // Where text is only read (previews, titles): its secrets as dots of one length, not even the length shown.
  secretsIn.veil = (text) => {
    let out = '';
    let at = 0;
    for (const k of secretsIn(text)) {
      out += text.slice(at, k.s) + '••••••••';
      at = k.e;
    }
    return out + text.slice(at);
  };
  // What a block of a note shows as dots: the secrets found in its text, but not those shown by hand (b.show), and what was
  // hidden by hand (b.hide; `man`: dots with the cursor in it too, until someone shows it). Both are kept in the note (the
  // notes' Yjs model, mac/notesync/model.js), so a shared note looks the same for everyone. Runs { s, e, sec, man? } in order.
  secretsIn.masks = (text, b) => {
    const hide = (b && b.hide) || [];
    const show = (b && b.show) || [];
    if (!hide.length && !show.length) return secretsIn(text).map((x) => ({ ...x, sec: true }));
    const f = new Uint8Array(text.length); // 1: found, 2: hidden by hand
    for (const x of secretsIn(text)) f.fill(1, x.s, x.e);
    for (const [a, z] of show) f.fill(0, a, z);
    for (const [a, z] of hide) f.fill(2, a, z);
    const out = [];
    for (let i = 0; i < f.length; ) {
      let j = i + 1;
      while (j < f.length && f[j] === f[i]) j++;
      if (f[i]) out.push(f[i] === 2 ? { s: i, e: j, sec: true, man: true } : { s: i, e: j, sec: true });
      i = j;
    }
    return out;
  };
  // A block's text where it is only read (a name, a card, the share sheet): its masked runs as one row of dots each, two
  // side by side as one.
  secretsIn.veilOf = (text, b) => {
    let out = '';
    let at = 0;
    for (const k of secretsIn.masks(text, b)) {
      out += text.slice(at, k.s) + (k.s === at && at ? '' : '••••••••');
      at = k.e;
    }
    return out + text.slice(at);
  };
  // The masked run the cursor at `at` is in (or at the edge of), else a run shown by hand there ({ s, e, shown: true }), else null.
  secretsIn.runAt = (text, b, at) => {
    const m = secretsIn.masks(text, b);
    const k = m.find((x) => at > x.s && at < x.e) || m.find((x) => at >= x.s && at <= x.e);
    if (k) return k;
    const sh = ((b && b.show) || []).find(([s, e]) => at >= s && at <= e);
    return sh ? { s: sh[0], e: sh[1], shown: true } : null;
  };
  // Whether every letter of these ([{ b, a, z }], a block's text from a to z) is dots now: ⌘⇧H and the menu then show them.
  secretsIn.allMasked = (spans) =>
    spans.length > 0 &&
    spans.every(({ b, a, z }) => {
      const m = secretsIn.masks(b.text, b);
      for (let i = a; i < z; i++) if (!m.some((x) => i >= x.s && i < x.e)) return false;
      return true;
    });
  // ⌘C (Ctrl+C) with nothing selected (`c`: { start, end, collapsed }): the whole masked value the cursor is in, never shown;
  // null when the page's own copy goes on (something selected, the cursor outside a value).
  secretsIn.copyAt = (b, c) => {
    if (!b || !c || !c.collapsed) return null;
    const k = secretsIn.runAt(b.text, b, c.start);
    return k && !k.shown ? b.text.slice(k.s, k.e) : null;
  };
  // What an AI's note tools read (notes.js agentRead, agentList): every masked run, found or hidden by hand, as the app's
  // mask ‹•••›. First a block's text with each masked letter a stand-in of the same length (newlines kept), so a place in
  // the note's Markdown made of these is the same place in the real one; forAi then makes each row of stand-ins one mask.
  const HOLE = '';
  secretsIn.MASK = '‹•••›';
  secretsIn.holes = (text, b) => {
    let out = '';
    let at = 0;
    for (const k of secretsIn.masks(text, b)) {
      out += text.slice(at, k.s) + text.slice(k.s, k.e).replace(/[^\n]/g, HOLE);
      at = k.e;
    }
    return out + text.slice(at);
  };
  secretsIn.forAi = (holed) => holed.replace(/+/g, secretsIn.MASK);
  // Whether an AI's edit of `old` in the note's Markdown (`md`; `holed` the same with stand-ins) touches a line that holds a
  // masked run: refused, as most found secrets hang on the words before them ("wifi pass: x"), so editing those away would
  // show the value at the next read. `old` is there once (the page has checked).
  secretsIn.editHitsMask = (md, holed, old) => {
    const at = md.indexOf(old);
    if (at === -1) return false;
    const from = at > 0 ? md.lastIndexOf('\n', at - 1) + 1 : 0;
    const nl = md.indexOf('\n', at + old.length);
    return holed.slice(from, nl === -1 ? md.length : nl).includes(HOLE);
  };
  if (typeof module === 'object' && module.exports) module.exports = secretsIn;
  else window.notesSecrets = secretsIn;
})();
