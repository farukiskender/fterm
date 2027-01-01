(() => {
  'use strict';

  const view = document.getElementById('db-view');
  if (!view) return;

  const getNavBtn = () => document.getElementById('nav-db');

  let connections = [];
  let selectedConn = null;
  let sessionStates = {}; // id -> { state, connectedAt, lastActivityAt, idleTimeoutMs, remainingMs, busy }
  let disconnectMeta = {}; // id -> { reason, detail, at }
  let connectingIds = new Set();
  let tables = [];
  let lastResult = null;
  let shellRendered = false;
  let loadingProfiles = false;
  let editingId = null;
  let loadSeq = 0;
  let idleTickTimer = null;
  let unsubscribeStatus = null;
  let confirmResolver = null;

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeStringify(val) {
    return JSON.stringify(val, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  }

  function formatCell(val) {
    if (val === null || val === undefined) return { html: '<span class="db-null">NULL</span>', text: '' };
    if (typeof val === 'bigint') {
      const s = val.toString();
      return { html: esc(s), text: s };
    }
    if (val instanceof Uint8Array) {
      const hex = Array.from(val.slice(0, 32), (b) => b.toString(16).padStart(2, '0')).join('');
      const s = val.length <= 32 ? `0x${hex}` : `0x${hex}… (${val.length} bytes)`;
      return { html: `<span class="db-blob">${esc(s)}</span>`, text: s };
    }
    if (typeof val === 'object') {
      try {
        const s = safeStringify(val);
        return { html: esc(s), text: s };
      } catch {
        const s = String(val);
        return { html: esc(s), text: s };
      }
    }
    const s = String(val);
    return { html: esc(s), text: s };
  }

  function quoteIdent(type, name) {
    const s = String(name || '');
    if (type === 'mysql') return `\`${s.replace(/`/g, '``')}\``;
    if (type === 'mssql') return `[${s.replace(/\]/g, ']]')}]`;
    return `"${s.replace(/"/g, '""')}"`;
  }

  function fmtCountdown(ms) {
    const totalSec = Math.max(0, Math.ceil((ms || 0) / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function isConnected(connOrId) {
    const id = typeof connOrId === 'string' ? connOrId : connOrId?.id;
    return Boolean(id && sessionStates[id] && sessionStates[id].state === 'connected');
  }

  function isConnecting(connOrId) {
    const id = typeof connOrId === 'string' ? connOrId : connOrId?.id;
    return Boolean(id && connectingIds.has(id));
  }

  function connSubtitle(c) {
    if (!c) return '';
    if (c.type === 'sqlite') return c.filePath || '';
    const host = c.host || '127.0.0.1';
    const port = c.port ? `:${c.port}` : '';
    const db = c.database ? `/${c.database}` : '';
    return `${host}${port}${db}${c.ssh?.enabled ? ' (SSH)' : ''}${c.ssl ? ' [SSL]' : ''}`;
  }

  function syncPosition() {
    view.style.top = '';
    view.style.bottom = '';
  }

  function activateTab(tabName) {
    view.querySelectorAll('.db-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tabName));
    view.querySelectorAll('.db-pane').forEach((p) => { p.hidden = p.dataset.pane !== tabName; });
    if (tabName === 'er') drawErDiagram();
  }

  function setStatus(text, tone = '') {
    const el = document.getElementById('db-status');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('ok', 'err', 'warn');
    if (tone) el.classList.add(tone);
  }

  function setMsg(id, text, ok) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.classList.remove('ok', 'err');
    if (ok === true) el.classList.add('ok');
    else if (ok === false) el.classList.add('err');
  }

  function dbConfirm({ title, detail, confirmLabel = 'Confirm', danger = true }) {
    return new Promise((resolve) => {
      const modal = document.getElementById('db-confirm-modal');
      if (!modal) {
        resolve(false);
        return;
      }
      if (confirmResolver) {
        const prev = confirmResolver;
        confirmResolver = null;
        prev(false);
      }
      confirmResolver = resolve;
      document.getElementById('db-c-title').textContent = title || 'Confirm';
      document.getElementById('db-c-detail').textContent = detail || '';
      const okBtn = document.getElementById('db-c-ok');
      okBtn.textContent = confirmLabel;
      okBtn.classList.toggle('danger', !!danger);
      okBtn.classList.toggle('primary', !danger);
      modal.hidden = false;
      okBtn.focus();
    });
  }

  function closeConfirm(result) {
    const modal = document.getElementById('db-confirm-modal');
    if (modal) modal.hidden = true;
    if (confirmResolver) {
      const fn = confirmResolver;
      confirmResolver = null;
      fn(!!result);
    }
  }

  function updateConnectionHeader() {
    const pill = document.getElementById('db-conn-pill');
    const toggleBtn = document.getElementById('db-conn-toggle');
    if (!pill || !toggleBtn) return;

    if (!selectedConn) {
      pill.className = 'db-conn-pill off';
      pill.innerHTML = '<span class="db-dot off"></span><span>No profile selected</span>';
      toggleBtn.hidden = true;
      return;
    }

    toggleBtn.hidden = false;
    const id = selectedConn.id;
    const busy = isConnecting(id);
    const live = sessionStates[id];

    if (busy) {
      pill.className = 'db-conn-pill busy';
      pill.innerHTML = `<span class="db-dot busy"></span><span>Connecting · ${esc(selectedConn.name)}…</span>`;
      toggleBtn.textContent = 'Connecting…';
      toggleBtn.disabled = true;
      toggleBtn.className = 'db-btn';
      return;
    }

    if (live && live.state === 'connected') {
      const elapsed = Date.now() - (live.lastActivityAt || Date.now());
      const rem = Math.max(0, (live.idleTimeoutMs || 300000) - elapsed);
      const idleText = live.busy ? 'active' : `idle ${fmtCountdown(rem)}`;
      pill.className = 'db-conn-pill on';
      pill.innerHTML = `<span class="db-dot on"></span><span>Connected · ${esc(selectedConn.name)}</span><span class="db-idle-tag" title="Auto-disconnects after inactivity">${esc(idleText)}</span>`;
      toggleBtn.textContent = 'Disconnect';
      toggleBtn.disabled = false;
      toggleBtn.className = 'db-btn danger';
      return;
    }

    const meta = disconnectMeta[id];
    if (meta && meta.reason === 'idle') {
      pill.className = 'db-conn-pill idle';
      pill.innerHTML = `<span class="db-dot idle"></span><span>Idle timeout · ${esc(selectedConn.name)}</span>`;
    } else if (meta && meta.reason === 'error') {
      pill.className = 'db-conn-pill err';
      pill.innerHTML = `<span class="db-dot err"></span><span>Disconnected (error) · ${esc(selectedConn.name)}</span>`;
    } else {
      pill.className = 'db-conn-pill off';
      pill.innerHTML = `<span class="db-dot off"></span><span>Disconnected · ${esc(selectedConn.name)}</span>`;
    }
    toggleBtn.textContent = 'Connect';
    toggleBtn.disabled = false;
    toggleBtn.className = 'db-btn primary';
  }

  function startIdleTicker() {
    if (idleTickTimer) return;
    idleTickTimer = setInterval(() => {
      if (view.hidden) {
        stopIdleTicker();
        return;
      }
      const hasAnyConnected = Object.values(sessionStates).some((s) => s && s.state === 'connected');
      if (!hasAnyConnected) {
        stopIdleTicker();
        return;
      }
      updateConnectionHeader();
    }, 1000);
  }

  function stopIdleTicker() {
    if (idleTickTimer) {
      clearInterval(idleTickTimer);
      idleTickTimer = null;
    }
  }

  function handleStatusEvent(ev) {
    if (!ev || !ev.id) return;
    if (ev.state === 'connected') {
      connectingIds.delete(ev.id);
      delete disconnectMeta[ev.id];
      sessionStates[ev.id] = {
        id: ev.id,
        state: 'connected',
        connectedAt: ev.connectedAt || Date.now(),
        lastActivityAt: ev.lastActivityAt || Date.now(),
        idleTimeoutMs: ev.idleTimeoutMs || 300000,
        busy: !!ev.busy,
      };
      startIdleTicker();
    } else {
      connectingIds.delete(ev.id);
      delete sessionStates[ev.id];
      disconnectMeta[ev.id] = {
        reason: ev.reason || 'manual',
        detail: ev.detail || '',
        at: ev.at || Date.now(),
      };
      if (selectedConn && selectedConn.id === ev.id) {
        tables = [];
        renderTables();
        if (ev.reason === 'idle') {
          setStatus(`${selectedConn.name}: idle timeout — auto-disconnected`, 'warn');
        } else if (ev.reason === 'error') {
          setStatus(`${selectedConn.name}: disconnected (${ev.detail || 'connection lost'})`, 'err');
        } else if (ev.reason === 'updated') {
          setStatus(`${selectedConn.name}: profile updated — reconnect to apply`, 'warn');
        } else if (ev.reason === 'manual') {
          setStatus(`${selectedConn.name}: disconnected`);
        }
      }
    }
    renderConnections();
    updateConnectionHeader();
  }

  function renderShell() {
    view.innerHTML = `
      <div class="db-shell">
        <aside class="db-sidebar">
          <div class="db-sidebar-head">
            <span>Connections</span>
            <button type="button" class="db-btn primary" id="db-add-btn">+ New</button>
          </div>
          <div class="db-conn-list" id="db-conn-list"></div>
          <div class="db-sidebar-head">
            <span>Tables / Collections</span>
            <button type="button" class="db-btn db-mini" id="db-refresh-tables" title="Refresh Tables">↻</button>
          </div>
          <div class="db-table-list" id="db-table-list"></div>
        </aside>
        <main class="db-main">
          <div class="db-tabs">
            <button type="button" class="db-tab active" data-tab="sql">SQL Editor</button>
            <button type="button" class="db-tab" data-tab="designer">Table Designer</button>
            <button type="button" class="db-tab" data-tab="er">ER Diagram</button>
            <button type="button" class="db-tab" data-tab="backup">Backup / Restore</button>
            <div class="db-conn-bar">
              <span class="db-conn-pill off" id="db-conn-pill"><span class="db-dot off"></span><span>No profile selected</span></span>
              <button type="button" class="db-btn primary" id="db-conn-toggle" hidden>Connect</button>
            </div>
          </div>
          <div class="db-subbar">
            <span class="db-status" id="db-status">Select a profile and click Connect</span>
          </div>

          <div class="db-pane" data-pane="sql">
            <div class="db-toolbar">
              <button type="button" class="db-btn primary" id="db-run-btn">▶ Run (Ctrl+Enter)</button>
              <button type="button" class="db-btn" id="db-clear-btn">Clear</button>
              <button type="button" class="db-btn" id="db-export-csv">Export CSV</button>
              <button type="button" class="db-btn" id="db-export-json">Export JSON</button>
            </div>
            <textarea class="db-editor" id="db-editor" placeholder="SELECT * FROM ..."></textarea>
            <div class="db-results" id="db-results"></div>
          </div>

          <div class="db-pane" data-pane="designer" hidden>
            <div class="db-designer">
              <div class="db-designer-bar">
                <input id="db-des-table" placeholder="New table name (e.g. users)" />
                <button type="button" class="db-btn" id="db-des-add-col">+ Add Column</button>
                <button type="button" class="db-btn primary" id="db-des-create">Create Table</button>
              </div>
              <div class="db-designer-row db-designer-head">
                <span>Column</span><span>Data Type</span><span>Size</span><span>PK</span><span>NOT NULL</span><span>FK (table.col)</span><span></span>
              </div>
              <div id="db-des-cols" class="db-designer-cols"></div>
              <pre id="db-des-preview" class="db-preview"></pre>
            </div>
          </div>

          <div class="db-pane" data-pane="er" hidden>
            <div class="db-toolbar">
              <button type="button" class="db-btn primary" id="db-er-refresh">Draw Schema</button>
              <span class="db-hint">Tables and Foreign Key relationships</span>
            </div>
            <div class="db-er-canvas" id="db-er-canvas">
              <svg class="db-er-svg" id="db-er-svg"></svg>
              <div class="db-er-grid" id="db-er-grid"></div>
            </div>
          </div>

          <div class="db-pane" data-pane="backup" hidden>
            <div class="db-backup-box">
              <strong>Database Backup &amp; Restore</strong>
              <p class="db-backup-desc">Export tables of the active connected database as a .sql file or restore an existing .sql backup.</p>
              <div class="db-backup-actions">
                <button type="button" class="db-btn primary" id="db-bk-export">Export SQL (.sql)</button>
                <button type="button" class="db-btn" id="db-bk-restore">Restore SQL</button>
              </div>
              <div id="db-bk-msg" class="db-msg"></div>
            </div>
          </div>
        </main>
      </div>

      <div class="db-modal" id="db-modal" hidden>
        <div class="db-modal-card">
          <strong id="db-modal-title">New Database Connection</strong>
          <label>Name <input id="db-f-name" placeholder="e.g. Local Postgres" autocomplete="off" /></label>
          <label>Type
            <select id="db-f-type">
              <option value="postgres">PostgreSQL (+ pgvector)</option>
              <option value="mysql">MySQL / MariaDB</option>
              <option value="mssql">MSSQL (SQL Server)</option>
              <option value="sqlite">SQLite3 (File)</option>
              <option value="qdrant">Qdrant (Vector DB)</option>
              <option value="chroma">Chroma (Vector DB)</option>
            </select>
          </label>
          <div id="db-f-net">
            <div class="db-modal-row">
              <label class="db-grow">Host <input id="db-f-host" value="127.0.0.1" autocomplete="off" /></label>
              <label class="db-port-col">Port <input id="db-f-port" value="5432" autocomplete="off" /></label>
            </div>
            <label id="db-f-user-wrap">User <input id="db-f-user" value="postgres" autocomplete="off" /></label>
            <label>Password / API Key
              <input id="db-f-pass" type="password" autocomplete="new-password" />
            </label>
            <label class="db-subcheck" id="db-f-pass-clear-wrap" hidden>
              <input type="checkbox" id="db-f-pass-clear" />
              <span>Clear saved password</span>
            </label>
            <label id="db-f-db-wrap">Database <input id="db-f-db" value="postgres" autocomplete="off" /></label>
          </div>
          <div id="db-f-file-wrap" hidden>
            <label>SQLite File Path
              <div class="db-file-row">
                <input id="db-f-file" placeholder="C:\\path\\to\\app.db" autocomplete="off" />
                <button type="button" class="db-btn" id="db-f-browse">Browse</button>
              </div>
            </label>
          </div>
          <div class="db-modal-row db-opts-row">
            <label id="db-f-ssl-wrap" class="db-check-row">
              <input type="checkbox" id="db-f-ssl" />
              <span>Use SSL / TLS</span>
            </label>
            <label class="db-idle-col" title="Automatically close idle connection after this many minutes (1-60)">
              Idle Disconnect (min)
              <input id="db-f-idle" type="number" min="1" max="60" value="5" />
            </label>
          </div>
          <label id="db-f-ssh-toggle-wrap" class="db-check-row">
            <input type="checkbox" id="db-f-ssh-on" />
            <span>Use SSH Tunnel</span>
          </label>
          <div id="db-f-ssh-wrap" class="db-ssh-wrap" hidden>
            <div class="db-modal-row">
              <label class="db-grow">SSH Host <input id="db-f-ssh-host" placeholder="server.com" autocomplete="off" /></label>
              <label class="db-port-col">SSH Port <input id="db-f-ssh-port" value="22" autocomplete="off" /></label>
            </div>
            <label>SSH User <input id="db-f-ssh-user" value="root" autocomplete="off" /></label>
            <label>SSH Password / Passphrase
              <input id="db-f-ssh-pass" type="password" autocomplete="new-password" />
            </label>
            <label class="db-subcheck" id="db-f-ssh-pass-clear-wrap" hidden>
              <input type="checkbox" id="db-f-ssh-pass-clear" />
              <span>Clear saved SSH password</span>
            </label>
            <label>Private Key (OpenSSH .pem / id_rsa)
              <div class="db-file-row">
                <input id="db-f-ssh-key" placeholder="Optional (~/.ssh/id_rsa)" autocomplete="off" />
                <button type="button" class="db-btn" id="db-f-ssh-browse">Browse</button>
              </div>
            </label>
          </div>
          <div id="db-f-msg" class="db-msg"></div>
          <div class="db-modal-actions">
            <button type="button" class="db-btn" id="db-f-test">Test</button>
            <button type="button" class="db-btn" id="db-f-cancel">Cancel</button>
            <button type="button" class="db-btn primary" id="db-f-save">Save Profile</button>
          </div>
        </div>
      </div>

      <div class="db-modal" id="db-confirm-modal" hidden>
        <div class="db-modal-card db-confirm-card">
          <strong id="db-c-title">Confirm</strong>
          <p id="db-c-detail" class="db-confirm-detail"></p>
          <div class="db-modal-actions">
            <button type="button" class="db-btn" id="db-c-cancel">Cancel</button>
            <button type="button" class="db-btn danger" id="db-c-ok">Confirm</button>
          </div>
        </div>
      </div>
    `;

    view.querySelectorAll('.db-tab').forEach((tab) => {
      tab.onclick = () => activateTab(tab.dataset.tab);
    });

    const modalEl = document.getElementById('db-modal');
    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl) modalEl.hidden = true;
    });
    modalEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') {
        e.preventDefault();
        saveModalConn();
      }
    });

    const confirmEl = document.getElementById('db-confirm-modal');
    confirmEl.addEventListener('click', (e) => {
      if (e.target === confirmEl) closeConfirm(false);
    });
    document.getElementById('db-c-cancel').onclick = () => closeConfirm(false);
    document.getElementById('db-c-ok').onclick = () => closeConfirm(true);

    document.getElementById('db-add-btn').onclick = () => openModal(null);
    document.getElementById('db-f-cancel').onclick = () => { modalEl.hidden = true; };
    document.getElementById('db-f-type').onchange = () => syncModalFields(true);
    document.getElementById('db-f-browse').onclick = async () => {
      if (!window.db) return;
      const p = await window.db.pickFile([{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3'] }]);
      if (p) document.getElementById('db-f-file').value = p;
    };
    document.getElementById('db-f-ssh-on').onchange = (e) => {
      document.getElementById('db-f-ssh-wrap').hidden = !e.target.checked;
    };
    document.getElementById('db-f-ssh-browse').onclick = async () => {
      if (!window.db) return;
      const p = await window.db.pickFile([]);
      if (p) document.getElementById('db-f-ssh-key').value = p;
    };
    document.getElementById('db-f-test').onclick = testModalConn;
    document.getElementById('db-f-save').onclick = saveModalConn;

    document.getElementById('db-conn-toggle').onclick = () => {
      if (!selectedConn) return;
      if (isConnected(selectedConn)) disconnectProfile(selectedConn);
      else connectProfile(selectedConn);
    };

    document.getElementById('db-refresh-tables').onclick = () => {
      if (!selectedConn) {
        setStatus('Select a profile first.');
        return;
      }
      if (!isConnected(selectedConn)) {
        setStatus(`"${selectedConn.name}" is disconnected. Click Connect first.`, 'warn');
        return;
      }
      loadTables(selectedConn);
    };

    document.getElementById('db-run-btn').onclick = executeQuery;
    document.getElementById('db-clear-btn').onclick = () => {
      lastResult = null;
      document.getElementById('db-editor').value = '';
      document.getElementById('db-results').innerHTML = '';
    };
    document.getElementById('db-export-csv').onclick = () => exportResult('csv');
    document.getElementById('db-export-json').onclick = () => exportResult('json');
    document.getElementById('db-editor').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        executeQuery();
      }
    });

    document.getElementById('db-des-add-col').onclick = () => addDesignerCol();
    document.getElementById('db-des-table').oninput = updateDesignerPreview;
    document.getElementById('db-des-create').onclick = createDesignedTable;
    addDesignerCol({ name: 'id', type: 'INTEGER', pk: true, nn: true });
    addDesignerCol({ name: 'name', type: 'VARCHAR', len: '255', nn: true });

    document.getElementById('db-er-refresh').onclick = () => drawErDiagram();
    document.getElementById('db-bk-export').onclick = doExportBackup;
    document.getElementById('db-bk-restore').onclick = doRestoreBackup;

    renderConnections();
    renderTables();
    updateConnectionHeader();
  }

  function syncModalFields(applyDefaults = false) {
    const t = document.getElementById('db-f-type').value;
    const isSqlite = t === 'sqlite';
    const isVector = t === 'qdrant' || t === 'chroma';
    document.getElementById('db-f-net').hidden = isSqlite;
    document.getElementById('db-f-file-wrap').hidden = !isSqlite;
    document.getElementById('db-f-user-wrap').hidden = isVector;
    document.getElementById('db-f-db-wrap').hidden = isVector;
    document.getElementById('db-f-ssl-wrap').hidden = isSqlite;
    document.getElementById('db-f-ssh-toggle-wrap').hidden = isSqlite;
    if (isSqlite) {
      document.getElementById('db-f-ssl').checked = false;
      document.getElementById('db-f-ssh-on').checked = false;
      document.getElementById('db-f-ssh-wrap').hidden = true;
    }
    if (applyDefaults) {
      const ports = { postgres: '5432', mysql: '3306', mssql: '1433', qdrant: '6333', chroma: '8000' };
      const users = { postgres: 'postgres', mysql: 'root', mssql: 'sa', qdrant: '', chroma: '' };
      const dbs = { postgres: 'postgres', mysql: '', mssql: 'master', qdrant: '', chroma: '' };
      if (ports[t]) document.getElementById('db-f-port').value = ports[t];
      if (users[t] !== undefined) document.getElementById('db-f-user').value = users[t];
      if (dbs[t] !== undefined) document.getElementById('db-f-db').value = dbs[t];
    }
  }

  function readModalConn() {
    const idleVal = Number(document.getElementById('db-f-idle').value);
    const idleTimeoutMin = Number.isFinite(idleVal) && idleVal >= 1 ? Math.min(60, Math.round(idleVal)) : 5;
    return {
      id: editingId || undefined,
      name: document.getElementById('db-f-name').value.trim(),
      type: document.getElementById('db-f-type').value,
      host: document.getElementById('db-f-host').value.trim(),
      port: document.getElementById('db-f-port').value.trim(),
      user: document.getElementById('db-f-user').value.trim(),
      password: document.getElementById('db-f-pass').value,
      clearPassword: document.getElementById('db-f-pass-clear').checked,
      database: document.getElementById('db-f-db').value.trim(),
      filePath: document.getElementById('db-f-file').value.trim(),
      ssl: document.getElementById('db-f-ssl').checked,
      idleTimeoutMin,
      ssh: {
        enabled: document.getElementById('db-f-ssh-on').checked,
        host: document.getElementById('db-f-ssh-host').value.trim(),
        port: document.getElementById('db-f-ssh-port').value.trim() || '22',
        user: document.getElementById('db-f-ssh-user').value.trim(),
        password: document.getElementById('db-f-ssh-pass').value,
        clearPassword: document.getElementById('db-f-ssh-pass-clear').checked,
        keyPath: document.getElementById('db-f-ssh-key').value.trim(),
      },
    };
  }

  function validateModalConn(c) {
    if (!c.name) return 'Connection name is required.';
    if (c.type === 'sqlite') {
      if (!c.filePath) return 'SQLite file path is required.';
    } else {
      if (!c.host) return 'Host address is required.';
      if (c.port) {
        const p = Number(c.port);
        if (!Number.isInteger(p) || p < 1 || p > 65535) return 'Port must be a number between 1 and 65535.';
      }
      if (c.ssh.enabled) {
        if (!c.ssh.host) return 'SSH Host is required when SSH Tunnel is enabled.';
        const sp = Number(c.ssh.port);
        if (!Number.isInteger(sp) || sp < 1 || sp > 65535) return 'SSH Port must be a number between 1 and 65535.';
      }
    }
    return null;
  }

  function openModal(conn = null) {
    editingId = conn ? conn.id : null;
    document.getElementById('db-modal-title').textContent = conn ? 'Edit Connection Profile' : 'New Database Connection';
    document.getElementById('db-f-name').value = conn?.name || '';
    document.getElementById('db-f-type').value = conn?.type || 'postgres';
    document.getElementById('db-f-host').value = conn ? (conn.host || '') : '127.0.0.1';
    document.getElementById('db-f-port').value = conn ? (conn.port || '') : '5432';
    document.getElementById('db-f-user').value = conn ? (conn.user || '') : 'postgres';

    const passInput = document.getElementById('db-f-pass');
    passInput.value = '';
    passInput.placeholder = conn?.hasPassword ? 'Saved (leave blank to keep)' : '';
    const passClearWrap = document.getElementById('db-f-pass-clear-wrap');
    passClearWrap.hidden = !conn?.hasPassword;
    document.getElementById('db-f-pass-clear').checked = false;

    document.getElementById('db-f-db').value = conn ? (conn.database || '') : 'postgres';
    document.getElementById('db-f-file').value = conn?.filePath || '';
    document.getElementById('db-f-ssl').checked = Boolean(conn?.ssl);
    document.getElementById('db-f-idle').value = String(conn?.idleTimeoutMin || 5);

    const sshOn = Boolean(conn?.ssh?.enabled);
    document.getElementById('db-f-ssh-on').checked = sshOn;
    document.getElementById('db-f-ssh-wrap').hidden = !sshOn;
    document.getElementById('db-f-ssh-host').value = conn?.ssh?.host || '';
    document.getElementById('db-f-ssh-port').value = conn?.ssh?.port || '22';
    document.getElementById('db-f-ssh-user').value = conn?.ssh?.user || 'root';

    const sshPassInput = document.getElementById('db-f-ssh-pass');
    sshPassInput.value = '';
    sshPassInput.placeholder = conn?.ssh?.hasPassword ? 'Saved (leave blank to keep)' : '';
    const sshClearWrap = document.getElementById('db-f-ssh-pass-clear-wrap');
    sshClearWrap.hidden = !conn?.ssh?.hasPassword;
    document.getElementById('db-f-ssh-pass-clear').checked = false;

    document.getElementById('db-f-ssh-key').value = conn?.ssh?.keyPath || '';
    setMsg('db-f-msg', '', null);
    document.getElementById('db-modal').hidden = false;
    syncModalFields(!conn);
    document.getElementById('db-f-name').focus();
  }

  async function testModalConn() {
    if (!window.db) {
      setMsg('db-f-msg', 'DB API not loaded.', false);
      return;
    }
    const draft = readModalConn();
    const err = validateModalConn({ ...draft, name: draft.name || 'Test' });
    if (err) {
      setMsg('db-f-msg', err, false);
      return;
    }
    const testBtn = document.getElementById('db-f-test');
    const saveBtn = document.getElementById('db-f-save');
    testBtn.disabled = true;
    saveBtn.disabled = true;
    setMsg('db-f-msg', 'Testing connection (temporary session)...', null);
    try {
      const res = await window.db.testConnection(draft);
      setMsg('db-f-msg', res.ok ? 'Connection successful!' : (res.error || 'Connection failed.'), !!res.ok);
    } catch (e) {
      setMsg('db-f-msg', e?.message || String(e), false);
    } finally {
      testBtn.disabled = false;
      saveBtn.disabled = false;
    }
  }

  async function saveModalConn() {
    if (!window.db) {
      setMsg('db-f-msg', 'DB API not loaded.', false);
      return;
    }
    const draft = readModalConn();
    const err = validateModalConn(draft);
    if (err) {
      setMsg('db-f-msg', err, false);
      return;
    }
    const testBtn = document.getElementById('db-f-test');
    const saveBtn = document.getElementById('db-f-save');
    testBtn.disabled = true;
    saveBtn.disabled = true;
    setMsg('db-f-msg', 'Saving...', null);
    try {
      const res = await window.db.saveConnection(draft);
      if (res.ok) {
        connections = res.list || [];
        document.getElementById('db-modal').hidden = true;
        selectProfile(res.connection);
        setStatus(`Profile "${res.connection.name}" saved. Click Connect when ready.`, 'ok');
      } else {
        setMsg('db-f-msg', res.error || 'Failed to save.', false);
      }
    } catch (e) {
      setMsg('db-f-msg', e?.message || String(e), false);
    } finally {
      testBtn.disabled = false;
      saveBtn.disabled = false;
    }
  }

  async function connectProfile(conn) {
    if (!conn || !window.db) return;
    if (connectingIds.has(conn.id)) return;
    selectedConn = conn;
    connectingIds.add(conn.id);
    delete disconnectMeta[conn.id];
    renderConnections();
    updateConnectionHeader();
    setStatus(`Connecting to ${conn.name}...`);
    try {
      const res = await window.db.connect(conn.id);
      connectingIds.delete(conn.id);
      if (!res.ok) {
        setStatus(`Connection failed: ${res.error}`, 'err');
        renderConnections();
        updateConnectionHeader();
        renderTables();
        return;
      }
      if (res.session) {
        sessionStates[conn.id] = res.session;
        startIdleTicker();
      }
      renderConnections();
      updateConnectionHeader();
      updateDesignerPreview();
      await loadTables(conn);
    } catch (err) {
      connectingIds.delete(conn.id);
      setStatus(`Connection failed: ${err?.message || err}`, 'err');
      renderConnections();
      updateConnectionHeader();
      renderTables();
    }
  }

  async function disconnectProfile(conn) {
    if (!conn || !window.db) return;
    try {
      await window.db.disconnect(conn.id, 'manual');
      delete sessionStates[conn.id];
      disconnectMeta[conn.id] = { reason: 'manual', at: Date.now() };
      if (selectedConn && selectedConn.id === conn.id) {
        tables = [];
        renderTables();
        setStatus(`${conn.name}: disconnected.`);
      }
      renderConnections();
      updateConnectionHeader();
    } catch (err) {
      setStatus(`Disconnect error: ${err?.message || err}`, 'err');
    }
  }

  function selectProfile(conn) {
    selectedConn = conn;
    lastResult = null;
    const resEl = document.getElementById('db-results');
    if (resEl) resEl.innerHTML = '';
    renderConnections();
    updateConnectionHeader();
    updateDesignerPreview();
    if (conn && isConnected(conn)) {
      loadTables(conn);
    } else {
      tables = [];
      renderTables();
      if (conn) {
        const meta = disconnectMeta[conn.id];
        if (meta && meta.reason === 'idle') {
          setStatus(`${conn.name}: idle timeout — click Connect to resume`, 'warn');
        } else {
          setStatus(`${conn.name}: disconnected — click Connect to open session`);
        }
      } else {
        setStatus('Select a profile and click Connect');
      }
    }
  }

  function renderConnections() {
    const el = document.getElementById('db-conn-list');
    if (!el) return;
    if (!connections.length) {
      el.innerHTML = '<div class="db-empty">No saved profiles yet. Click <b>+ New</b> to add one.</div>';
      return;
    }
    el.innerHTML = connections.map((c) => {
      const active = selectedConn && selectedConn.id === c.id;
      const connected = isConnected(c.id);
      const busy = isConnecting(c.id);
      const meta = disconnectMeta[c.id];
      const dotClass = busy ? 'busy' : connected ? 'on' : meta?.reason === 'idle' ? 'idle' : 'off';
      const dotTitle = busy
        ? 'Connecting...'
        : connected
        ? `Connected (idle timeout: ${c.idleTimeoutMin || 5}m)`
        : meta?.reason === 'idle'
        ? 'Disconnected (idle timeout)'
        : 'Disconnected';
      const shortType = c.type === 'postgres' ? 'pg' : c.type;
      return `
        <div class="db-item ${active ? 'active' : ''} ${connected ? 'connected' : ''}" data-id="${esc(c.id)}" title="${esc(connSubtitle(c))}">
          <span class="db-dot ${dotClass}" title="${esc(dotTitle)}"></span>
          <span class="db-item-name">${esc(c.name)}</span>
          <span class="db-item-meta">
            <span class="db-badge">${esc(shortType)}</span>
            <button type="button" class="db-btn db-mini ${connected ? 'danger' : 'primary'}" data-toggle="${esc(c.id)}" ${busy ? 'disabled' : ''} title="${connected ? 'Disconnect' : 'Connect'}">${busy ? '…' : connected ? '■' : '⚡'}</button>
            <button type="button" class="db-btn db-mini" data-edit="${esc(c.id)}" title="Edit Profile">✎</button>
            <button type="button" class="db-btn danger db-mini" data-del="${esc(c.id)}" title="Delete Profile">×</button>
          </span>
        </div>`;
    }).join('');

    el.querySelectorAll('.db-item').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest('[data-toggle], [data-edit], [data-del]')) return;
        const found = connections.find((c) => c.id === row.dataset.id);
        if (found) selectProfile(found);
      };
    });
    el.querySelectorAll('[data-toggle]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const found = connections.find((c) => c.id === btn.dataset.toggle);
        if (!found) return;
        if (isConnected(found.id)) disconnectProfile(found);
        else connectProfile(found);
      };
    });
    el.querySelectorAll('[data-edit]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const found = connections.find((c) => c.id === btn.dataset.edit);
        if (found) openModal(found);
      };
    });
    el.querySelectorAll('[data-del]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        if (!window.db) return;
        const found = connections.find((c) => c.id === btn.dataset.del);
        const ok = await dbConfirm({
          title: 'Delete Connection Profile',
          detail: `Delete "${found?.name || 'Connection'}"? Any active session for this profile will be closed.`,
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!ok) return;
        try {
          const res = await window.db.deleteConnection(btn.dataset.del);
          if (!res.ok) {
            setStatus(`Error: ${res.error}`, 'err');
            return;
          }
          delete sessionStates[btn.dataset.del];
          delete disconnectMeta[btn.dataset.del];
          connections = res.list || [];
          if (selectedConn && selectedConn.id === btn.dataset.del) {
            selectedConn = connections[0] || null;
            tables = [];
            lastResult = null;
            renderTables();
            updateConnectionHeader();
            setStatus(selectedConn ? `${selectedConn.name}: disconnected` : 'No profiles left.');
          }
          renderConnections();
        } catch (err) {
          setStatus(`Error: ${err?.message || err}`, 'err');
        }
      };
    });
  }

  async function loadTables(conn) {
    if (!window.db || !conn) return;
    if (!isConnected(conn)) {
      tables = [];
      renderTables();
      return;
    }
    const seq = ++loadSeq;
    setStatus(`${conn.name}: loading tables...`);
    try {
      const res = await window.db.listTables(conn.id);
      if (seq !== loadSeq || !selectedConn || selectedConn.id !== conn.id) return;
      if (!res.ok) {
        setStatus(`Error: ${res.error}`, 'err');
        tables = [];
        const el = document.getElementById('db-table-list');
        if (el) el.innerHTML = `<div class="db-error" style="margin:4px;">${esc(res.error)}</div>`;
        return;
      }
      tables = res.tables || [];
      setStatus(`${conn.name} · ${tables.length} ${conn.type === 'qdrant' || conn.type === 'chroma' ? 'collections' : 'tables'}`, 'ok');
      renderTables();
    } catch (err) {
      if (seq !== loadSeq) return;
      setStatus(`Error: ${err?.message || err}`, 'err');
      tables = [];
      renderTables();
    }
  }

  function renderTables() {
    const el = document.getElementById('db-table-list');
    if (!el) return;
    if (!selectedConn) {
      el.innerHTML = '<div class="db-empty">Select or create a connection profile.</div>';
      return;
    }
    if (!isConnected(selectedConn)) {
      const meta = disconnectMeta[selectedConn.id];
      const msg = meta?.reason === 'idle'
        ? `Closed automatically after ${selectedConn.idleTimeoutMin || 5}m inactivity.`
        : meta?.reason === 'error'
        ? `Connection closed: ${meta.detail || 'lost connection'}`
        : 'Not connected. Connections stay closed until you connect.';
      el.innerHTML = `
        <div class="db-connect-prompt">
          <div class="db-empty" style="padding:0;">${esc(msg)}</div>
          <button type="button" class="db-btn primary" id="db-side-connect" ${isConnecting(selectedConn) ? 'disabled' : ''}>${isConnecting(selectedConn) ? 'Connecting…' : `Connect to ${esc(selectedConn.name)}`}</button>
        </div>`;
      const btn = document.getElementById('db-side-connect');
      if (btn) btn.onclick = () => connectProfile(selectedConn);
      return;
    }
    if (!tables.length) {
      el.innerHTML = '<div class="db-empty">No tables found.</div>';
      return;
    }
    el.innerHTML = tables.map((t) => {
      const isVec = t.type === 'VECTOR';
      const isView = String(t.type || '').toUpperCase().includes('VIEW');
      const badge = isVec ? 'vec' : isView ? 'view' : 'tbl';
      return `
        <div class="db-item" data-table="${esc(t.name)}" data-schema="${esc(t.schema || '')}" data-type="${esc(t.type || '')}">
          <span class="db-item-name" title="${esc(t.schema ? `${t.schema}.${t.name}` : t.name)}">${esc(t.name)}</span>
          <span class="db-item-meta">
            <span class="db-badge">${badge}</span>
            <button type="button" class="db-btn db-mini" data-cols="${esc(t.name)}" data-schema="${esc(t.schema || '')}" title="Inspect Columns">≡</button>
            ${!isVec ? `<button type="button" class="db-btn danger db-mini" data-drop="${esc(t.name)}" data-schema="${esc(t.schema || '')}" data-type="${esc(t.type || '')}" title="${isView ? 'Drop View' : 'Drop Table'}">×</button>` : ''}
          </span>
        </div>`;
    }).join('');

    el.querySelectorAll('.db-item').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest('[data-cols], [data-drop]')) return;
        if (!selectedConn || !isConnected(selectedConn)) return;
        const tbl = row.dataset.table;
        const schema = row.dataset.schema;
        let q = `SELECT * FROM ${quoteIdent(selectedConn.type, tbl)} LIMIT 100;`;
        if (selectedConn.type === 'postgres' && schema) {
          q = `SELECT * FROM ${quoteIdent('postgres', schema)}.${quoteIdent('postgres', tbl)} LIMIT 100;`;
        } else if (selectedConn.type === 'mssql') {
          q = `SELECT TOP 100 * FROM ${quoteIdent('mssql', schema || 'dbo')}.${quoteIdent('mssql', tbl)};`;
        }
        activateTab('sql');
        document.getElementById('db-editor').value = q;
        executeQuery();
      };
    });

    el.querySelectorAll('[data-cols]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        if (!selectedConn || !isConnected(selectedConn) || !window.db) return;
        activateTab('sql');
        setStatus(`${btn.dataset.cols}: loading columns...`);
        try {
          const res = await window.db.getColumns(selectedConn.id, btn.dataset.cols, btn.dataset.schema);
          const results = document.getElementById('db-results');
          if (!res.ok) {
            setStatus(`Error: ${res.error}`, 'err');
            results.innerHTML = `<div class="db-error">${esc(res.error)}</div>`;
            return;
          }
          const cols = res.columns || [];
          setStatus(`${btn.dataset.cols} (${cols.length} columns)`, 'ok');
          results.innerHTML = `
            <table class="db-table">
              <thead><tr><th>Column</th><th>Data Type</th><th>Nullable</th><th>Key</th></tr></thead>
              <tbody>${cols.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.type)}</td><td>${esc(c.nullable || '')}</td><td>${esc(c.key || '')}</td></tr>`).join('')}</tbody>
            </table>`;
        } catch (err) {
          setStatus(`Error: ${err?.message || err}`, 'err');
        }
      };
    });

    el.querySelectorAll('[data-drop]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        if (!selectedConn || !isConnected(selectedConn) || !window.db) return;
        const tbl = btn.dataset.drop;
        const tType = btn.dataset.type || '';
        const isView = tType.toUpperCase().includes('VIEW');
        const ok = await dbConfirm({
          title: isView ? 'Drop View' : 'Drop Table',
          detail: `Permanently execute DROP ${isView ? 'VIEW' : 'TABLE'} on "${tbl}"? This cannot be undone.`,
          confirmLabel: isView ? 'Drop View' : 'Drop Table',
          danger: true,
        });
        if (!ok) return;
        try {
          const res = await window.db.dropTable(selectedConn.id, tbl, btn.dataset.schema, tType);
          setStatus(res.ok ? `${tbl} dropped.` : `Error: ${res.error}`, res.ok ? 'ok' : 'err');
          if (res.ok) await loadTables(selectedConn);
        } catch (err) {
          setStatus(`Error: ${err?.message || err}`, 'err');
        }
      };
    });
  }

  async function executeQuery() {
    if (!window.db) {
      setStatus('DB API not loaded.', 'err');
      return;
    }
    if (!selectedConn) {
      setStatus('Select a connection profile first.', 'warn');
      return;
    }
    if (!isConnected(selectedConn)) {
      setStatus(`"${selectedConn.name}" is disconnected. Click Connect first.`, 'warn');
      document.getElementById('db-results').innerHTML = `<div class="db-error">Not connected to "${esc(selectedConn.name)}". Click <b>Connect</b> above first.</div>`;
      return;
    }
    const sql = document.getElementById('db-editor').value.trim();
    if (!sql) return;
    const runBtn = document.getElementById('db-run-btn');
    const results = document.getElementById('db-results');
    runBtn.disabled = true;
    setStatus('Running query...');
    try {
      const res = await window.db.runQuery(selectedConn.id, sql);
      lastResult = res;
      if (!res.ok) {
        setStatus(`Error (${res.durationMs || 0} ms)`, 'err');
        results.innerHTML = `<div class="db-error">${esc(res.error)}</div>`;
        return;
      }
      const total = res.rowCount ?? 0;
      const truncated = (res.rows || []).length > 500;
      setStatus(`${total} rows${truncated ? ' (showing first 500)' : ''} · ${res.durationMs || 0} ms`, 'ok');
      if (res.message) {
        results.innerHTML = `<div class="db-msg ok">${esc(res.message)}</div>`;
        if (/\b(create|drop|alter|use)\b/i.test(sql)) {
          loadTables(selectedConn);
        }
        return;
      }
      const cols = res.columns || [];
      const rows = res.rows || [];
      if (!cols.length) {
        results.innerHTML = '<div class="db-empty">Empty result.</div>';
        return;
      }
      if (!rows.length) {
        results.innerHTML = `
          <table class="db-table">
            <thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>
            <tbody><tr><td colspan="${cols.length}" class="db-null">0 rows returned</td></tr></tbody>
          </table>`;
        return;
      }
      results.innerHTML = `
        <table class="db-table">
          <thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>
          <tbody>${rows.slice(0, 500).map((r) => `<tr>${cols.map((c) => {
            const f = formatCell(r[c]);
            return `<td title="${esc(f.text)}">${f.html}</td>`;
          }).join('')}</tr>`).join('')}</tbody>
        </table>`;
    } catch (err) {
      setStatus('Query error', 'err');
      results.innerHTML = `<div class="db-error">${esc(err?.message || err)}</div>`;
    } finally {
      runBtn.disabled = false;
    }
  }

  function exportResult(fmt) {
    if (!lastResult || !lastResult.ok || !lastResult.rows || !lastResult.rows.length) {
      setStatus('No query rows to export.', 'warn');
      return;
    }
    let content = '';
    if (fmt === 'json') {
      content = JSON.stringify(lastResult.rows, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
    } else {
      const cols = lastResult.columns || [];
      const csvCell = (v) => {
        const s = v === null || v === undefined ? '' : typeof v === 'object' ? safeStringify(v) : String(v);
        return `"${s.replace(/"/g, '""')}"`;
      };
      content = [
        cols.map(csvCell).join(','),
        ...lastResult.rows.map((r) => cols.map((c) => csvCell(r[c])).join(',')),
      ].join('\n');
    }
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `query-result.${fmt}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus(`Exported ${lastResult.rows.length} rows as ${fmt.toUpperCase()}.`, 'ok');
  }

  function addDesignerCol(preset = {}) {
    const wrap = document.getElementById('db-des-cols');
    const row = document.createElement('div');
    row.className = 'db-designer-row';
    row.innerHTML = `
      <input class="dc-name" value="${esc(preset.name || '')}" placeholder="column_name" />
      <select class="dc-type">
        ${['INTEGER', 'BIGINT', 'VARCHAR', 'TEXT', 'BOOLEAN', 'DECIMAL', 'TIMESTAMP', 'JSONB', 'VECTOR'].map((t) => `<option ${preset.type === t ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <input class="dc-len" value="${esc(preset.len || '')}" placeholder="255 / 10,2" />
      <input type="checkbox" class="dc-pk" ${preset.pk ? 'checked' : ''} />
      <input type="checkbox" class="dc-nn" ${preset.nn ? 'checked' : ''} />
      <input class="dc-fk" value="${esc(preset.fk || '')}" placeholder="users.id" />
      <button type="button" class="db-btn danger dc-del">×</button>
    `;
    row.querySelector('.dc-del').onclick = () => { row.remove(); updateDesignerPreview(); };
    row.querySelectorAll('input,select').forEach((el) => {
      el.addEventListener('input', updateDesignerPreview);
      el.addEventListener('change', updateDesignerPreview);
    });
    wrap.appendChild(row);
    updateDesignerPreview();
  }

  function mapDesignerType(dialect, rawType, rawLen) {
    let type = rawType;
    let len = rawLen;
    if (dialect === 'mssql') {
      if (type === 'BOOLEAN') { type = 'BIT'; len = ''; }
      else if (type === 'JSONB') { type = 'NVARCHAR'; len = 'MAX'; }
      else if (type === 'TIMESTAMP') { type = 'DATETIME2'; len = ''; }
      else if (type === 'TEXT') { type = 'NVARCHAR'; len = 'MAX'; }
      else if (type === 'VARCHAR' && !len) len = '255';
    } else if (dialect === 'mysql') {
      if (type === 'JSONB') { type = 'JSON'; len = ''; }
      else if (type === 'VARCHAR' && !len) len = '255';
      else if (type === 'TEXT' || type === 'BOOLEAN') len = '';
    } else if (dialect === 'sqlite') {
      if (type === 'JSONB' || type === 'TIMESTAMP') { type = 'TEXT'; len = ''; }
      else if (type === 'BOOLEAN') { type = 'INTEGER'; len = ''; }
    } else {
      // postgres default
      if (['INTEGER', 'BIGINT', 'TEXT', 'BOOLEAN', 'TIMESTAMP', 'JSONB'].includes(type)) len = '';
    }
    return len ? `${type}(${len})` : type;
  }

  function buildDesignerSql() {
    const dialect = selectedConn?.type || 'postgres';
    if (dialect === 'qdrant' || dialect === 'chroma') {
      return { valid: false, reason: 'Table Designer is only available for SQL databases.', sql: '-- Table Designer is only for SQL databases.' };
    }
    const tbl = document.getElementById('db-des-table').value.trim();
    const rows = [...document.querySelectorAll('#db-des-cols .db-designer-row')];
    const parsed = [];
    for (const r of rows) {
      const name = r.querySelector('.dc-name').value.trim();
      if (!name) continue;
      parsed.push({
        name,
        type: r.querySelector('.dc-type').value,
        len: r.querySelector('.dc-len').value.trim(),
        pk: r.querySelector('.dc-pk').checked,
        nn: r.querySelector('.dc-nn').checked,
        fk: r.querySelector('.dc-fk').value.trim(),
      });
    }
    if (!tbl) return { valid: false, reason: 'Enter a table name first.', sql: '-- Enter a table name above.' };
    if (!parsed.length) return { valid: false, reason: 'Enter at least 1 column name.', sql: '-- Enter at least 1 column name.' };
    const pkCols = parsed.filter((c) => c.pk).map((c) => c.name);
    const defs = [];
    const fks = [];
    for (const c of parsed) {
      const colType = mapDesignerType(dialect, c.type, c.len);
      let def = `  ${quoteIdent(dialect, c.name)} ${colType}`;
      if (c.pk && pkCols.length === 1) def += ' PRIMARY KEY';
      if (c.nn && !(c.pk && pkCols.length === 1)) def += ' NOT NULL';
      defs.push(def);
      if (c.fk && c.fk.includes('.')) {
        const [refT, refC] = c.fk.split('.');
        if (refT.trim() && refC.trim()) {
          fks.push(`  FOREIGN KEY (${quoteIdent(dialect, c.name)}) REFERENCES ${quoteIdent(dialect, refT.trim())}(${quoteIdent(dialect, refC.trim())})`);
        }
      }
    }
    if (pkCols.length > 1) {
      defs.push(`  PRIMARY KEY (${pkCols.map((n) => quoteIdent(dialect, n)).join(', ')})`);
    }
    return { valid: true, sql: `CREATE TABLE ${quoteIdent(dialect, tbl)} (\n${[...defs, ...fks].join(',\n')}\n);` };
  }

  function updateDesignerPreview() {
    const el = document.getElementById('db-des-preview');
    if (el) el.textContent = buildDesignerSql().sql;
  }

  async function createDesignedTable() {
    if (!selectedConn || !window.db) {
      setStatus('Select a connection profile first.', 'warn');
      return;
    }
    if (!isConnected(selectedConn)) {
      setStatus(`Connect to "${selectedConn.name}" first.`, 'warn');
      return;
    }
    const built = buildDesignerSql();
    if (!built.valid) {
      setStatus(built.reason || 'Invalid table definition.', 'warn');
      return;
    }
    const btn = document.getElementById('db-des-create');
    btn.disabled = true;
    setStatus('Creating table...');
    try {
      const res = await window.db.runQuery(selectedConn.id, built.sql);
      setStatus(res.ok ? 'Table created!' : `Error: ${res.error}`, res.ok ? 'ok' : 'err');
      if (res.ok) await loadTables(selectedConn);
    } catch (err) {
      setStatus(`Error: ${err?.message || err}`, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  let lastErFks = [];
  function renderErLines() {
    const canvas = document.getElementById('db-er-canvas');
    const grid = document.getElementById('db-er-grid');
    const svg = document.getElementById('db-er-svg');
    if (!canvas || !grid || !svg) return;

    // Reset SVG dimensions before reading scrollWidth/scrollHeight to avoid sticky overflow
    svg.style.width = '0px';
    svg.style.height = '0px';
    const w = Math.max(canvas.clientWidth, canvas.scrollWidth);
    const h = Math.max(canvas.clientHeight, canvas.scrollHeight);
    svg.style.width = `${w}px`;
    svg.style.height = `${h}px`;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

    const canvasRect = canvas.getBoundingClientRect();
    const findCard = (schema, table) => {
      if (schema) {
        const byKey = grid.querySelector(`[data-er-key="${CSS.escape(`${schema}.${table}`)}"]`);
        if (byKey) return byKey;
      }
      return grid.querySelector(`[data-er-table="${CSS.escape(table)}"]`);
    };

    const defs = `
      <defs>
        <marker id="db-er-arrow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
          <polygon points="0 0, 8 3, 0 6" fill="var(--accent, #3fe0d0)" />
        </marker>
      </defs>`;

    const lines = lastErFks.map((fk) => {
      const a = findCard(fk.from_schema, fk.from_table);
      const b = findCard(fk.to_schema, fk.to_table);
      if (!a || !b) return '';
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      const label = esc(`${fk.from_table}.${fk.from_col} -> ${fk.to_table}.${fk.to_col}`);
      if (a === b) {
        const x = ar.right - canvasRect.left + canvas.scrollLeft;
        const y = ar.top - canvasRect.top + canvas.scrollTop + 20;
        return `<path d="M ${x} ${y} C ${x + 34} ${y - 16}, ${x + 34} ${y + 32}, ${x} ${y + 18}" fill="none" stroke="var(--accent, #3fe0d0)" stroke-width="1.8" stroke-dasharray="4 3" marker-end="url(#db-er-arrow)"><title>${label}</title></path>`;
      }
      const x1 = ar.left - canvasRect.left + canvas.scrollLeft + ar.width / 2;
      const y1 = ar.top - canvasRect.top + canvas.scrollTop + ar.height / 2;
      const x2 = br.left - canvasRect.left + canvas.scrollLeft + br.width / 2;
      const y2 = br.top - canvasRect.top + canvas.scrollTop + br.height / 2;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="var(--accent, #3fe0d0)" stroke-width="1.8" stroke-dasharray="4 3" marker-end="url(#db-er-arrow)"><title>${label}</title></line>`;
    }).join('');

    svg.innerHTML = defs + lines;
  }

  async function drawErDiagram() {
    const grid = document.getElementById('db-er-grid');
    const svg = document.getElementById('db-er-svg');
    if (!grid || !svg) return;
    if (!selectedConn || !window.db) {
      grid.innerHTML = '<div class="db-empty">Select a connection profile first.</div>';
      svg.innerHTML = '';
      return;
    }
    if (!isConnected(selectedConn)) {
      grid.innerHTML = `<div class="db-empty">Connect to "${esc(selectedConn.name)}" first to view its ER diagram.</div>`;
      svg.innerHTML = '';
      return;
    }
    grid.innerHTML = '<div class="db-empty">Loading schema...</div>';
    svg.innerHTML = '';
    try {
      const res = await window.db.getSchemaGraph(selectedConn.id);
      if (!res.ok) {
        grid.innerHTML = `<div class="db-error">${esc(res.error)}</div>`;
        return;
      }
      if (!res.tables || !res.tables.length) {
        grid.innerHTML = '<div class="db-empty">No tables found.</div>';
        return;
      }
      lastErFks = res.foreignKeys || [];
      grid.innerHTML = res.tables.map((t) => {
        const key = t.schema ? `${t.schema}.${t.name}` : t.name;
        const head = t.schema && t.schema !== 'public' && t.schema !== 'main' && t.schema !== 'dbo'
          ? `${t.schema}.${t.name}`
          : t.name;
        return `
          <div class="db-er-card" data-er-key="${esc(key)}" data-er-table="${esc(t.name)}">
            <div class="db-er-card-head" title="${esc(key)}">${esc(head)}</div>
            ${(t.columns || []).map((c) => `<div class="db-er-col"><span>${c.key === 'PRI' ? '🔑 ' : ''}${esc(c.name)}</span><span>${esc(c.type)}</span></div>`).join('')}
          </div>`;
      }).join('');
      requestAnimationFrame(renderErLines);
    } catch (err) {
      grid.innerHTML = `<div class="db-error">${esc(err?.message || err)}</div>`;
    }
  }

  async function doExportBackup() {
    if (!selectedConn || !window.db) {
      setMsg('db-bk-msg', 'Select a connection profile first.', false);
      return;
    }
    if (!isConnected(selectedConn)) {
      setMsg('db-bk-msg', `Connect to "${selectedConn.name}" first.`, false);
      return;
    }
    const btn = document.getElementById('db-bk-export');
    btn.disabled = true;
    try {
      const safeName = (selectedConn.name || 'db').replace(/[^a-zA-Z0-9._-]+/g, '_');
      const p = await window.db.saveFile(`${safeName}-backup.sql`, [{ name: 'SQL', extensions: ['sql'] }]);
      if (!p) return;
      setMsg('db-bk-msg', 'Exporting backup...', null);
      const res = await window.db.exportBackup(selectedConn.id, p);
      setMsg('db-bk-msg', res.ok ? `Backup saved (${res.tables} tables): ${res.filePath}` : res.error, !!res.ok);
    } catch (err) {
      setMsg('db-bk-msg', err?.message || String(err), false);
    } finally {
      btn.disabled = false;
    }
  }

  async function doRestoreBackup() {
    if (!selectedConn || !window.db) {
      setMsg('db-bk-msg', 'Select a connection profile first.', false);
      return;
    }
    if (!isConnected(selectedConn)) {
      setMsg('db-bk-msg', `Connect to "${selectedConn.name}" first.`, false);
      return;
    }
    const btn = document.getElementById('db-bk-restore');
    btn.disabled = true;
    try {
      const p = await window.db.pickFile([{ name: 'SQL', extensions: ['sql'] }]);
      if (!p) return;
      const ok = await dbConfirm({
        title: 'Restore SQL Backup',
        detail: `Run SQL statements from "${p}" against "${selectedConn.name}"? This may modify or overwrite existing data.`,
        confirmLabel: 'Restore',
        danger: true,
      });
      if (!ok) return;
      setMsg('db-bk-msg', 'Restoring backup...', null);
      const res = await window.db.restoreBackup(selectedConn.id, p);
      setMsg('db-bk-msg', res.ok ? 'Backup restored successfully!' : res.error, !!res.ok);
      if (res.ok) await loadTables(selectedConn);
    } catch (err) {
      setMsg('db-bk-msg', err?.message || String(err), false);
    } finally {
      btn.disabled = false;
    }
  }

  async function init() {
    if (!shellRendered) {
      shellRendered = true;
      renderShell();
    }
    if (!window.db) {
      setStatus('DB API not loaded (restart the app).', 'err');
      return;
    }
    if (!unsubscribeStatus && typeof window.db.onStatusChanged === 'function') {
      unsubscribeStatus = window.db.onStatusChanged(handleStatusEvent);
    }
    if (loadingProfiles) return;
    loadingProfiles = true;
    try {
      const [list, states] = await Promise.all([
        window.db.listConnections(),
        typeof window.db.getSessionStates === 'function' ? window.db.getSessionStates() : Promise.resolve({}),
      ]);
      connections = Array.isArray(list) ? list : [];
      sessionStates = states && typeof states === 'object' ? states : {};

      if (Object.values(sessionStates).some((s) => s && s.state === 'connected')) {
        startIdleTicker();
      }
      if (selectedConn) {
        selectedConn = connections.find((c) => c.id === selectedConn.id) || connections[0] || null;
      } else if (connections.length) {
        // Highlight first profile only — NEVER auto-connect blindly!
        selectedConn = connections[0];
      }
      renderConnections();
      updateConnectionHeader();
      updateDesignerPreview();
      if (selectedConn && isConnected(selectedConn)) {
        await loadTables(selectedConn);
      } else {
        tables = [];
        renderTables();
        setStatus(selectedConn
          ? `${selectedConn.name}: disconnected — click Connect to open session`
          : 'No profiles yet — click + New to add a database');
      }
    } catch (err) {
      setStatus(`Error: ${err?.message || err}`, 'err');
    } finally {
      loadingProfiles = false;
    }
  }

  let dbCovering = false;
  async function setVisible(show) {
    const next = !!show;
    if (next !== dbCovering) {
      dbCovering = next;
      window.__setMapCovered?.(next);
    }
    const navBtn = getNavBtn();
    if (next) {
      syncPosition();
      view.hidden = false;
      navBtn?.setAttribute('aria-pressed', 'true');
      await init();
    } else {
      const modal = document.getElementById('db-modal');
      if (modal) modal.hidden = true;
      closeConfirm(false);
      view.hidden = true;
      navBtn?.setAttribute('aria-pressed', 'false');
      stopIdleTicker();
      // Close all open DB sessions cleanly when leaving DB Studio so connections never stay open in background
      if (window.db && typeof window.db.disconnectAll === 'function') {
        const hadConnected = Object.keys(sessionStates).length > 0;
        if (hadConnected) {
          sessionStates = {};
          tables = [];
          await window.db.disconnectAll('view-closed').catch(() => {});
          renderConnections();
          renderTables();
          updateConnectionHeader();
        }
      }
    }
  }

  window.DbView = { setVisible, isOpen: () => !view.hidden };

  window.addEventListener('beforeunload', () => {
    if (window.db && typeof window.db.disconnectAll === 'function') {
      window.db.disconnectAll('view-closed').catch(() => {});
    }
  });

  let dbResizeRaf = 0;
  window.addEventListener('resize', () => {
    if (view.hidden || dbResizeRaf) return;
    dbResizeRaf = requestAnimationFrame(() => {
      dbResizeRaf = 0;
      if (view.hidden) return;
      syncPosition();
      const erPane = view.querySelector('[data-pane="er"]');
      if (erPane && !erPane.hidden) renderErLines();
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || view.hidden) return;
    if (document.querySelector('.askbox, .pn-ctx, #cloudui.on, #picker.on, #shortcuts.on, #cheatsheet, #arcmodal, .pl-menu, .limits-popover:not([hidden]), .lim-pop, .acct-menu, #danger-panel, .orb-pop, .wt-alone, .wt-host')) return;
    const confirmModal = document.getElementById('db-confirm-modal');
    if (confirmModal && !confirmModal.hidden) {
      e.preventDefault();
      closeConfirm(false);
      return;
    }
    const modal = document.getElementById('db-modal');
    if (modal && !modal.hidden) {
      e.preventDefault();
      modal.hidden = true;
      return;
    }
    e.preventDefault();
    if (window.GitView?.view) window.GitView.view('dash');
    else setVisible(false);
  });
})();

(() => {
  'use strict';

  const pinBtn = document.getElementById('nav-pin');
  if (!pinBtn || !window.uiPin) return;

  let pinned = false;
  const syncPinBtn = (on) => {
    pinned = !!on;
    pinBtn.classList.toggle('active', pinned);
    pinBtn.setAttribute('aria-pressed', String(pinned));
  };
  const calcRect = () => {
    const chats = document.getElementById('chats');
    const top = document.getElementById('top');
    const ticker = document.getElementById('ticker');
    const chatsRect = chats ? chats.getBoundingClientRect() : null;
    const topRect = top ? top.getBoundingClientRect() : null;
    const tickerRect = ticker ? ticker.getBoundingClientRect() : null;
    const gap = 8;
    const x = chatsRect && chatsRect.right > 40 ? Math.round(chatsRect.right + gap) : 280;
    const y = chatsRect && chatsRect.top > 20
      ? Math.round(chatsRect.top)
      : topRect && topRect.bottom > 20
        ? Math.round(topRect.bottom + gap)
        : 52;
    const bottom = chatsRect && chatsRect.bottom > y + 200
      ? Math.round(chatsRect.bottom)
      : tickerRect && tickerRect.top > y + 200
        ? Math.round(tickerRect.top - gap)
        : window.innerHeight - gap;
    const width = Math.max(320, Math.round(window.innerWidth - x - gap));
    const height = Math.max(240, Math.round(bottom - y));
    return { x, y, width, height };
  };
  pinBtn.addEventListener('click', async () => {
    syncPinBtn(!pinned);
    await window.uiPin.setMode(pinned, calcRect());
  });
  if (typeof window.uiPin.onUnpinned === 'function') {
    window.uiPin.onUnpinned(() => syncPinBtn(false));
  }
  let pinResizeRaf = 0;
  window.addEventListener('resize', () => {
    if (!pinned || pinResizeRaf) return;
    pinResizeRaf = requestAnimationFrame(() => {
      pinResizeRaf = 0;
      if (pinned) window.uiPin.setMode(true, calcRect());
    });
  });
})();

(() => {
  'use strict';
  if (!window.atl || typeof window.atl.on !== 'function') return;
  let overlay = null;
  let activeReq = null;

  function ensureOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.className = 'db-modal';
    overlay.id = 'dash-end-confirm';
    overlay.hidden = true;
    overlay.innerHTML = `
      <div class="db-modal-card" style="width:min(380px,90vw);">
        <strong id="dec-title">End this chat?</strong>
        <p id="dec-detail" style="margin:0;font-size:12px;color:var(--dim);line-height:1.45;"></p>
        <div class="db-modal-actions">
          <button type="button" class="db-btn" id="dec-cancel">Cancel</button>
          <button type="button" class="db-btn danger" id="dec-ok">End Chat</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(false); });
    overlay.querySelector('#dec-cancel').addEventListener('click', () => finish(false));
    overlay.querySelector('#dec-ok').addEventListener('click', () => finish(true));
    window.addEventListener('keydown', (e) => {
      if (!activeReq || overlay.hidden) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish(false);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish(document.activeElement !== overlay.querySelector('#dec-cancel'));
      }
    }, true);
    return overlay;
  }

  function finish(ok) {
    if (!activeReq) return;
    const reqId = activeReq;
    activeReq = null;
    if (overlay) overlay.hidden = true;
    window.atl.send('term:askEndReply', { reqId, ok: !!ok });
  }

  window.atl.on('term:askEnd', (m) => {
    if (!m || !m.reqId) return;
    const el = ensureOverlay();
    activeReq = m.reqId;
    el.querySelector('#dec-title').textContent = m.title || 'End this chat?';
    el.querySelector('#dec-detail').textContent = m.detail || '';
    const okBtn = el.querySelector('#dec-ok');
    okBtn.textContent = m.confirmLabel || 'End Chat';
    el.querySelector('#dec-cancel').textContent = m.cancelLabel || 'Cancel';
    el.hidden = false;
    okBtn.focus();
  });
})();
