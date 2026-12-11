(() => {
  'use strict';

  const navBtn = document.getElementById('nav-db');
  const view = document.getElementById('db-view');
  if (!navBtn || !view) return;

  let connections = [];
  let activeConn = null;
  let tables = [];
  let lastResult = null;
  let shellRendered = false;
  let loadingInit = false;
  let editingId = null;
  let loadSeq = 0;

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatCell(val) {
    if (val === null || val === undefined) return { html: '<span class="db-null">NULL</span>', text: '' };
    if (typeof val === 'object') {
      try {
        const s = JSON.stringify(val);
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

  function syncPosition() {
    const topEl = document.getElementById('top');
    if (!topEl) return;
    const rect = topEl.getBoundingClientRect();
    if (rect.bottom > 20) view.style.top = `${Math.round(rect.bottom + 8)}px`;
  }

  function activateTab(tabName) {
    view.querySelectorAll('.db-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tabName));
    view.querySelectorAll('.db-pane').forEach((p) => { p.hidden = p.dataset.pane !== tabName; });
    if (tabName === 'er' && activeConn) drawErDiagram();
  }

  function setStatus(text) {
    const el = document.getElementById('db-status');
    if (el) el.textContent = text;
  }

  function setMsg(id, text, ok) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.classList.remove('ok', 'err');
    if (ok === true) el.classList.add('ok');
    else if (ok === false) el.classList.add('err');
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
            <button type="button" class="db-btn" id="db-refresh-tables" title="Refresh">↻</button>
          </div>
          <div class="db-table-list" id="db-table-list"></div>
        </aside>
        <main class="db-main">
          <div class="db-tabs">
            <button type="button" class="db-tab active" data-tab="sql">SQL Editor</button>
            <button type="button" class="db-tab" data-tab="designer">Table Designer</button>
            <button type="button" class="db-tab" data-tab="er">ER Diagram</button>
            <button type="button" class="db-tab" data-tab="backup">Backup / Restore</button>
            <span class="db-status" id="db-status">Select a connection</span>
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
              <p class="db-backup-desc">Export tables of the active connection as a .sql file or restore an existing .sql backup.</p>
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
          <label>Name <input id="db-f-name" placeholder="e.g. Local Postgres" /></label>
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
            <label>Host <input id="db-f-host" value="127.0.0.1" /></label>
            <label>Port <input id="db-f-port" value="5432" /></label>
            <label id="db-f-user-wrap">User <input id="db-f-user" value="postgres" /></label>
            <label>Password / API Key <input id="db-f-pass" type="password" /></label>
            <label id="db-f-db-wrap">Database <input id="db-f-db" value="postgres" /></label>
          </div>
          <div id="db-f-file-wrap" hidden>
            <label>SQLite File Path
              <div class="db-file-row">
                <input id="db-f-file" placeholder="C:\\path\\to\\app.db" />
                <button type="button" class="db-btn" id="db-f-browse">Browse</button>
              </div>
            </label>
          </div>
          <label id="db-f-ssh-toggle-wrap" class="db-check-row">
            <input type="checkbox" id="db-f-ssh-on" />
            <span>Use SSH Tunnel</span>
          </label>
          <div id="db-f-ssh-wrap" class="db-ssh-wrap" hidden>
            <label>SSH Host <input id="db-f-ssh-host" placeholder="server.com" /></label>
            <label>SSH Port <input id="db-f-ssh-port" value="22" /></label>
            <label>SSH User <input id="db-f-ssh-user" value="root" /></label>
            <label>SSH Password / Passphrase <input id="db-f-ssh-pass" type="password" /></label>
            <label>Private Key (.pem/.ppk/id_rsa)
              <div class="db-file-row">
                <input id="db-f-ssh-key" placeholder="Optional" />
                <button type="button" class="db-btn" id="db-f-ssh-browse">Browse</button>
              </div>
            </label>
          </div>
          <div id="db-f-msg" class="db-msg"></div>
          <div class="db-modal-actions">
            <button type="button" class="db-btn" id="db-f-test">Test</button>
            <button type="button" class="db-btn" id="db-f-cancel">Cancel</button>
            <button type="button" class="db-btn primary" id="db-f-save">Save</button>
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
    document.getElementById('db-refresh-tables').onclick = () => activeConn && loadTables(activeConn);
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

    document.getElementById('db-er-refresh').onclick = () => activeConn && drawErDiagram();
    document.getElementById('db-bk-export').onclick = doExportBackup;
    document.getElementById('db-bk-restore').onclick = doRestoreBackup;

    renderConnections();
    renderTables();
  }

  function syncModalFields(applyDefaults = false) {
    const t = document.getElementById('db-f-type').value;
    const isSqlite = t === 'sqlite';
    const isVector = t === 'qdrant' || t === 'chroma';
    document.getElementById('db-f-net').hidden = isSqlite;
    document.getElementById('db-f-file-wrap').hidden = !isSqlite;
    document.getElementById('db-f-user-wrap').hidden = isVector;
    document.getElementById('db-f-db-wrap').hidden = isVector;
    document.getElementById('db-f-ssh-toggle-wrap').hidden = isSqlite;
    if (isSqlite) {
      document.getElementById('db-f-ssh-on').checked = false;
      document.getElementById('db-f-ssh-wrap').hidden = true;
    }
    if (applyDefaults) {
      const ports = { postgres: '5432', mysql: '3306', mssql: '1433', qdrant: '6333', chroma: '8000' };
      const users = { postgres: 'postgres', mysql: 'root', mssql: 'sa', qdrant: '', chroma: '' };
      if (ports[t]) document.getElementById('db-f-port').value = ports[t];
      if (users[t] !== undefined) document.getElementById('db-f-user').value = users[t];
    }
  }

  function readModalConn() {
    return {
      id: editingId || undefined,
      name: document.getElementById('db-f-name').value.trim() || 'Connection',
      type: document.getElementById('db-f-type').value,
      host: document.getElementById('db-f-host').value.trim(),
      port: document.getElementById('db-f-port').value.trim(),
      user: document.getElementById('db-f-user').value.trim(),
      password: document.getElementById('db-f-pass').value,
      database: document.getElementById('db-f-db').value.trim(),
      filePath: document.getElementById('db-f-file').value.trim(),
      ssh: {
        enabled: document.getElementById('db-f-ssh-on').checked,
        host: document.getElementById('db-f-ssh-host').value.trim(),
        port: document.getElementById('db-f-ssh-port').value.trim() || '22',
        user: document.getElementById('db-f-ssh-user').value.trim(),
        password: document.getElementById('db-f-ssh-pass').value,
        keyPath: document.getElementById('db-f-ssh-key').value.trim(),
      },
    };
  }

  function openModal(conn = null) {
    editingId = conn ? conn.id : null;
    document.getElementById('db-modal-title').textContent = conn ? 'Edit Connection' : 'New Database Connection';
    document.getElementById('db-f-name').value = conn?.name || '';
    document.getElementById('db-f-type').value = conn?.type || 'postgres';
    document.getElementById('db-f-host').value = conn?.host || '127.0.0.1';
    document.getElementById('db-f-port').value = conn?.port || '5432';
    document.getElementById('db-f-user').value = conn?.user ?? 'postgres';
    document.getElementById('db-f-pass').value = conn?.password || '';
    document.getElementById('db-f-db').value = conn?.database ?? 'postgres';
    document.getElementById('db-f-file').value = conn?.filePath || '';
    const sshOn = !!conn?.ssh?.enabled;
    document.getElementById('db-f-ssh-on').checked = sshOn;
    document.getElementById('db-f-ssh-wrap').hidden = !sshOn;
    document.getElementById('db-f-ssh-host').value = conn?.ssh?.host || '';
    document.getElementById('db-f-ssh-port').value = conn?.ssh?.port || '22';
    document.getElementById('db-f-ssh-user').value = conn?.ssh?.user || 'root';
    document.getElementById('db-f-ssh-pass').value = conn?.ssh?.password || '';
    document.getElementById('db-f-ssh-key').value = conn?.ssh?.keyPath || '';
    setMsg('db-f-msg', '', null);
    document.getElementById('db-modal').hidden = false;
    syncModalFields(!conn);
  }

  async function testModalConn() {
    if (!window.db) {
      setMsg('db-f-msg', 'DB API not loaded.', false);
      return;
    }
    setMsg('db-f-msg', 'Testing...', null);
    try {
      const res = await window.db.testConnection(readModalConn());
      setMsg('db-f-msg', res.ok ? 'Connection successful!' : res.error, !!res.ok);
    } catch (err) {
      setMsg('db-f-msg', err?.message || String(err), false);
    }
  }

  async function saveModalConn() {
    if (!window.db) {
      setMsg('db-f-msg', 'DB API not loaded.', false);
      return;
    }
    try {
      const res = await window.db.saveConnection(readModalConn());
      if (res.ok) {
        connections = res.list;
        document.getElementById('db-modal').hidden = true;
        renderConnections();
        selectConnection(res.connection);
      } else {
        setMsg('db-f-msg', res.error || 'Failed to save.', false);
      }
    } catch (err) {
      setMsg('db-f-msg', err?.message || String(err), false);
    }
  }

  function renderConnections() {
    const el = document.getElementById('db-conn-list');
    if (!el) return;
    if (!connections.length) {
      el.innerHTML = '<div class="db-empty">No connections yet.</div>';
      return;
    }
    el.innerHTML = connections.map((c) => `
      <div class="db-item ${activeConn && activeConn.id === c.id ? 'active' : ''}" data-id="${esc(c.id)}">
        <span class="db-item-name" title="${esc(c.name)}">${esc(c.name)}</span>
        <span class="db-item-meta">
          <span class="db-badge">${esc(c.type)}</span>
          <button type="button" class="db-btn db-mini" data-edit="${esc(c.id)}" title="Edit">✎</button>
          <button type="button" class="db-btn danger db-mini" data-del="${esc(c.id)}" title="Delete">×</button>
        </span>
      </div>`).join('');

    el.querySelectorAll('.db-item').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.dataset.del || e.target.dataset.edit) return;
        const found = connections.find((c) => c.id === row.dataset.id);
        if (found) selectConnection(found);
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
        if (!window.confirm(`Delete "${found?.name || 'Connection'}"?`)) return;
        try {
          const res = await window.db.deleteConnection(btn.dataset.del);
          connections = res.list || [];
          if (activeConn && activeConn.id === btn.dataset.del) {
            activeConn = null;
            tables = [];
            lastResult = null;
            renderTables();
            setStatus('Select a connection');
          }
          renderConnections();
        } catch (err) {
          setStatus(`Error: ${err?.message || err}`);
        }
      };
    });
  }

  async function selectConnection(conn) {
    activeConn = conn;
    lastResult = null;
    const resEl = document.getElementById('db-results');
    if (resEl) resEl.innerHTML = '';
    renderConnections();
    await loadTables(conn);
  }

  async function loadTables(conn) {
    if (!window.db) return;
    const seq = ++loadSeq;
    setStatus(`${conn.name}: loading...`);
    try {
      const res = await window.db.listTables(conn);
      if (seq !== loadSeq) return;
      if (!res.ok) {
        setStatus(`Error: ${res.error}`);
        tables = [];
        const el = document.getElementById('db-table-list');
        if (el) el.innerHTML = `<div class="db-error" style="margin:4px;">${esc(res.error)}</div>`;
        return;
      }
      tables = res.tables || [];
      setStatus(`${conn.name} (${tables.length})`);
      renderTables();
    } catch (err) {
      if (seq !== loadSeq) return;
      setStatus(`Error: ${err?.message || err}`);
      tables = [];
      renderTables();
    }
  }

  function renderTables() {
    const el = document.getElementById('db-table-list');
    if (!el) return;
    if (!tables.length) {
      el.innerHTML = '<div class="db-empty">No tables.</div>';
      return;
    }
    el.innerHTML = tables.map((t) => `
      <div class="db-item" data-table="${esc(t.name)}" data-schema="${esc(t.schema || '')}">
        <span class="db-item-name" title="${esc(t.name)}">${esc(t.name)}</span>
        <span class="db-item-meta">
          <span class="db-badge">${esc(t.type === 'VECTOR' ? 'vec' : t.type === 'VIEW' || t.type === 'view' ? 'view' : 'tbl')}</span>
          <button type="button" class="db-btn db-mini" data-cols="${esc(t.name)}" data-schema="${esc(t.schema || '')}" title="Columns">≡</button>
          ${t.type !== 'VECTOR' ? `<button type="button" class="db-btn danger db-mini" data-drop="${esc(t.name)}" data-schema="${esc(t.schema || '')}" title="Drop Table">×</button>` : ''}
        </span>
      </div>`).join('');

    el.querySelectorAll('.db-item').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.dataset.cols || e.target.dataset.drop) return;
        const tbl = row.dataset.table;
        const schema = row.dataset.schema;
        let q = `SELECT * FROM ${quoteIdent(activeConn?.type, tbl)} LIMIT 100;`;
        if (activeConn?.type === 'postgres' && schema) {
          q = `SELECT * FROM ${quoteIdent('postgres', schema)}.${quoteIdent('postgres', tbl)} LIMIT 100;`;
        } else if (activeConn?.type === 'mssql') {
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
        if (!activeConn || !window.db) return;
        activateTab('sql');
        setStatus(`${btn.dataset.cols}: loading columns...`);
        try {
          const res = await window.db.getColumns(activeConn, btn.dataset.cols, btn.dataset.schema);
          const results = document.getElementById('db-results');
          if (!res.ok) {
            setStatus(`Error: ${res.error}`);
            results.innerHTML = `<div class="db-error">${esc(res.error)}</div>`;
            return;
          }
          const cols = res.columns || [];
          setStatus(`${btn.dataset.cols} (${cols.length} columns)`);
          results.innerHTML = `
            <table class="db-table">
              <thead><tr><th>Column</th><th>Data Type</th><th>Nullable</th><th>Key</th></tr></thead>
              <tbody>${cols.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.type)}</td><td>${esc(c.nullable || '')}</td><td>${esc(c.key || '')}</td></tr>`).join('')}</tbody>
            </table>`;
        } catch (err) {
          setStatus(`Error: ${err?.message || err}`);
        }
      };
    });

    el.querySelectorAll('[data-drop]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        if (!activeConn || !window.db) return;
        const tbl = btn.dataset.drop;
        if (!window.confirm(`Permanently drop table "${tbl}" (DROP TABLE)?`)) return;
        try {
          const res = await window.db.dropTable(activeConn, tbl, btn.dataset.schema);
          setStatus(res.ok ? `${tbl} dropped.` : `Error: ${res.error}`);
          if (res.ok) await loadTables(activeConn);
        } catch (err) {
          setStatus(`Error: ${err?.message || err}`);
        }
      };
    });
  }

  async function executeQuery() {
    if (!window.db) {
      setStatus('DB API not loaded.');
      return;
    }
    if (!activeConn) {
      setStatus('Select a connection first.');
      return;
    }
    const sql = document.getElementById('db-editor').value.trim();
    if (!sql) return;
    const results = document.getElementById('db-results');
    setStatus('Running...');
    try {
      const res = await window.db.runQuery(activeConn, sql);
      lastResult = res;
      if (!res.ok) {
        setStatus(`Error (${res.durationMs || 0} ms)`);
        results.innerHTML = `<div class="db-error">${esc(res.error)}</div>`;
        return;
      }
      const total = res.rowCount ?? 0;
      const truncated = (res.rows || []).length > 500;
      setStatus(`${total} rows${truncated ? ' (showing first 500)' : ''} · ${res.durationMs || 0} ms`);
      if (res.message) {
        results.innerHTML = `<div class="db-msg">${esc(res.message)}</div>`;
        return;
      }
      const cols = res.columns || [];
      const rows = res.rows || [];
      if (!cols.length) {
        results.innerHTML = '<div class="db-empty">Empty result.</div>';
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
      setStatus('Error');
      results.innerHTML = `<div class="db-error">${esc(err?.message || err)}</div>`;
    }
  }

  function exportResult(fmt) {
    if (!lastResult || !lastResult.rows || !lastResult.rows.length) return;
    let content = '';
    if (fmt === 'json') content = JSON.stringify(lastResult.rows, null, 2);
    else {
      const cols = lastResult.columns || [];
      const csvCell = (v) => {
        const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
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
    row.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', updateDesignerPreview));
    wrap.appendChild(row);
    updateDesignerPreview();
  }

  function buildDesignerSql() {
    const tbl = document.getElementById('db-des-table').value.trim() || 'new_table';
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
    if (!parsed.length) return { valid: false, sql: '-- Enter at least 1 column name.' };
    const pkCols = parsed.filter((c) => c.pk).map((c) => c.name);
    const defs = [];
    const fks = [];
    for (const c of parsed) {
      let def = `  ${quoteIdent(activeConn?.type, c.name)} ${c.type}${c.len ? `(${c.len})` : ''}`;
      if (c.pk && pkCols.length === 1) def += ' PRIMARY KEY';
      if (c.nn && !(c.pk && pkCols.length === 1)) def += ' NOT NULL';
      defs.push(def);
      if (c.fk && c.fk.includes('.')) {
        const [refT, refC] = c.fk.split('.');
        if (refT.trim() && refC.trim()) {
          fks.push(`  FOREIGN KEY (${quoteIdent(activeConn?.type, c.name)}) REFERENCES ${quoteIdent(activeConn?.type, refT.trim())}(${quoteIdent(activeConn?.type, refC.trim())})`);
        }
      }
    }
    if (pkCols.length > 1) {
      defs.push(`  PRIMARY KEY (${pkCols.map((n) => quoteIdent(activeConn?.type, n)).join(', ')})`);
    }
    return { valid: true, sql: `CREATE TABLE ${quoteIdent(activeConn?.type, tbl)} (\n${[...defs, ...fks].join(',\n')}\n);` };
  }

  function updateDesignerPreview() {
    const el = document.getElementById('db-des-preview');
    if (el) el.textContent = buildDesignerSql().sql;
  }

  async function createDesignedTable() {
    if (!activeConn || !window.db) {
      setStatus('Select a connection first.');
      return;
    }
    const built = buildDesignerSql();
    if (!built.valid) {
      setStatus('Enter at least 1 column name.');
      return;
    }
    setStatus('Creating table...');
    try {
      const res = await window.db.runQuery(activeConn, built.sql);
      setStatus(res.ok ? 'Table created!' : `Error: ${res.error}`);
      if (res.ok) await loadTables(activeConn);
    } catch (err) {
      setStatus(`Error: ${err?.message || err}`);
    }
  }

  let lastErFks = [];
  function renderErLines() {
    const canvas = document.getElementById('db-er-canvas');
    const grid = document.getElementById('db-er-grid');
    const svg = document.getElementById('db-er-svg');
    if (!canvas || !grid || !svg) return;
    const canvasRect = canvas.getBoundingClientRect();
    svg.style.width = `${canvas.scrollWidth}px`;
    svg.style.height = `${canvas.scrollHeight}px`;
    svg.innerHTML = lastErFks.map((fk) => {
      const a = grid.querySelector(`[data-er-table="${CSS.escape(fk.from_table)}"]`);
      const b = grid.querySelector(`[data-er-table="${CSS.escape(fk.to_table)}"]`);
      if (!a || !b) return '';
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      const x1 = ar.left - canvasRect.left + canvas.scrollLeft + ar.width / 2;
      const y1 = ar.top - canvasRect.top + canvas.scrollTop + ar.height / 2;
      const x2 = br.left - canvasRect.left + canvas.scrollLeft + br.width / 2;
      const y2 = br.top - canvasRect.top + canvas.scrollTop + br.height / 2;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="var(--accent, #3fe0d0)" stroke-width="2" stroke-dasharray="4 3" />`;
    }).join('');
  }

  async function drawErDiagram() {
    const grid = document.getElementById('db-er-grid');
    const svg = document.getElementById('db-er-svg');
    if (!activeConn || !window.db) {
      if (grid) grid.innerHTML = '<div class="db-empty">Select a connection first.</div>';
      if (svg) svg.innerHTML = '';
      return;
    }
    grid.innerHTML = '<div class="db-empty">Loading...</div>';
    svg.innerHTML = '';
    try {
      const res = await window.db.getSchemaGraph(activeConn);
      if (!res.ok) {
        grid.innerHTML = `<div class="db-error">${esc(res.error)}</div>`;
        return;
      }
      if (!res.tables || !res.tables.length) {
        grid.innerHTML = '<div class="db-empty">No tables found.</div>';
        return;
      }
      lastErFks = res.foreignKeys || [];
      grid.innerHTML = res.tables.map((t) => `
        <div class="db-er-card" data-er-table="${esc(t.name)}">
          <div class="db-er-card-head">${esc(t.name)}</div>
          ${(t.columns || []).map((c) => `<div class="db-er-col"><span>${c.key === 'PRI' ? '🔑 ' : ''}${esc(c.name)}</span><span>${esc(c.type)}</span></div>`).join('')}
        </div>`).join('');
      requestAnimationFrame(renderErLines);
    } catch (err) {
      grid.innerHTML = `<div class="db-error">${esc(err?.message || err)}</div>`;
    }
  }

  async function doExportBackup() {
    if (!activeConn || !window.db) {
      setMsg('db-bk-msg', 'Select a connection first.', false);
      return;
    }
    try {
      const p = await window.db.saveFile(`${activeConn.name}-backup.sql`, [{ name: 'SQL', extensions: ['sql'] }]);
      if (!p) return;
      setMsg('db-bk-msg', 'Exporting...', null);
      const res = await window.db.exportBackup(activeConn, p);
      setMsg('db-bk-msg', res.ok ? `Backup saved (${res.tables} tables): ${res.filePath}` : res.error, !!res.ok);
    } catch (err) {
      setMsg('db-bk-msg', err?.message || String(err), false);
    }
  }

  async function doRestoreBackup() {
    if (!activeConn || !window.db) {
      setMsg('db-bk-msg', 'Select a connection first.', false);
      return;
    }
    try {
      const p = await window.db.pickFile([{ name: 'SQL', extensions: ['sql'] }]);
      if (!p) return;
      setMsg('db-bk-msg', 'Restoring...', null);
      const res = await window.db.restoreBackup(activeConn, p);
      setMsg('db-bk-msg', res.ok ? 'Backup restored successfully!' : res.error, !!res.ok);
      if (res.ok) await loadTables(activeConn);
    } catch (err) {
      setMsg('db-bk-msg', err?.message || String(err), false);
    }
  }

  async function init() {
    if (!shellRendered) {
      shellRendered = true;
      renderShell();
    }
    if (!window.db) {
      setStatus('DB API not loaded (restart the app).');
      return;
    }
    if (loadingInit || connections.length) return;
    loadingInit = true;
    try {
      const list = await window.db.listConnections();
      connections = Array.isArray(list) ? list : [];
      renderConnections();
      if (connections.length && !activeConn) await selectConnection(connections[0]);
    } catch (err) {
      setStatus(`Error: ${err?.message || err}`);
    } finally {
      loadingInit = false;
    }
  }

  let dbCovering = false;
  async function setVisible(show) {
    const next = !!show;
    if (next !== dbCovering) {
      dbCovering = next;
      window.__setMapCovered?.(next);
    }
    if (next) {
      syncPosition();
      view.hidden = false;
      navBtn.setAttribute('aria-pressed', 'true');
      await init();
    } else {
      const modal = document.getElementById('db-modal');
      if (modal) modal.hidden = true;
      view.hidden = true;
      navBtn.setAttribute('aria-pressed', 'false');
    }
  }

  window.DbView = { setVisible, isOpen: () => !view.hidden };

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
    const chatsRight = chats ? Math.round(chats.getBoundingClientRect().right) : 0;
    const x = chatsRight > 40 ? chatsRight : 280;
    const topBottom = top ? Math.round(top.getBoundingClientRect().bottom) : 0;
    const y = topBottom > 20 ? topBottom : 44;
    return { x, y, width: Math.max(320, window.innerWidth - x), height: Math.max(240, window.innerHeight - y) };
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
