(() => {
  'use strict';

  const view = document.getElementById('ext-view');
  if (!view || !window.ext) return;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmtNum = (n) => {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
    return String(v);
  };

  const BUILTINS_META = [
    { key: 'codeRunner', name: 'Code Runner (Python, C#, JS, TS, Go)', desc: 'Run files directly in fterm terminal with F5 or Run button.' },
    { key: 'htmlPreview', name: 'Live HTML / SVG Preview', desc: 'Built-in live preview pane + open in default browser.' },
    { key: 'wordWrap', name: 'Editor Word Wrap', desc: 'Wrap long lines inside Monaco code editor.' },
    { key: 'minimap', name: 'Editor Minimap', desc: 'Show VS Code style code minimap on the right side.' },
  ];

  let store = { installed: [], builtins: { codeRunner: true, htmlPreview: true, wordWrap: true, minimap: false } };
  let marketItems = [];
  let activeTab = 'market'; // 'market' | 'installed' | 'builtins'
  let selected = null;
  let busyIds = new Set();
  let searchTimer = 0;
  let loadingMarket = false;
  let covering = false;
  let inited = false;

  view.innerHTML =
    '<div class="ext-shell">' +
    '  <aside class="ext-side">' +
    '    <div class="ext-head">' +
    '      <div class="ext-head-top"><span class="ext-title">Extensions</span><span class="ext-sub">Open VSX + Built-in</span></div>' +
    '      <input class="ext-search" id="ext-q" type="search" placeholder="Search VS Code extensions (python, c#, prettier, theme…)" autocomplete="off">' +
    '      <div class="ext-tabs">' +
    '        <button type="button" class="ext-tab on" data-etab="market">Marketplace</button>' +
    '        <button type="button" class="ext-tab" data-etab="installed">Installed (<span id="ext-cnt">0</span>)</button>' +
    '        <button type="button" class="ext-tab" data-etab="builtins">Built-in</button>' +
    '      </div>' +
    '    </div>' +
    '    <div class="ext-list" id="ext-list"></div>' +
    '  </aside>' +
    '  <main class="ext-detail" id="ext-detail"><div class="ext-empty">Select an extension to view details or install from Open VSX Marketplace.</div></main>' +
    '</div>';

  const qEl = view.querySelector('#ext-q');
  const listEl = view.querySelector('#ext-list');
  const detailEl = view.querySelector('#ext-detail');
  const cntEl = view.querySelector('#ext-cnt');

  const isInstalled = (id) => store.installed.some((x) => x.id === id);

  function applyEditorBuiltins() {
    window.FileEditor?.applySettings?.({
      wordWrap: store.builtins.wordWrap !== false,
      minimap: !!store.builtins.minimap,
    });
  }

  function iconHtml(item) {
    if (item.iconUrl) return `<div class="ext-ico"><img src="${esc(item.iconUrl)}" alt="" loading="lazy"></div>`;
    const ch = (item.displayName || item.name || 'E').slice(0, 1).toUpperCase();
    return `<div class="ext-ico">${esc(ch)}</div>`;
  }

  function renderList() {
    cntEl.textContent = String(store.installed.length);
    view.querySelectorAll('.ext-tab').forEach((b) => b.classList.toggle('on', b.dataset.etab === activeTab));

    if (activeTab === 'builtins') {
      listEl.innerHTML =
        '<div class="ext-sec">Built-in fterm IDE Extensions</div>' +
        BUILTINS_META.map((b) =>
          `<label class="ext-builtin-row">
            <div class="ext-meta"><div class="ext-name">${esc(b.name)}</div><div class="ext-desc">${esc(b.desc)}</div></div>
            <input class="ext-switch" type="checkbox" data-bkey="${esc(b.key)}" ${store.builtins[b.key] ? 'checked' : ''}>
          </label>`
        ).join('');
      return;
    }

    const items = activeTab === 'installed' ? store.installed : marketItems;
    if (loadingMarket && activeTab === 'market') {
      listEl.innerHTML = '<div class="ext-empty">Searching Open VSX Registry…</div>';
      return;
    }
    if (!items.length) {
      listEl.innerHTML = `<div class="ext-empty">${activeTab === 'installed' ? 'No extensions installed yet. Browse Marketplace to install VS Code extensions.' : 'No extensions found.'}</div>`;
      return;
    }

    listEl.innerHTML = items.map((it) => {
      const inst = isInstalled(it.id);
      const busy = busyIds.has(it.id);
      const sel = selected && selected.id === it.id;
      return `<div class="ext-row${sel ? ' sel' : ''}" data-eid="${esc(it.id)}">
        ${iconHtml(it)}
        <div class="ext-meta">
          <div class="ext-name">${esc(it.displayName || it.name)}</div>
          <div class="ext-desc">${esc(it.description || '')}</div>
          <div class="ext-pub"><span>${esc(it.namespace)}</span>${it.downloads ? `<span>↓ ${fmtNum(it.downloads)}</span>` : ''}${it.version ? `<span>v${esc(it.version)}</span>` : ''}</div>
        </div>
        <button type="button" class="ext-btn${inst ? ' danger' : ''}" data-eact="${inst ? 'uninstall' : 'install'}" data-eid="${esc(it.id)}" ${busy ? 'disabled' : ''}>
          ${busy ? '…' : inst ? 'Uninstall' : 'Install'}
        </button>
      </div>`;
    }).join('');
  }

  function renderDetail() {
    if (!selected) {
      detailEl.innerHTML = '<div class="ext-empty">Select an extension to view details or install from Open VSX Marketplace.</div>';
      return;
    }
    const instObj = store.installed.find((x) => x.id === selected.id);
    const it = instObj || selected;
    const inst = !!instObj;
    const busy = busyIds.has(it.id);
    const c = it.contributes || {};
    const tags = [
      ...(c.languages || []).map((l) => `lang:${l}`),
      ...(c.themes || []).map((t) => `theme:${t}`),
      ...(c.grammars || []).slice(0, 6).map((g) => `grammar:${g}`),
      ...(c.snippets || []).map((s) => `snippets:${s}`),
    ];

    detailEl.innerHTML = `
      <div class="ext-detail-head">
        ${iconHtml(it)}
        <div class="ext-meta">
          <div class="ext-detail-title">${esc(it.displayName || it.name)}</div>
          <div class="ext-detail-id">${esc(it.id)} · v${esc(it.version || '?')}${it.downloads ? ` · ${fmtNum(it.downloads)} downloads` : ''}</div>
          <div class="ext-detail-actions">
            <button type="button" class="ext-btn${inst ? ' danger' : ''}" data-eact="${inst ? 'uninstall' : 'install'}" data-eid="${esc(it.id)}" ${busy ? 'disabled' : ''}>
              ${busy ? 'Working…' : inst ? 'Uninstall' : 'Install'}
            </button>
            ${inst ? '<span class="ext-tag">Installed (.vsix)</span>' : ''}
          </div>
        </div>
      </div>
      <div style="font-size:13px;line-height:1.55;color:var(--txt);">${esc(it.description || 'No description provided.')}</div>
      ${tags.length ? `<div><div class="ext-sec" style="padding-left:0">Contributions</div><div class="ext-tags">${tags.map((t) => `<span class="ext-tag">${esc(t)}</span>`).join('')}</div></div>` : ''}
      ${inst && it.dir ? `<div style="font-size:11px;color:var(--dim);">Installed path: <code>${esc(it.dir)}</code></div>` : ''}
    `;
  }

  async function doSearch(q) {
    loadingMarket = true;
    renderList();
    const res = await window.ext.search(q).catch((e) => ({ ok: false, error: e.message, items: [] }));
    loadingMarket = false;
    marketItems = Array.isArray(res.items) ? res.items : [];
    if (!selected && marketItems.length) selected = marketItems[0];
    renderList();
    renderDetail();
  }

  async function handleAction(act, id) {
    const item = marketItems.find((x) => x.id === id) || store.installed.find((x) => x.id === id) || selected;
    if (!item || busyIds.has(id)) return;
    busyIds.add(id);
    renderList();
    renderDetail();
    try {
      const res = act === 'install' ? await window.ext.install(item) : await window.ext.uninstall(id);
      if (res && res.ok && res.store) {
        store = res.store;
        if (act === 'install' && res.extension) selected = res.extension;
        window.toast?.(act === 'install' ? `Installed ${item.displayName || item.name}` : `Uninstalled ${item.displayName || item.name}`);
      } else {
        window.toast?.(`Extension error: ${(res && res.error) || 'failed'}`);
      }
    } finally {
      busyIds.delete(id);
      renderList();
      renderDetail();
    }
  }

  view.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-etab]');
    if (tabBtn) {
      activeTab = tabBtn.dataset.etab;
      renderList();
      return;
    }
    const actBtn = e.target.closest('[data-eact]');
    if (actBtn) {
      e.stopPropagation();
      handleAction(actBtn.dataset.eact, actBtn.dataset.eid);
      return;
    }
    const row = e.target.closest('.ext-row[data-eid]');
    if (row) {
      const id = row.dataset.eid;
      selected = marketItems.find((x) => x.id === id) || store.installed.find((x) => x.id === id) || null;
      renderList();
      renderDetail();
    }
  });

  view.addEventListener('change', async (e) => {
    const sw = e.target.closest('.ext-switch[data-bkey]');
    if (!sw) return;
    const res = await window.ext.toggleBuiltin(sw.dataset.bkey, sw.checked).catch(() => null);
    if (res && res.store) {
      store = res.store;
      applyEditorBuiltins();
    }
  });

  qEl.addEventListener('input', () => {
    activeTab = 'market';
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => doSearch(qEl.value), 320);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || view.hidden) return;
    e.preventDefault();
    if (window.GitView?.view) window.GitView.view('dash');
    else setVisible(false);
  });

  async function init() {
    if (inited) return;
    inited = true;
    store = await window.ext.list().catch(() => store);
    applyEditorBuiltins();
    await doSearch('');
  }

  async function setVisible(show) {
    const next = !!show;
    if (next !== covering) {
      covering = next;
      window.__setMapCovered?.(next);
    }
    view.hidden = !next;
    if (next) {
      await init();
      renderList();
      renderDetail();
      qEl.focus();
    }
  }

  // Load saved editor settings on startup.
  window.ext.list().then((s) => {
    if (s && s.builtins) {
      store = s;
      applyEditorBuiltins();
    }
  }).catch(() => {});

  window.ExtensionsView = { setVisible, isOpen: () => !view.hidden };
})();
