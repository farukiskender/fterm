'use strict';

// In-app folder picker (Finder-like) used to fill a shortcut slot. Lists folders only.
// Opened for a new terminal (around: 'picker'), it has 14 shortcut places around it, like the pie's slices: a filled
// one opens a terminal in its folder at once, an empty one is filled by picking a folder in the picker.
(() => {
  const FOLDER = 'M3 7.5a1.5 1.5 0 0 1 1.5-1.5h4.6l2 2.2h8.4a1.5 1.5 0 0 1 1.5 1.5v8.3a1.5 1.5 0 0 1-1.5 1.5h-15a1.5 1.5 0 0 1-1.5-1.5z';
  const GLYPH = { home: '⌂', desktop: '▭', doc: '▤', down: '⇣', code: '⌥', recent: '✻' };
  // 4 above, 3 to the right, 4 below, 3 to the left; numbered along each side, left to right and top to bottom.
  const SIDES = [['top', 4], ['right', 3], ['bottom', 4], ['left', 3]];
  // Windows paths (the Windows app sets __platform) have "\" between names, take "/" too, and start at a drive.
  const WIN = window.__platform === 'win32';
  const SEP = WIN ? '\\' : '/';
  const baseName = WIN ? (p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p : (p) => p.replace(/\/+$/, '').split('/').pop() || p;
  // The folder a shown path is in, on Windows: `C:\Repos` for `C:\Repos\app`, a drive's root as `C:\`.
  const winParent = (p) => {
    const up = p.split(/[\\/]/).slice(0, -1).join(SEP);
    return /^[A-Za-z]:$/.test(up) ? up + SEP : up;
  };
  const note = (msg) => typeof toast === 'function' && toast(msg);

  const root = document.createElement('div');
  root.id = 'picker';
  document.body.appendChild(root);

  let st = null; // { cwd, list, sel, back, fwd, onPick, places, showHidden, filter, around, slots, assign, mode, wtOk }

  // What the native side says of a folder (gitInfo: { repo, worktree, branch }), by path, for the bottom bar and the
  // ⎇ New worktree… button. Asked 80 ms after the selection stops moving. Where the app doesn't answer, or answers with
  // `noWorktree` (the Windows one: it reads the branch and who works there, but makes no worktrees yet), the button never
  // shows. The Mac never sends `noWorktree`.
  const gitCache = new Map();
  let gitTimer = 0;
  function gitOf(p) {
    if (gitCache.has(p)) return gitCache.get(p);
    clearTimeout(gitTimer);
    gitTimer = setTimeout(async () => {
      let r = null;
      try {
        r = await API.gitInfo(p);
      } catch (e) {
        r = null;
      }
      if (!st) return;
      if (!r || typeof r !== 'object') st.wtOk = false;
      else {
        st.wtOk = !r.noWorktree;
        if (gitCache.size > 300) gitCache.clear();
        gitCache.set(p, r);
      }
      updateFoot();
    }, 80);
    return undefined;
  }

  const rel = (t) => {
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
    return `${Math.floor(s / (86400 * 30))}mo ago`;
  };
  const tild = (p) => (st && st.home && p.startsWith(st.home) ? '~' + p.slice(st.home.length) : p);

  async function open({ title = 'CHOOSE A FOLDER', forLabel = '', start = '~/Documents/Repos', around = null, mode = 'term', onPick, onCancel } = {}) {
    st = { cwd: null, list: null, sel: -1, back: [], fwd: [], onPick, onCancel, places: null, showHidden: false, filter: '', home: '',
      forLabel, around, slots: [], assign: -1, mode, wtOk: null };
    gitCache.clear();
    window.Worktree?.close();
    root.classList.remove('closing', 'assigning');
    root.classList.toggle('around', !!around);
    root.innerHTML = (around ? SIDES.map(([side]) => `<div class="pk-around ${side}"></div>`).join('') : '') + `
      <div class="pk crt-on">
        <div class="pk-border"></div>
        <div class="pk-title"><span class="lights"><i class="l-close" title="Cancel"></i><i class="l-min"></i><i class="l-max"></i></span><span class="hex">⬡</span><b>${esc(title)}</b><span class="for">${esc(forLabel)}</span></div>
        <div class="pk-bar">
          <button class="pk-back" title="Back">‹</button><button class="pk-fwd" title="Forward">›</button><button class="pk-up" title="Enclosing folder (${WIN ? 'Ctrl+↑' : '⌘↑'})">↑</button>
          <div class="pk-crumbs"></div>
          <input class="pk-filter" placeholder="filter folders" spellcheck="false">
          <label class="pk-hid"><input type="checkbox"> hidden</label>
        </div>
        <div class="pk-main">
          <aside class="pk-side"><div class="pk-h">FAVORITES</div><div class="pk-skel"></div><div class="pk-skel"></div></aside>
          <div class="pk-list"><div class="pk-skel"></div><div class="pk-skel"></div><div class="pk-skel"></div></div>
        </div>
        <div class="pk-foot"><span class="pk-sel"></span><span class="pk-acct" hidden></span><button class="pk-cancel">Cancel</button>
          <button class="pk-wt" hidden title="A separate copy of the repo, on a branch of its own (${WIN ? 'Alt+↩' : '⌥↩'})"><svg class="i-br" viewBox="0 0 16 16"><circle cx="4.5" cy="3" r="1.6"/><circle cx="4.5" cy="13" r="1.6"/><circle cx="11.5" cy="5" r="1.6"/><path d="M4.5 4.6v6.8M11.5 6.6c0 3.2-7 2.4-7 4.8"/></svg>New worktree…</button>
          <button class="pk-use pk-ok">Use this folder</button></div>
      </div>`;
    root.classList.add('on');
    const q = (s) => root.querySelector(s);
    q('.l-close').onclick = () => { if (!window.Worktree?.isOpen()) cancel(true); };
    q('.pk-cancel').onclick = cancel;
    q('.pk-use').onclick = choose;
    q('.pk-wt').onclick = () => openWorktree();
    q('.pk-back').onclick = () => go(st.back.pop(), 'back');
    q('.pk-fwd').onclick = () => go(st.fwd.pop(), 'fwd');
    q('.pk-up').onclick = up;
    q('.pk-filter').oninput = (e) => {
      st.filter = e.target.value.trim().toLowerCase();
      st.sel = -1;
      renderList();
    };
    q('.pk-hid input').onchange = (e) => {
      st.showHidden = e.target.checked;
      st.sel = -1;
      renderList();
    };
    root.onmousedown = (e) => {
      const menu = root.querySelector('.pk-ctx');
      if (menu) {
        menu.remove();
        if (e.target === root) return;
      }
      if (e.target === root && !window.Worktree?.isOpen()) cancel();
    };
    setTimeout(() => q('.pk')?.classList.remove('crt-on'), 700);
    if (around) {
      API.getSlots(around)
        .then((r) => {
          if (!st || st.around !== around) return;
          st.slots = Array.isArray(r?.slots) ? r.slots : [];
          renderAround();
        })
        .catch(() => {});
    }

    API.places()
      .then((p) => {
        if (!st || !p) return;
        st.places = {
          home: p.home || '',
          favorites: Array.isArray(p.favorites) ? p.favorites : [],
          recents: Array.isArray(p.recents) ? p.recents : [],
        };
        st.home = st.places.home;
        renderSide();
        renderCrumbs();
      })
      .catch(() => {});
    await go(start, null);
  }

  async function go(target, how) {
    if (!st || !target) return;
    const prev = st.cwd;
    root.querySelector('.pk-list').innerHTML = '<div class="pk-skel"></div><div class="pk-skel"></div><div class="pk-skel"></div>';
    const r = await API.listDir(target).catch(() => null);
    if (!st || !r) return;
    if (prev && how !== 'back' && how !== 'fwd') {
      st.back.push(prev);
      st.fwd = [];
    } else if (prev && how === 'back') st.fwd.push(prev);
    else if (prev && how === 'fwd') st.back.push(prev);
    st.cwd = r.path;
    st.list = r;
    st.sel = -1;
    st.filter = '';
    root.querySelector('.pk-filter').value = '';
    renderCrumbs();
    renderSide();
    renderList();
  }

  function up() {
    if (st?.list?.parent) go(st.list.parent, null);
  }

  function visible() {
    if (!st?.list) return [];
    return st.list.entries.filter((e) => (st.showHidden || !e.hidden) && (!st.filter || e.name.toLowerCase().includes(st.filter)));
  }

  function renderCrumbs() {
    if (!st?.cwd) return;
    const box = root.querySelector('.pk-crumbs');
    const shown = tild(st.cwd);
    // On Windows the first part is the drive ("C:"), whose crumb opens its root.
    const parts = WIN ? shown.split(/[\\/]/).filter(Boolean) : shown.split('/').filter((x, i) => x || i === 0);
    let acc = shown.startsWith('~') ? st.home : '';
    box.innerHTML = '';
    parts.forEach((part, i) => {
      if (i === 0 && part === '~') acc = st.home;
      else if (WIN) acc = i ? (acc.endsWith(SEP) ? acc : acc + SEP) + part : part + SEP;
      else acc = (acc === '/' ? '' : acc) + '/' + part;
      if (i) box.insertAdjacentHTML('beforeend', '<i>›</i>');
      const span = document.createElement('span');
      span.textContent = part || '/';
      const target = i === 0 && !part ? '/' : acc;
      span.onclick = () => go(target, null);
      box.appendChild(span);
    });
    root.querySelector('.pk-back').disabled = !st.back.length;
    root.querySelector('.pk-fwd').disabled = !st.fwd.length;
    root.querySelector('.pk-up').disabled = !st.list?.parent;
    updateFoot();
  }

  function renderSide() {
    if (!st?.places) return;
    const side = root.querySelector('.pk-side');
    const row = (p, glyph, sub) => `<div class="pk-place${p.path === st.cwd ? ' on' : ''}" data-path="${esc(p.path)}" title="${esc(tild(p.path))}"><span class="gl">${glyph}</span><span>${esc(p.name)}${sub ? `<small>${esc(sub)}</small>` : ''}</span></div>`;
    side.innerHTML =
      '<div class="pk-h">FAVORITES</div>' + st.places.favorites.map((f) => row(f, GLYPH[f.icon] || '▸')).join('') +
      (st.places.recents.length ? '<div class="pk-h">RECENT · CLAUDE</div>' + st.places.recents.map((r) => row(r, GLYPH.recent, `${(WIN ? winParent(tild(r.path)) : tild(r.path).split('/').slice(0, -1).join('/')) || '~'} · ${rel(r.t)}`)).join('') : '');
    side.querySelectorAll('.pk-place').forEach((n) => (n.onclick = () => go(n.dataset.path, null)));
  }

  function renderList() {
    const box = root.querySelector('.pk-list');
    if (!st?.list) return;
    if (st.list.error) {
      box.innerHTML = `<div class="pk-empty err">⚠ ${esc(st.list.error)}: ${esc(tild(st.cwd))}</div>`;
      return updateFoot();
    }
    const items = visible();
    if (!items.length) {
      box.innerHTML = `<div class="pk-empty">${st.filter ? 'no folder matches “' + esc(st.filter) + '”' : 'no folders here — you can use this folder itself'}</div>`;
      return updateFoot();
    }
    box.innerHTML = items
      .map((e, i) => `<div class="pk-row${i === st.sel ? ' sel' : ''}${e.hidden ? ' hidden-dir' : ''}" data-i="${i}" style="animation-delay:${Math.min(i, 18) * 14}ms">
        <svg viewBox="0 0 24 24"><path class="fd-fill" d="${FOLDER}"/><path class="fd" d="${FOLDER}"/></svg>
        <span class="nm">${esc(e.name)}</span>
        <span class="badges">${e.worktree ? '<span class="badge wtb">⎇ worktree</span>' : e.git ? '<span class="badge git">⎇ git</span>' : ''}${e.claude ? '<span class="badge claude">✻ claude</span>' : ''}</span>
        <span class="dt">${e.modified ? rel(e.modified) : ''}</span></div>`)
      .join('');
    box.querySelectorAll('.pk-row').forEach((n) => {
      n.onclick = () => select(Number(n.dataset.i));
      n.ondblclick = () => go(items[Number(n.dataset.i)].path, null);
    });
    updateFoot();
  }

  function select(i) {
    st.sel = i;
    root.querySelectorAll('.pk-row').forEach((n) => n.classList.toggle('sel', Number(n.dataset.i) === i));
    root.querySelector(`.pk-row[data-i="${i}"]`)?.scrollIntoView({ block: 'nearest' });
    updateFoot();
  }

  const target = () => (st.sel >= 0 ? visible()[st.sel]?.path : null) || st.cwd;

  function updateFoot() {
    if (!st?.cwd) return;
    const t = target();
    const label = st.assign >= 0 ? `shortcut ${st.assign + 1} →` : st.mode === 'wt' ? 'worktree of' : 'terminal opens in';
    // The path is cut from its left (the folder's own name always shows); then the branch it's on, or that it isn't a repo.
    const g = st.assign >= 0 ? undefined : gitOf(t);
    // Who already works in that folder's working tree (gitInfo's `ais`): a fact, nothing to click. Ring and menus don't say it.
    const ais = g && g.repo && Array.isArray(g.ais) ? g.ais : [];
    const who = ais.length === 1 ? ais[0] : ais.length === 2 ? `${ais[0]} and ${ais[1]}` : `${ais.length} AI chats`;
    const working = ais.length ? `<span class="ai">· <i></i>${esc(who)} ${ais.length > 2 ? 'are' : ais.length === 2 ? 'are' : 'is'} working here</span>` : '';
    const tail = g ? (g.repo ? `<span class="br">⎇ ${esc(g.branch)}</span>${working}` : '<span class="nogit">· not a git repo</span>') : '';
    root.querySelector('.pk-sel').innerHTML = `<b>${label}</b><span class="p"><bdi>${esc(tild(t))}</bdi></span>${tail}`;
    acctFoot(t);
    // ⎇ New worktree…: only where the app can make one; live in a git repo, faint (and the line says why) when not.
    const wt = root.querySelector('.pk-wt'), use = root.querySelector('.pk-use');
    wt.hidden = !st.wtOk || st.assign >= 0 || !window.Worktree;
    const repo = !!(g && g.repo);
    wt.disabled = !repo;
    wt.title = repo ? `A separate copy of the repo, on a branch of its own (${WIN ? 'Alt+↩' : '⌥↩'})` : 'Only for folders in a git repo';
    // Opened with ⌥⇧⌘N, the two buttons swap weight.
    wt.classList.toggle('pk-ok', st.mode === 'wt' && !wt.hidden);
    use.classList.toggle('pk-ok', st.mode !== 'wt' || wt.hidden);
  }

  // The Claude account a new terminal's `claude` uses: a chip in the bottom bar, only with two or more accounts. It starts on the
  // account last used in the folder's repo (else the default one); a pick of the user's stays while the picker is open.
  const AH = (a) => esc(a.hue);
  async function acctFoot(path) {
    const box = root.querySelector('.pk-acct');
    if (!box || !st || !API.claudeAccounts || st.assign >= 0) return;
    let r = st.acctCache && st.acctCache[path];
    if (!r) {
      r = await API.claudeAccounts(path).catch(() => null);
      if (!st) return;
      (st.acctCache = st.acctCache || {})[path] = r;
    }
    if (!r || !r.multiple) return void (box.hidden = true);
    st.accts = r.accounts;
    if (!st.picked) st.account = (r.accounts.find((a) => a.id === r.last) || r.accounts[0]).id;
    const cur = r.accounts.find((a) => a.id === st.account) || r.accounts[0];
    box.hidden = false;
    box.innerHTML = `claude <button type="button" class="acct-chip" style="--ah:${AH(cur)}" aria-haspopup="menu" aria-label="Claude account: ${esc(cur.label)}"><i class="ac">${esc(cur.initial)}</i>${esc(cur.label)}<svg class="chev" viewBox="0 0 8 8"><path d="M1 2.5 4 5.5 7 2.5"/></svg></button>`;
    box.querySelector('.acct-chip').onclick = (e) => {
      e.stopPropagation();
      const old = box.querySelector('.pk-acct-menu');
      if (old) return old.remove();
      const m = document.createElement('div');
      m.className = 'pk-acct-menu';
      m.setAttribute('role', 'menu');
      m.innerHTML = r.accounts.map((a) => `<button type="button" role="menuitemradio" aria-checked="${a.id === cur.id}" data-id="${esc(a.id)}"><span class="ck">${a.id === cur.id ? '\u2713' : ''}</span><i class="ac" style="--ah:${AH(a)}">${esc(a.initial)}</i>${esc(a.label)}</button>`).join('');
      box.appendChild(m);
      m.querySelectorAll('button').forEach((b) => (b.onclick = () => ((st.account = b.dataset.id), (st.picked = true), m.remove(), acctFoot(path))));
      const away = (ev) => { if (!m.contains(ev.target)) (m.remove(), document.removeEventListener('pointerdown', away, true)); };
      setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
    };
  }

  // ⎇ New worktree… (or ⌥↩): the name sheet drops from the title bar over the picker; when the worktree is there, the
  // picker closes as it does for a folder and the app opens the AI in it.
  async function openWorktree(dir) {
    if (!st?.cwd || !window.Worktree || st.assign >= 0 || window.Worktree.isOpen()) return;
    const from = dir || target();
    const g = dir ? { repo: true } : gitCache.get(from);
    if (!st.wtOk || !g?.repo) return;
    const btn = root.querySelector('.pk-wt');
    btn.classList.add('loading');
    await window.Worktree.open({
      dir: from,
      host: root.querySelector('.pk'),
      account: st.account || undefined,
      onDone: (r) => close(() => API.worktreeOpen(r.open, r.ai, undefined, r.account)),
      onCancel: () => root.querySelector('.pk-wt')?.focus(),
    });
    btn.classList.remove('loading');
  }

  function choose() {
    if (!st?.cwd) return;
    if (st.assign >= 0) return saveAssign();
    // told: the bottom bar said who works here, so the new chat doesn't say it again.
    const t = target(), g = gitCache.get(t);
    pickDir(t, { told: !!(g && g.repo && g.ais && g.ais.length), account: st.account || undefined });
  }

  function pickDir(dir, meta) {
    const cb = st.onPick;
    close(() => cb && cb(dir, meta));
  }

  // force: the window's close light, which leaves even while a shortcut is being filled.
  function cancel(force) {
    if (!force && st?.assign >= 0) return endAssign();
    const cb = st?.onCancel;
    close(() => cb && cb());
  }

  // ---------- the shortcuts around the picker ----------

  function tile(s, i, side, delay) {
    const cls = `sc-tile ${side}${s ? (s.missing ? ' missing' : '') : ' empty'}${delay == null ? '' : ' in'}`;
    const anim = delay == null ? '' : ` style="animation-delay:${delay}ms"`;
    const shown = s ? s.display || tild(s.dir) : '';
    const tip = s ? esc(shown) + (s.missing ? ' (folder not found)' : '') : `Shortcut ${i + 1}: choose a folder`;
    // Under the name, the folder it's in (the name is the path's end).
    const body = s
      ? `<svg class="fold" viewBox="0 0 24 24"><path class="fd-fill" d="${FOLDER}"/><path class="fd" d="${FOLDER}"/><text x="12" y="16.4">&gt;_</text></svg>
         <span class="nm">${esc(s.name)}</span><span class="sub">${esc((WIN ? winParent(shown) || shown : shown.replace(/\/[^/]*$/, '')) || '/')}</span>`
      : `<svg class="plus" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><path d="M7.5 12h9M12 7.5v9"/></svg>
         <span class="nm">${st.assign === i ? 'pick a folder' : 'add folder'}</span>`;
    return `<div class="${cls}${st.assign === i ? ' assigning' : ''}" data-i="${i}" data-side="${side}" title="${tip}"${anim}><span class="n">${i + 1}</span>${body}</div>`;
  }

  function bind(n) {
    const i = Number(n.dataset.i);
    n.onclick = (e) => {
      e.stopPropagation();
      tileClick(i);
    };
    n.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (st.slots[i]) tileMenu(i, e.clientX, e.clientY);
    };
  }

  // The first time with the window's opening (each flies in from the picker); later, one place at a time (paint).
  function renderAround() {
    let i = 0;
    for (const [side, n] of SIDES) {
      const box = root.querySelector(`.pk-around.${side}`);
      if (!box) return;
      let html = '';
      for (let k = 0; k < n; k++, i++) html += tile(st.slots[i], i, side, 160 + i * 32);
      box.innerHTML = html;
    }
    root.querySelectorAll('.sc-tile').forEach(bind);
  }

  function paint(i, flash) {
    const old = root.querySelector(`.sc-tile[data-i="${i}"]`);
    if (!old) return;
    old.insertAdjacentHTML('afterend', tile(st.slots[i], i, old.dataset.side));
    old.remove();
    const n = root.querySelector(`.sc-tile[data-i="${i}"]`);
    bind(n);
    if (flash) n.classList.add('flash');
  }

  function tileClick(i) {
    if (window.Worktree?.isOpen()) return;
    const s = st.slots[i];
    if (s) return pickDir(s.dir);
    if (st.assign === i) return endAssign();
    startAssign(i);
  }

  // Filling place i: the picker's own choice (the button, Enter, a double-click's folder) goes into the place.
  function startAssign(i, dir) {
    const was = st.assign;
    st.assign = i;
    if (was >= 0 && was !== i) paint(was);
    paint(i);
    root.classList.add('assigning');
    root.querySelector('.pk-title .for').textContent = `pick a folder for shortcut ${i + 1}`;
    root.querySelector('.pk-use').textContent = `Save as shortcut ${i + 1}`;
    root.querySelector('.pk-cancel').textContent = 'Back';
    if (dir) go(dir, null);
    else updateFoot();
  }

  function endAssign() {
    const i = st.assign;
    st.assign = -1;
    if (i >= 0) paint(i);
    root.classList.remove('assigning');
    root.querySelector('.pk-title .for').textContent = st.forLabel;
    root.querySelector('.pk-use').textContent = 'Use this folder';
    root.querySelector('.pk-cancel').textContent = 'Cancel';
    updateFoot();
  }

  async function saveSlot(i, slot) {
    const next = st.slots.slice();
    while (next.length <= i) next.push(null);
    next[i] = slot;
    const around = st.around;
    const r = await API.saveSlots(next, around).catch(() => ({ error: 'network' }));
    if (!st || st.around !== around) return false;
    if (r.error) {
      note(`could not save shortcut: ${r.error}`);
      return false;
    }
    st.slots = r.slots;
    return true;
  }

  async function saveAssign() {
    const i = st.assign, dir = target();
    if (!(await saveSlot(i, { name: baseName(dir), dir }))) return;
    endAssign();
    paint(i, true);
    note(`shortcut ${i + 1} → ${st.slots[i].name}`);
  }

  function tileMenu(i, x, y) {
    if (window.Worktree?.isOpen()) return;
    root.querySelector('.pk-ctx')?.remove();
    const s = st.slots[i];
    const m = document.createElement('div');
    m.className = 'pk-ctx';
    m.style.left = Math.min(x, innerWidth - 230) + 'px';
    m.style.top = Math.min(y, innerHeight - 130) + 'px';
    const wt = s.git && !s.missing && st.wtOk ? '<button data-a="worktree">New worktree here…</button>' : '';
    m.innerHTML = `<div class="t">${esc(s.display || tild(s.dir))}</div><button data-a="open">New terminal here</button>${wt}<button data-a="change">Change folder…</button><button data-a="remove">Remove shortcut ${i + 1}</button>`;
    m.onmousedown = (e) => e.stopPropagation();
    m.onclick = async (e) => {
      const a = e.target.dataset.a;
      if (!a) return;
      m.remove();
      if (a === 'open') pickDir(s.dir);
      else if (a === 'worktree') openWorktree(s.dir);
      else if (a === 'change') startAssign(i, s.dir);
      else if (a === 'remove' && (await saveSlot(i, null))) paint(i);
    };
    root.appendChild(m);
  }

  function close(done) {
    const pk = root.querySelector('.pk');
    if (!pk || root.classList.contains('closing')) return;
    window.Worktree?.close();
    pk.classList.remove('crt-on');
    void pk.offsetWidth;
    pk.classList.add('crt-off');
    root.querySelector('.pk-ctx')?.remove();
    root.classList.add('closing');
    setTimeout(() => {
      root.classList.remove('on', 'around', 'assigning', 'closing');
      root.innerHTML = '';
      st = null;
      done && done();
    }, 430);
  }

  addEventListener('keydown', (e) => {
    // The name sheet has its own keys while it's open (worktree.js), and a closing picker has none.
    if (!st || !root.classList.contains('on') || window.Worktree?.isOpen() || root.classList.contains('closing')) return;
    const n = visible().length;
    if (e.key === 'Escape') {
      e.stopPropagation();
      const menu = root.querySelector('.pk-ctx');
      if (menu) menu.remove();
      else cancel();
    } else if (e.key === 'ArrowDown' && n) {
      e.preventDefault();
      select(Math.min(n - 1, st.sel + 1));
    } else if (e.key === 'ArrowUp' && n) {
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) up();
      else select(Math.max(0, st.sel - 1));
    } else if ((e.key === 'ArrowRight' || (e.key === 'ArrowDown' && (e.metaKey || e.ctrlKey))) && st.sel >= 0) {
      e.preventDefault();
      go(visible()[st.sel].path, null);
    } else if (e.key === 'ArrowLeft' && document.activeElement?.tagName !== 'INPUT') {
      e.preventDefault();
      up();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // ⌥↩ is ⎇ New worktree…; opened for a worktree (⌥⇧⌘N), ↩ is too. Not in a git repo: nothing.
      if (e.altKey || (st.mode === 'wt' && st.assign < 0)) openWorktree();
      else choose();
    }
  }, true);

  // Gone at once, no closing animation: the overlay is being hidden by the app (Show in Finder).
  function dismiss() {
    if (!st) return;
    root.classList.remove('on', 'around', 'assigning', 'closing');
    root.innerHTML = '';
    st = null;
  }

  window.Picker = { open, isOpen: () => !!st, dismiss };
})();
