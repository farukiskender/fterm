(() => {
  'use strict';

  const view = document.getElementById('vsc-view');
  if (!view || !window.vsc) return;

  const FE = window.FileEditor;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const CP = {
    'chevron-down': 0xeab4, 'chevron-right': 0xeab6,
    folder: 0xea83, 'folder-opened': 0xeaf7, file: 0xea7b,
    'new-file': 0xea7f, 'new-folder': 0xea80, refresh: 0xeb37,
    terminal: 0xea85, 'go-to-file': 0xea94, 'open-preview': 0xeb28,
    edit: 0xea73, save: 0xeb4b, rocket: 0xeb44, close: 0xea76, play: 0xeb2c,
  };
  const ci = (name, cls = '') => `<i class="vs-ci${cls ? ` ${cls}` : ''}">${CP[name] ? String.fromCodePoint(CP[name]) : ''}</i>`;
  const iconSheet = document.head.appendChild(document.createElement('style')).sheet;
  const iconsDone = new Set();
  function fileIcon(nameOrPath) {
    const G = window.GitIcons;
    if (!G || !G.svg) return ci('file');
    const norm = String(nameOrPath || '').replace(/\\/g, '/');
    const name = norm.slice(norm.lastIndexOf('/') + 1).toLowerCase();
    let icon = G.names && G.names[name];
    const parts = name.split('.');
    for (let i = 1; !icon && i < parts.length; i++) icon = G.ext && G.ext[parts.slice(i).join('.')];
    if (!icon || !G.svg[icon]) icon = 'file';
    if (!iconsDone.has(icon)) {
      iconsDone.add(icon);
      try {
        iconSheet.insertRule(`#vsc-view .vs-fi.mi-${CSS.escape(icon)} { background-image: url("data:image/svg+xml,${encodeURIComponent(G.svg[icon])}"); }`, iconSheet.cssRules.length);
      } catch {}
    }
    return `<span class="vs-fi mi-${esc(icon)}"></span>`;
  }
  const WIN = window.__platform === 'win32';

  let open = false;
  let rail = 'explorer'; // 'explorer' | 'search' | 'extensions'
  let rootDir = '';
  try { rootDir = localStorage.getItem('vsc.rootDir') || ''; } catch {}
  const expanded = new Set();
  const dirCache = new Map();
  let selectedPath = '';
  let activeTab = null;
  let covering = false;
  let searchMatches = [];
  let searchTimer = 0;

  view.innerHTML =
    '<div class="vsc-body">' +
    '  <div class="vsc-rail">' +
    '    <button type="button" class="vsc-rail-btn on" data-rail="explorer" title="Explorer (Files)">' +
    '      <svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>' +
    '    </button>' +
    '    <button type="button" class="vsc-rail-btn" data-rail="search" title="Search in Workspace">' +
    '      <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>' +
    '    </button>' +
    '    <button type="button" class="vsc-rail-btn" data-rail="git" title="Source Control">' +
    '      <svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="8" r="2.5"/><path d="M6 8.5v7M18 10.5c0 4-4 4.5-12 5.5"/></svg>' +
    '    </button>' +
    '    <button type="button" class="vsc-rail-btn" data-rail="extensions" title="Extensions (Open VSX)">' +
    '      <svg viewBox="0 0 24 24"><rect x="3" y="3" width="7.5" height="7.5" rx="1.2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.2"/><rect x="14.5" y="2.5" width="7" height="7" rx="1.2"/></svg>' +
    '    </button>' +
    '  </div>' +
    '  <aside class="vsc-side" id="vsc-side">' +
    '    <div class="vsc-side-head"><span id="vsc-side-title">Explorer</span><div class="vsc-side-acts" id="vsc-side-acts"></div></div>' +
    '    <div id="vsc-side-body" style="display:flex;flex-direction:column;flex:1;min-height:0"></div>' +
    '  </aside>' +
    '  <div class="vsc-sash" id="vsc-sash"></div>' +
    '  <main class="vsc-main">' +
    '    <div id="vsc-ed-shell" style="display:flex;flex-direction:column;flex:1;min-height:0">' +
    '      <div class="vsc-tabs"><div class="vsc-tabrow" id="vsc-tabrow"></div><div class="vsc-eda" id="vsc-eda"></div></div>' +
    '      <div class="vsc-crumbs" id="vsc-crumbs"></div>' +
    '      <div class="vsc-ed-host" id="vsc-ed-host"><div class="vsc-welcome" id="vsc-welcome"><div>VSC Mode · fterm Theme</div><button type="button" class="vsc-open-btn" data-vact="pick-folder">Open Folder…</button></div></div>' +
    '    </div>' +
    '    <div class="vsc-ext-mount" id="vsc-ext-mount" hidden></div>' +
    '  </main>' +
    '</div>' +
    '<div class="vsc-status" id="vsc-status"><div class="vsc-status-left" id="vsc-st-left"></div><div class="vsc-status-right" id="vsc-st-right"></div></div>';

  const sideEl = view.querySelector('#vsc-side');
  const sideTitleEl = view.querySelector('#vsc-side-title');
  const sideActsEl = view.querySelector('#vsc-side-acts');
  const sideBodyEl = view.querySelector('#vsc-side-body');
  const tabRowEl = view.querySelector('#vsc-tabrow');
  const edaEl = view.querySelector('#vsc-eda');
  const crumbsEl = view.querySelector('#vsc-crumbs');
  const edHostEl = view.querySelector('#vsc-ed-host');
  const edShellEl = view.querySelector('#vsc-ed-shell');
  const welcomeEl = view.querySelector('#vsc-welcome');
  const extMountEl = view.querySelector('#vsc-ext-mount');
  const extViewEl = document.getElementById('ext-view');

  async function loadDir(dir) {
    const res = await window.vsc.listDir(dir);
    if (res && res.ok) dirCache.set(dir, res.items || []);
  }

  function renderTreeRows(dir, depth) {
    const items = dirCache.get(dir) || [];
    let html = '';
    for (const it of items) {
      const pad = 10 + depth * 14;
      const sel = selectedPath === it.path ? ' sel' : '';
      const dim = it.dim ? ' dim' : '';
      if (it.isDir) {
        const isExp = expanded.has(it.path);
        html += `<div class="vsc-node${sel}${dim}" data-dir="${esc(it.path)}" style="padding-left:${pad}px">` +
          `${ci(isExp ? 'chevron-down' : 'chevron-right')}${ci(isExp ? 'folder-opened' : 'folder')}` +
          `<span class="vsc-node-name">${esc(it.name)}</span>` +
          `<span class="vsc-node-acts"><button type="button" class="vsc-ico-btn" data-reveal="${esc(it.path)}" title="Reveal in Explorer">${ci('go-to-file')}</button></span>` +
          '</div>';
        if (isExp) html += renderTreeRows(it.path, depth + 1);
      } else {
        const icon = fileIcon(it.name);
        html += `<div class="vsc-node${sel}" data-file="${esc(it.path)}" style="padding-left:${pad}px">` +
          `<span style="width:14px;display:inline-block"></span>${icon}` +
          `<span class="vsc-node-name">${esc(it.name)}</span>` +
          `<span class="vsc-node-acts"><button type="button" class="vsc-ico-btn" data-reveal="${esc(it.path)}" title="Go to Folder">${ci('folder-opened')}</button></span>` +
          '</div>';
      }
    }
    return html;
  }

  function renderSide() {
    view.querySelectorAll('.vsc-rail-btn').forEach((b) => b.classList.toggle('on', b.dataset.rail === rail));
    if (rail === 'extensions') {
      sideEl.hidden = true;
      edShellEl.hidden = true;
      extMountEl.hidden = false;
      if (extViewEl && extViewEl.parentElement !== extMountEl) extMountEl.appendChild(extViewEl);
      window.ExtensionsView?.setVisible?.(true);
      return;
    }

    sideEl.hidden = false;
    edShellEl.hidden = false;
    extMountEl.hidden = true;
    const appEl = document.getElementById('app');
    if (extViewEl && appEl && extViewEl.parentElement === extMountEl) appEl.prepend(extViewEl);
    window.ExtensionsView?.setVisible?.(false);

    if (rail === 'explorer') {
      sideTitleEl.textContent = 'Explorer';
      sideActsEl.innerHTML =
        `<button type="button" class="vsc-ico-btn" data-vact="new-file" title="New File">${ci('new-file')}</button>` +
        `<button type="button" class="vsc-ico-btn" data-vact="new-folder" title="New Folder">${ci('new-folder')}</button>` +
        `<button type="button" class="vsc-ico-btn" data-vact="refresh-tree" title="Refresh">${ci('refresh')}</button>` +
        `<button type="button" class="vsc-ico-btn" data-vact="open-term" title="Open Terminal Here">${ci('terminal')}</button>`;
      if (!rootDir) {
        sideBodyEl.innerHTML = '<div style="padding:18px 12px;text-align:center;color:var(--dim);font-size:12px;"><p style="margin-bottom:10px">No folder opened.</p><button type="button" class="vsc-open-btn" data-vact="pick-folder">Open Folder…</button></div>';
        return;
      }
      const folderName = rootDir.split(/[\\/]/).filter(Boolean).pop() || rootDir;
      sideBodyEl.innerHTML =
        `<div class="vsc-folder-bar"><span class="vsc-folder-name" title="${esc(rootDir)}">${esc(folderName)}</span><button type="button" class="vsc-ico-btn" data-vact="pick-folder" title="Change Folder">${ci('folder-opened')}</button></div>` +
        `<div class="vsc-tree" id="vsc-tree">${renderTreeRows(rootDir, 0)}</div>`;
    } else if (rail === 'search') {
      sideTitleEl.textContent = 'Search';
      sideActsEl.innerHTML = '';
      sideBodyEl.innerHTML =
        `<div class="vsc-search-box"><input class="vsc-search-in" id="vsc-search-in" type="search" placeholder="${rootDir ? 'Search in workspace…' : 'Open a folder first…'}" autocomplete="off"></div>` +
        `<div class="vsc-tree" id="vsc-search-res">${searchMatches.map((m) =>
          `<div class="vsc-match" data-mfile="${esc(m.file)}" data-mline="${m.line}"><div class="vsc-match-file">${esc(m.rel)}:${m.line}</div><div class="vsc-match-line">${esc(m.text)}</div></div>`
        ).join('') || '<div style="padding:14px;color:var(--dim);font-size:11.5px;">Type to search files in workspace.</div>'}</div>`;
      const sin = sideBodyEl.querySelector('#vsc-search-in');
      if (sin) {
        sin.oninput = () => {
          clearTimeout(searchTimer);
          searchTimer = setTimeout(async () => {
            if (!rootDir) return;
            const res = await window.vsc.search(rootDir, sin.value);
            searchMatches = (res && res.matches) || [];
            const resEl = sideBodyEl.querySelector('#vsc-search-res');
            if (resEl) {
              resEl.innerHTML = searchMatches.map((m) =>
                `<div class="vsc-match" data-mfile="${esc(m.file)}" data-mline="${m.line}"><div class="vsc-match-file">${esc(m.rel)}:${m.line}</div><div class="vsc-match-line">${esc(m.text)}</div></div>`
              ).join('') || '<div style="padding:14px;color:var(--dim);font-size:11.5px;">No matches.</div>';
            }
          }, 260);
        };
      }
    }
  }

  function updateStatusBar(tabId) {
    const stLeft = view.querySelector('#vsc-st-left');
    const stRight = view.querySelector('#vsc-st-right');
    if (!stLeft || !stRight) return;
    const folderName = rootDir ? (rootDir.split(/[\\/]/).filter(Boolean).pop() || rootDir) : 'No Folder';
    stLeft.innerHTML = `<span class="vsc-status-item" data-vact="pick-folder" title="${esc(rootDir || 'Open Folder')}">${ci('folder-opened')}${esc(folderName)}</span>` +
      `<span class="vsc-status-item" data-vact="open-term" title="Open Integrated Terminal">${ci('terminal')}Terminal</span>`;
    if (!tabId) {
      stRight.innerHTML = '<span class="vsc-status-item">UTF-8</span>';
      return;
    }
    const st = typeof FE.status === 'function' ? FE.status(tabId) : null;
    const items = [];
    if (st?.preview) {
      items.push('<span class="vsc-status-item">Preview</span>');
    } else if (st?.line || st?.col) {
      items.push(`<span class="vsc-status-item">Ln ${st.line || 1}, Col ${st.col || 1}</span>`);
    }
    if (st?.indent) items.push(`<span class="vsc-status-item">${esc(st.indent)}</span>`);
    items.push(`<span class="vsc-status-item">${esc(st?.encoding || 'UTF-8')}</span>`);
    if (st?.eol) items.push(`<span class="vsc-status-item">${esc(st.eol)}</span>`);
    if (st?.language) items.push(`<span class="vsc-status-item">${esc(st.language)}</span>`);
    stRight.innerHTML = items.join('');
  }

  function renderEditorChrome() {
    if (!FE || !open || rail === 'extensions') return;
    if (FE.host.parentElement !== edHostEl) edHostEl.appendChild(FE.host);
    const list = FE.list();
    if (!list.length) {
      FE.host.hidden = true;
      welcomeEl.hidden = false;
      tabRowEl.innerHTML = '';
      edaEl.innerHTML = `<button type="button" class="vsc-ico-btn" data-vact="open-term" title="Open Terminal Here">${ci('terminal')}</button>`;
      crumbsEl.innerHTML = '';
      updateStatusBar(null);
      return;
    }
    if (!activeTab || !list.some((x) => x.id === activeTab)) {
      activeTab = FE.current() || list[list.length - 1].id;
    }
    welcomeEl.hidden = true;
    FE.host.hidden = false;
    tabRowEl.innerHTML = list.map((f) =>
      `<div class="vsc-tab${activeTab === f.id ? ' on' : ''}" data-vtab="${esc(f.id)}" title="${esc(f.tip)}">` +
      `${fileIcon(f.name)}<span>${esc(f.name)}${f.dirty ? ' ●' : ''}</span>` +
      `<span class="vsc-tab-x" data-vclose="${esc(f.id)}">×</span></div>`
    ).join('');
    const acts = FE.actions(activeTab).map((b) =>
      `<a class="vs-al${b.label ? ' vs-btn' : ''}" data-fact="${b.act}" title="${esc(b.title)}">${ci(b.icon)}${b.label ? `<span>${esc(b.label)}</span>` : ''}</a>`
    ).join('');
    edaEl.innerHTML = acts + `<a class="vs-al" data-vact="open-term" title="Open Terminal Here">${ci('terminal')}</a>`;
    const parts = FE.crumbs(activeTab);
    crumbsEl.innerHTML = parts.map((p) => `<span>${esc(p)}</span>`).join(ci('chevron-right'));
    updateStatusBar(activeTab);
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }

  async function pick(id) {
    if (!FE || !id) return;
    activeTab = id;
    renderEditorChrome();
    await FE.show(id);
    FE.focus();
  }

  async function openFolder() {
    const res = await window.vsc.pickFolder();
    if (!res || res.canceled || !res.dir) return;
    rootDir = res.dir;
    try { localStorage.setItem('vsc.rootDir', rootDir); } catch {}
    expanded.clear();
    dirCache.clear();
    await loadDir(rootDir);
    renderSide();
  }

  view.addEventListener('click', async (e) => {
    const railBtn = e.target.closest('[data-rail]');
    if (railBtn) {
      const target = railBtn.dataset.rail;
      if (target === 'git') {
        if (window.GitView?.view) window.GitView.view('git');
        return;
      }
      rail = target;
      renderSide();
      renderEditorChrome();
      return;
    }

    const rev = e.target.closest('[data-reveal]');
    if (rev) {
      e.stopPropagation();
      window.webkit?.messageHandlers?.files?.postMessage({ type: 'reveal', path: rev.dataset.reveal });
      return;
    }

    const vact = e.target.closest('[data-vact]')?.dataset.vact;
    if (vact === 'pick-folder') return openFolder();
    if (vact === 'open-term') return window.vsc.openTerminal(rootDir || '');
    if (vact === 'refresh-tree' && rootDir) {
      dirCache.clear();
      await loadDir(rootDir);
      for (const d of expanded) await loadDir(d);
      return renderSide();
    }
    if ((vact === 'new-file' || vact === 'new-folder') && rootDir) {
      const treeEl = sideBodyEl.querySelector('#vsc-tree');
      if (!treeEl) return;
      const existing = treeEl.querySelector('.vsc-inline-wrap');
      if (existing) existing.remove();
      const wrap = document.createElement('div');
      wrap.className = 'vsc-inline-wrap';
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'vsc-inline-in';
      inp.placeholder = vact === 'new-file' ? 'New file name (Enter)…' : 'New folder name (Enter)…';
      wrap.appendChild(inp);
      treeEl.prepend(wrap);
      inp.focus();
      let done = false;
      const commit = async (save) => {
        if (done) return;
        done = true;
        const val = inp.value.trim();
        wrap.remove();
        if (save && val) {
          if (vact === 'new-file') await window.vsc.createFile(rootDir, val);
          else await window.vsc.createFolder(rootDir, val);
          await loadDir(rootDir);
          renderSide();
        }
      };
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); commit(false); }
      });
      inp.addEventListener('blur', () => commit(false));
      return;
    }

    const dirEl = e.target.closest('[data-dir]');
    if (dirEl) {
      const d = dirEl.dataset.dir;
      selectedPath = d;
      if (expanded.has(d)) expanded.delete(d);
      else {
        expanded.add(d);
        if (!dirCache.has(d)) await loadDir(d);
      }
      return renderSide();
    }

    const fileEl = e.target.closest('[data-file]');
    if (fileEl) {
      selectedPath = fileEl.dataset.file;
      renderSide();
      await window.vsc.openFile(fileEl.dataset.file, null, rootDir);
      return;
    }

    const mEl = e.target.closest('[data-mfile]');
    if (mEl) {
      await window.vsc.openFile(mEl.dataset.mfile, Number(mEl.dataset.mline) || 1, rootDir);
      return;
    }

    const closer = e.target.closest('[data-vclose]');
    if (closer) {
      e.stopPropagation();
      await FE?.close(closer.dataset.vclose);
      renderEditorChrome();
      return;
    }

    const tab = e.target.closest('[data-vtab]');
    if (tab) return pick(tab.dataset.vtab);

    const fact = e.target.closest('[data-fact]')?.dataset.fact;
    if (fact) return FE?.act(fact);
  });

  // Resizable sidebar sash
  const sash = view.querySelector('#vsc-sash');
  if (sash) {
    sash.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = sideEl.getBoundingClientRect().width;
      const onMove = (ev) => {
        sideEl.style.width = `${Math.max(180, Math.min(460, startW + (ev.clientX - startX)))}px`;
        FE?.host?.querySelector('.monaco-editor') && window.dispatchEvent(new Event('resize'));
      };
      const onUp = () => {
        removeEventListener('mousemove', onMove);
        removeEventListener('mouseup', onUp);
      };
      addEventListener('mousemove', onMove);
      addEventListener('mouseup', onUp);
    });
  }

  document.addEventListener('keydown', (e) => {
    if (!open || e.key !== 'Escape') return;
    if (e.target.closest?.('.fe-host')) return;
    e.preventDefault();
    if (window.GitView?.view) window.GitView.view('dash');
    else setVisible(false);
  });

  FE?.onChange(() => {
    if (open) renderEditorChrome();
  });

  async function setVisible(show) {
    const next = !!show;
    open = next;
    if (next !== covering) {
      covering = next;
      window.__setMapCovered?.(next);
    }
    view.hidden = !next;
    if (next) {
      if (rootDir && !dirCache.has(rootDir)) await loadDir(rootDir);
      renderSide();
      renderEditorChrome();
      if (activeTab && rail !== 'extensions') await FE?.show(activeTab);
    } else {
      const appEl = document.getElementById('app');
      if (extViewEl && appEl && extViewEl.parentElement === extMountEl) appEl.prepend(extViewEl);
      window.ExtensionsView?.setVisible?.(false);
    }
  }

  window.VscView = {
    setVisible,
    pick,
    isOpen: () => open,
  };
})();
