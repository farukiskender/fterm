(() => {
  'use strict';

  const view = document.getElementById('remote-view');
  if (!view || !window.remote) return;

  const FE = window.FileEditor;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmtBytes = (b) => {
    const n = Number(b || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
  };
  const fmtDate = (ms) => {
    if (!ms) return '';
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  let open = false;
  let covering = false;
  let profiles = [];
  let selectedId = null;
  let sessions = new Map(); // profileId -> { state, connectedAt, idleTimeoutMin, error? }
  let localDir = '';
  let localItems = [];
  let localSel = null;
  let remoteDir = '/';
  let remoteItems = [];
  let remoteSel = null;
  let activeEdit = null; // { tmpPath, remotePath, tabId, status }
  const transferList = new Map();

  view.innerHTML =
    '<div class="rm-body">' +
    '  <aside class="rm-rail">' +
    '    <div class="rm-rail-head"><span>Servers</span><button type="button" class="rm-btn pri" id="rm-add">+ New</button></div>' +
    '    <div class="rm-profiles" id="rm-profiles"></div>' +
    '  </aside>' +
    '  <main class="rm-main">' +
    '    <div class="rm-toolbar">' +
    '      <b id="rm-active-name">No server selected</b>' +
    '      <span class="rm-status" id="rm-active-st"></span>' +
    '      <span class="rm-toolbar-sp"></span>' +
    '      <button type="button" class="rm-btn pri" id="rm-conn-btn" disabled>Connect</button>' +
    '      <button type="button" class="rm-btn" id="rm-ssh-btn" hidden>Open SSH Terminal</button>' +
    '    </div>' +
    '    <div class="rm-panes">' +
    '      <section class="rm-pane">' +
    '        <div class="rm-pane-head">' +
    '          <span class="rm-pane-lbl">Local</span>' +
    '          <input class="rm-path" id="rm-local-path" spellcheck="false">' +
    '          <button type="button" class="rm-btn" id="rm-local-up" title="Up">..</button>' +
    '          <button type="button" class="rm-btn" id="rm-local-pick" title="Browse folder">Dir</button>' +
    '          <button type="button" class="rm-btn" id="rm-local-ref" title="Refresh">↻</button>' +
    '          <button type="button" class="rm-btn pri" id="rm-upload" title="Upload selected file to remote">→ Upload</button>' +
    '        </div>' +
    '        <div class="rm-list" id="rm-local-list"></div>' +
    '      </section>' +
    '      <section class="rm-pane">' +
    '        <div class="rm-pane-head">' +
    '          <span class="rm-pane-lbl">Remote</span>' +
    '          <input class="rm-path" id="rm-remote-path" spellcheck="false">' +
    '          <button type="button" class="rm-btn" id="rm-remote-up" title="Up">..</button>' +
    '          <button type="button" class="rm-btn" id="rm-remote-ref" title="Refresh">↻</button>' +
    '          <button type="button" class="rm-btn" id="rm-remote-mkdir" title="New Folder">+ Dir</button>' +
    '          <button type="button" class="rm-btn" id="rm-remote-edit" title="Edit in Monaco">Edit</button>' +
    '          <button type="button" class="rm-btn pri" id="rm-download" title="Download selected file">← Get</button>' +
    '          <button type="button" class="rm-btn danger" id="rm-remote-del" title="Delete selected">Del</button>' +
    '        </div>' +
    '        <div class="rm-list" id="rm-remote-list"></div>' +
    '      </section>' +
    '    </div>' +
    '    <div class="rm-ed-drawer" id="rm-ed-drawer" hidden>' +
    '      <div class="rm-ed-head"><b id="rm-ed-title"></b><span class="rm-status" id="rm-ed-st"></span><span class="rm-toolbar-sp"></span><button type="button" class="rm-btn" id="rm-ed-sync">Upload Now</button><button type="button" class="rm-btn" id="rm-ed-close">Close</button></div>' +
    '      <div class="rm-ed-host" id="rm-ed-host"></div>' +
    '    </div>' +
    '    <div class="rm-queue">' +
    '      <div class="rm-queue-head"><span>Transfers</span><button type="button" class="rm-btn" id="rm-tr-clear" style="padding:1px 6px;font-size:10px">Clear</button></div>' +
    '      <div class="rm-queue-list" id="rm-queue-list"></div>' +
    '    </div>' +
    '  </main>' +
    '</div>' +
    '<div class="rm-modal-bg" id="rm-modal-bg" hidden>' +
    '  <div class="rm-modal">' +
    '    <h3 id="rm-modal-title">New Server Profile</h3>' +
    '    <input type="hidden" id="rm-f-id">' +
    '    <div class="rm-grid">' +
    '      <label class="rm-field full">Name<input id="rm-f-name" placeholder="Prod Web Server"></label>' +
    '      <label class="rm-field">Protocol<select id="rm-f-proto"><option value="sftp">SFTP (SSH)</option><option value="ftp">FTP</option><option value="ftps-explicit">FTPS (Explicit TLS)</option><option value="ftps-implicit">FTPS (Implicit TLS)</option></select></label>' +
    '      <label class="rm-field">Port<input id="rm-f-port" type="number" value="22"></label>' +
    '      <label class="rm-field full">Host<input id="rm-f-host" placeholder="example.com or 185.x.x.x"></label>' +
    '      <label class="rm-field">Username<input id="rm-f-user" placeholder="root / deploy"></label>' +
    '      <label class="rm-field">Auth Type<select id="rm-f-auth"><option value="password">Password</option><option value="key">SSH Private Key</option></select></label>' +
    '      <label class="rm-field full" id="rm-w-pass">Password (leave empty to keep saved)<input id="rm-f-pass" type="password" autocomplete="new-password"></label>' +
    '      <label class="rm-field full" id="rm-w-key" hidden>Private Key Path<div style="display:flex;gap:4px"><input id="rm-f-key" style="flex:1"><button type="button" class="rm-btn" id="rm-f-key-pick">Browse</button></div></label>' +
    '      <label class="rm-field full" id="rm-w-passphrase" hidden>Key Passphrase (optional)<input id="rm-f-passphrase" type="password"></label>' +
    '      <label class="rm-field">Remote Root<input id="rm-f-rroot" value="/"></label>' +
    '      <label class="rm-field">Idle Auto-Disconnect (min)<input id="rm-f-idle" type="number" min="0" value="15"></label>' +
    '      <label class="rm-field full">Local Root<div style="display:flex;gap:4px"><input id="rm-f-lroot" style="flex:1"><button type="button" class="rm-btn" id="rm-f-lroot-pick">Browse</button></div></label>' +
    '    </div>' +
    '    <div class="rm-err" id="rm-f-err"></div>' +
    '    <div class="rm-modal-foot">' +
    '      <button type="button" class="rm-btn" id="rm-f-test">Test</button>' +
    '      <button type="button" class="rm-btn" id="rm-f-cancel">Cancel</button>' +
    '      <button type="button" class="rm-btn pri" id="rm-f-save">Save</button>' +
    '    </div>' +
    '  </div>' +
    '</div>';

  const $ = (id) => view.querySelector(`#${id}`);
  const activeProfile = () => profiles.find((p) => p.id === selectedId) || null;
  const sessionOf = (id) => sessions.get(id) || { state: 'disconnected' };

  function renderProfiles() {
    const el = $('rm-profiles');
    if (!profiles.length) {
      el.innerHTML = '<div style="padding:14px;color:var(--dim);font-size:11.5px;text-align:center;">No saved servers yet.<br>Click <b>+ New</b> to add FTP / SFTP.</div>';
      return;
    }
    el.innerHTML = profiles.map((p) => {
      const st = sessionOf(p.id).state || 'disconnected';
      const isConn = st === 'connected';
      return `<div class="rm-prof${p.id === selectedId ? ' on' : ''}" data-pid="${esc(p.id)}">` +
        `<div class="rm-prof-top"><i class="rm-dot ${esc(st)}"></i><span class="rm-prof-name">${esc(p.name)}</span><span class="rm-proto">${esc(p.protocol)}</span></div>` +
        `<div class="rm-prof-sub">${esc(p.username)}@${esc(p.host)}:${p.port}</div>` +
        `<div class="rm-prof-acts">` +
        `<button type="button" class="rm-btn${isConn ? ' danger' : ' pri'}" data-pact="toggle" data-id="${esc(p.id)}">${isConn ? 'Disconnect' : 'Connect'}</button>` +
        `<button type="button" class="rm-btn" data-pact="edit" data-id="${esc(p.id)}">Edit</button>` +
        `<button type="button" class="rm-btn danger" data-pact="del" data-id="${esc(p.id)}">Del</button>` +
        `</div></div>`;
    }).join('');
  }

  function renderToolbar() {
    const p = activeProfile();
    const s = p ? sessionOf(p.id) : null;
    const isConn = s?.state === 'connected';
    $('rm-active-name').textContent = p ? `${p.name} (${p.host}:${p.port})` : 'No server selected';
    $('rm-active-st').textContent = p ? (s?.state === 'connected' ? `Connected · idle timeout ${p.idleTimeoutMin || 0}m` : (s?.error ? `Error: ${s.error}` : s?.state || 'disconnected')) : '';
    const cb = $('rm-conn-btn');
    cb.disabled = !p;
    cb.textContent = isConn ? 'Disconnect' : (s?.state === 'connecting' ? 'Connecting…' : 'Connect');
    cb.classList.toggle('danger', isConn);
    cb.classList.toggle('pri', !isConn);
    $('rm-ssh-btn').hidden = !(p && p.protocol === 'sftp');
  }

  function renderLocal() {
    $('rm-local-path').value = localDir;
    const el = $('rm-local-list');
    el.innerHTML = '<div class="rm-row rm-row-head"><span>Name</span><span class="rm-cell-size">Size</span><span class="rm-cell-time">Modified</span></div>' +
      localItems.map((it) =>
        `<div class="rm-row${localSel === it.path ? ' sel' : ''}" data-lpath="${esc(it.path)}" data-ldir="${it.isDir ? 1 : 0}">` +
        `<span class="rm-cell-name">${it.isDir ? '📁' : '📄'} ${esc(it.name)}</span>` +
        `<span class="rm-cell-size">${it.isDir ? '<DIR>' : fmtBytes(it.size)}</span>` +
        `<span class="rm-cell-time">${fmtDate(it.mtime)}</span></div>`
      ).join('');
  }

  function renderRemote() {
    $('rm-remote-path').value = remoteDir;
    const el = $('rm-remote-list');
    const p = activeProfile();
    if (!p || sessionOf(p.id).state !== 'connected') {
      el.innerHTML = '<div style="padding:20px;text-align:center;color:var(--dim);font-size:12px;">Not connected. Select a server and click <b>Connect</b>.</div>';
      return;
    }
    el.innerHTML = '<div class="rm-row rm-row-head"><span>Name</span><span class="rm-cell-size">Size</span><span class="rm-cell-time">Modified</span></div>' +
      remoteItems.map((it) =>
        `<div class="rm-row${remoteSel === it.path ? ' sel' : ''}" data-rpath="${esc(it.path)}" data-rdir="${it.isDir ? 1 : 0}">` +
        `<span class="rm-cell-name">${it.isDir ? '📁' : '📄'} ${esc(it.name)}</span>` +
        `<span class="rm-cell-size">${it.isDir ? '<DIR>' : fmtBytes(it.size)}</span>` +
        `<span class="rm-cell-time">${fmtDate(it.mtime)}</span></div>`
      ).join('');
  }

  function renderQueue() {
    const el = $('rm-queue-list');
    const list = [...transferList.values()].reverse();
    if (!list.length) {
      el.innerHTML = '<span style="color:var(--dim)">No transfers.</span>';
      return;
    }
    el.innerHTML = list.map((t) => {
      const pct = t.state === 'done' ? 100 : (t.total > 0 ? Math.min(100, Math.round((t.bytes / t.total) * 100)) : 0);
      const label = t.direction === 'up' ? '↑' : '↓';
      return `<div class="rm-tr"><span>${label} ${esc(t.name)}</span><div class="rm-tr-bar"><i style="width:${pct}%"></i></div><span>${t.state === 'done' ? 'Done' : (t.state === 'error' ? esc(t.error || 'Error') : (t.state === 'canceled' ? 'Canceled' : `${pct}%`))}</span>${t.state === 'active' ? `<button type="button" class="rm-btn" data-trcancel="${esc(t.transferId)}" style="padding:0 5px;font-size:10px">×</button>` : ''}</div>`;
    }).join('');
  }

  async function refreshProfiles() {
    profiles = await window.remote.listProfiles();
    const live = await window.remote.getSessions();
    sessions.clear();
    for (const s of live) sessions.set(s.profileId, s);
    if (!selectedId && profiles.length) selectedId = profiles[0].id;
    renderProfiles();
    renderToolbar();
  }

  async function loadLocal(dir) {
    const res = await window.remote.listLocal(dir);
    localDir = res.dir || dir || '';
    localItems = res.items || [];
    localSel = null;
    renderLocal();
  }

  async function loadRemote(dir) {
    const p = activeProfile();
    if (!p || sessionOf(p.id).state !== 'connected') {
      remoteItems = [];
      return renderRemote();
    }
    const target = dir || remoteDir || '/';
    const res = await window.remote.listRemote(p.id, target);
    if (res.ok) {
      remoteDir = res.dir || target;
      remoteItems = res.items || [];
      remoteSel = null;
    }
    renderRemote();
  }

  async function toggleConnect(id) {
    const target = id || selectedId;
    if (!target) return;
    selectedId = target;
    const p = activeProfile();
    if (!p) return;
    if (sessionOf(target).state === 'connected') {
      await window.remote.disconnect(target);
      renderRemote();
      return;
    }
    const res = await window.remote.connect(target);
    if (res.ok) {
      if (p.localRoot) await loadLocal(p.localRoot);
      await loadRemote(res.remoteRoot || p.remoteRoot || '/');
    } else {
      sessions.set(target, { state: 'error', error: res.error });
    }
    renderProfiles();
    renderToolbar();
  }

  function openModal(profile = null) {
    $('rm-modal-title').textContent = profile ? 'Edit Server Profile' : 'New Server Profile';
    $('rm-f-id').value = profile?.id || '';
    $('rm-f-name').value = profile?.name || '';
    $('rm-f-proto').value = profile?.protocol || 'sftp';
    $('rm-f-port').value = profile?.port || 22;
    $('rm-f-host').value = profile?.host || '';
    $('rm-f-user').value = profile?.username || '';
    $('rm-f-auth').value = profile?.authType || 'password';
    $('rm-f-pass').value = '';
    $('rm-f-key').value = profile?.privateKeyPath || '';
    $('rm-f-passphrase').value = '';
    $('rm-f-rroot').value = profile?.remoteRoot || '/';
    $('rm-f-lroot').value = profile?.localRoot || localDir || '';
    $('rm-f-idle').value = profile?.idleTimeoutMin ?? 15;
    $('rm-f-err').textContent = '';
    syncAuthFields();
    $('rm-modal-bg').hidden = false;
  }

  function syncAuthFields() {
    const isSftp = $('rm-f-proto').value === 'sftp';
    const isKey = isSftp && $('rm-f-auth').value === 'key';
    $('rm-w-pass').hidden = isKey;
    $('rm-w-key').hidden = !isKey;
    $('rm-w-passphrase').hidden = !isKey;
  }

  async function openEditRemote(rpath) {
    const p = activeProfile();
    if (!p || !FE) return;
    const res = await window.remote.openForEdit(p.id, rpath);
    const drawer = $('rm-ed-drawer');
    if (!res.ok) {
      drawer.hidden = false;
      $('rm-ed-title').textContent = rpath;
      $('rm-ed-st').textContent = res.error || 'Failed to open file';
      return;
    }
    const host = $('rm-ed-host');
    drawer.hidden = false;
    $('rm-ed-title').textContent = rpath;
    $('rm-ed-st').textContent = 'Loaded (auto-uploads on save)';
    if (FE.host.parentElement !== host) host.appendChild(FE.host);
    FE.host.hidden = false;
    const tabId = await FE.open({ path: res.tmpPath, cwd: res.tmpPath.replace(/[\\/][^\\/]+$/, '') });
    if (tabId) {
      await FE.show(tabId);
      FE.focus();
      activeEdit = { tmpPath: res.tmpPath, remotePath: rpath, tabId };
    }
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }

  function showInlineInput(parent, placeholder, onSubmit) {
    const prev = parent.querySelector('.rm-inline-in');
    if (prev) prev.remove();
    const inp = document.createElement('input');
    inp.className = 'rm-path rm-inline-in';
    inp.placeholder = placeholder;
    inp.style.margin = '4px 10px';
    inp.style.width = 'calc(100% - 20px)';
    parent.prepend(inp);
    inp.focus();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      const val = inp.value.trim();
      inp.remove();
      if (ok && val) onSubmit(val);
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
    });
    inp.addEventListener('blur', () => finish(false));
  }

  // Events
  $('rm-add').onclick = () => openModal(null);
  $('rm-f-proto').onchange = () => {
    const defaults = { sftp: 22, ftp: 21, 'ftps-explicit': 21, 'ftps-implicit': 990 };
    $('rm-f-port').value = defaults[$('rm-f-proto').value] || 22;
    syncAuthFields();
  };
  $('rm-f-auth').onchange = syncAuthFields;
  $('rm-f-key-pick').onclick = async () => {
    const r = await window.remote.pickKeyFile();
    if (r?.ok) $('rm-f-key').value = r.path;
  };
  $('rm-f-lroot-pick').onclick = async () => {
    const r = await window.remote.pickLocalFolder();
    if (r?.ok) $('rm-f-lroot').value = r.path;
  };
  $('rm-f-cancel').onclick = () => { $('rm-modal-bg').hidden = true; };
  $('rm-f-test').onclick = async () => {
    $('rm-f-err').textContent = 'Testing connection…';
    const r = await window.remote.testProfile({
      id: $('rm-f-id').value || undefined,
      protocol: $('rm-f-proto').value,
      host: $('rm-f-host').value,
      port: Number($('rm-f-port').value),
      username: $('rm-f-user').value,
      authType: $('rm-f-auth').value,
      password: $('rm-f-pass').value,
      privateKeyPath: $('rm-f-key').value,
      passphrase: $('rm-f-passphrase').value,
    });
    $('rm-f-err').textContent = r.ok ? 'Connection successful!' : `Failed: ${r.error}`;
  };
  $('rm-f-save').onclick = async () => {
    const r = await window.remote.saveProfile({
      id: $('rm-f-id').value || undefined,
      name: $('rm-f-name').value,
      protocol: $('rm-f-proto').value,
      host: $('rm-f-host').value,
      port: Number($('rm-f-port').value),
      username: $('rm-f-user').value,
      authType: $('rm-f-auth').value,
      password: $('rm-f-pass').value,
      privateKeyPath: $('rm-f-key').value,
      passphrase: $('rm-f-passphrase').value,
      remoteRoot: $('rm-f-rroot').value,
      localRoot: $('rm-f-lroot').value,
      idleTimeoutMin: Number($('rm-f-idle').value),
    });
    if (!r.ok) {
      $('rm-f-err').textContent = r.error || 'Save failed';
      return;
    }
    selectedId = r.profile.id;
    $('rm-modal-bg').hidden = true;
    await refreshProfiles();
  };

  $('rm-conn-btn').onclick = () => toggleConnect(selectedId);
  $('rm-ssh-btn').onclick = () => selectedId && window.remote.openSshTerminal(selectedId, remoteDir);
  $('rm-local-ref').onclick = () => loadLocal(localDir);
  $('rm-local-pick').onclick = async () => {
    const r = await window.remote.pickLocalFolder();
    if (r?.ok) loadLocal(r.path);
  };
  $('rm-local-up').onclick = () => {
    const p = localDir.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]+$/, '');
    if (p) loadLocal(p.length === 2 && p[1] === ':' ? `${p}\\` : p);
  };
  $('rm-local-path').onkeydown = (e) => { if (e.key === 'Enter') loadLocal(e.target.value.trim()); };
  $('rm-remote-ref').onclick = () => loadRemote(remoteDir);
  $('rm-remote-up').onclick = () => {
    const norm = remoteDir.replace(/\/+$/, '') || '/';
    const idx = norm.lastIndexOf('/');
    loadRemote(idx <= 0 ? '/' : norm.slice(0, idx));
  };
  $('rm-remote-path').onkeydown = (e) => { if (e.key === 'Enter') loadRemote(e.target.value.trim()); };
  $('rm-remote-mkdir').onclick = () => {
    const p = activeProfile();
    if (!p || sessionOf(p.id).state !== 'connected') return;
    showInlineInput($('rm-remote-list'), 'New folder name (Enter)…', async (name) => {
      await window.remote.mkdirRemote(p.id, remoteDir, name);
      loadRemote(remoteDir);
    });
  };
  let delArmTimer = null;
  let delArmPath = null;
  $('rm-remote-del').onclick = async () => {
    const p = activeProfile();
    if (!p || !remoteSel) return;
    const item = remoteItems.find((x) => x.path === remoteSel);
    if (!item) return;
    const btn = $('rm-remote-del');
    if (delArmPath !== remoteSel) {
      delArmPath = remoteSel;
      const orig = btn.dataset.origLabel || btn.textContent;
      btn.dataset.origLabel = orig;
      btn.textContent = item.isDir ? 'Delete dir?' : 'Confirm?';
      clearTimeout(delArmTimer);
      delArmTimer = setTimeout(() => {
        delArmPath = null;
        btn.textContent = btn.dataset.origLabel || orig;
      }, 4000);
      return;
    }
    clearTimeout(delArmTimer);
    delArmPath = null;
    if (btn.dataset.origLabel) btn.textContent = btn.dataset.origLabel;
    await window.remote.deleteRemote(p.id, remoteSel, item.isDir);
    loadRemote(remoteDir);
  };
  $('rm-remote-edit').onclick = () => remoteSel && openEditRemote(remoteSel);
  $('rm-upload').onclick = async () => {
    const p = activeProfile();
    if (!p || !localSel || sessionOf(p.id).state !== 'connected') return;
    await window.remote.upload(p.id, localSel, remoteDir);
    loadRemote(remoteDir);
  };
  $('rm-download').onclick = async () => {
    const p = activeProfile();
    if (!p || !remoteSel || sessionOf(p.id).state !== 'connected') return;
    await window.remote.download(p.id, remoteSel, localDir);
    loadLocal(localDir);
  };
  $('rm-tr-clear').onclick = () => {
    for (const [k, v] of [...transferList.entries()]) {
      if (v.state !== 'active') transferList.delete(k);
    }
    renderQueue();
  };
  $('rm-ed-sync').onclick = () => activeEdit && window.remote.syncEdited(activeEdit.tmpPath);
  $('rm-ed-close').onclick = async () => {
    if (activeEdit) {
      const closing = activeEdit;
      activeEdit = null;
      await window.remote.closeEdit(closing.tmpPath);
      if (closing.tabId && FE && typeof FE.close === 'function') FE.close(closing.tabId);
    }
    $('rm-ed-drawer').hidden = true;
  };

  view.addEventListener('click', async (e) => {
    const cancelId = e.target.closest('[data-trcancel]')?.dataset.trcancel;
    if (cancelId) return window.remote.cancelTransfer(cancelId);

    const pact = e.target.closest('[data-pact]');
    if (pact) {
      e.stopPropagation();
      const id = pact.dataset.id;
      const act = pact.dataset.pact;
      if (act === 'toggle') return toggleConnect(id);
      if (act === 'edit') return openModal(profiles.find((x) => x.id === id));
      if (act === 'del') {
        await window.remote.deleteProfile(id);
        if (selectedId === id) selectedId = null;
        await refreshProfiles();
        renderRemote();
      }
      return;
    }

    const profEl = e.target.closest('[data-pid]');
    if (profEl) {
      selectedId = profEl.dataset.pid;
      renderProfiles();
      renderToolbar();
      if (sessionOf(selectedId).state === 'connected') loadRemote(activeProfile()?.remoteRoot || '/');
      else renderRemote();
      return;
    }

    const lrow = e.target.closest('[data-lpath]');
    if (lrow) {
      localSel = lrow.dataset.lpath;
      renderLocal();
      return;
    }

    const rrow = e.target.closest('[data-rpath]');
    if (rrow) {
      remoteSel = rrow.dataset.rpath;
      renderRemote();
    }
  });

  view.addEventListener('dblclick', (e) => {
    const lrow = e.target.closest('[data-lpath]');
    if (lrow && lrow.dataset.ldir === '1') return loadLocal(lrow.dataset.lpath);
    const rrow = e.target.closest('[data-rpath]');
    if (rrow) {
      if (rrow.dataset.rdir === '1') return loadRemote(rrow.dataset.rpath);
      return openEditRemote(rrow.dataset.rpath);
    }
  });

  window.remote.onStatus((st) => {
    sessions.set(st.profileId, st);
    renderProfiles();
    renderToolbar();
    if (st.profileId === selectedId) renderRemote();
  });

  window.remote.onProgress((tr) => {
    transferList.set(tr.transferId, tr);
    renderQueue();
  });

  window.remote.onEditSynced((ev) => {
    if (!activeEdit || activeEdit.tmpPath !== ev.tmpPath) return;
    $('rm-ed-st').textContent = ev.state === 'uploading' ? 'Uploading…' : (ev.state === 'synced' ? `Synced ${new Date(ev.syncedAt || Date.now()).toLocaleTimeString()}` : `Sync error: ${ev.error}`);
  });

  document.addEventListener('keydown', (e) => {
    if (!open || e.key !== 'Escape') return;
    if (!$('rm-modal-bg').hidden) { $('rm-modal-bg').hidden = true; return; }
    if (e.target.closest?.('.fe-host')) return;
    e.preventDefault();
    if (window.GitView?.view) window.GitView.view('dash');
    else setVisible(false);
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
      await refreshProfiles();
      if (!localDir) await loadLocal(activeProfile()?.localRoot || '');
      renderRemote();
      renderQueue();
    }
  }

  window.RemoteView = {
    setVisible,
    isOpen: () => open,
  };
})();
