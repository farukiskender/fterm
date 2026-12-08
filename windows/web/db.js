(() => {
  const navBtn = document.getElementById('nav-db');
  const view = document.getElementById('db-view');
  if (!navBtn || !view || !window.db) return;

  let connections = [];
  let activeConn = null;
  let tables = [];
  let lastResult = null;
  let initialized = false;

  function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function renderShell() {
    view.innerHTML = `
      <div class="db-shell">
        <aside class="db-sidebar">
          <div class="db-sidebar-head">
            <span>Bağlantılar</span>
            <button type="button" class="db-btn primary" id="db-add-btn">+ Yeni</button>
          </div>
          <div class="db-conn-list" id="db-conn-list"></div>
          <div class="db-sidebar-head">
            <span>Tablolar / Koleksiyonlar</span>
            <button type="button" class="db-btn" id="db-refresh-tables" title="Yenile">↻</button>
          </div>
          <div class="db-table-list" id="db-table-list"></div>
        </aside>
        <main class="db-main">
          <div class="db-tabs">
            <button type="button" class="db-tab active" data-tab="sql">SQL Editör</button>
            <button type="button" class="db-tab" data-tab="designer">Tablo Tasarımcı</button>
            <button type="button" class="db-tab" data-tab="er">ER Diyagram</button>
            <button type="button" class="db-tab" data-tab="backup">Yedekle / Yükle</button>
            <span class="db-status" id="db-status">Bağlantı seçin</span>
          </div>

          <div class="db-pane" data-pane="sql">
            <div class="db-toolbar">
              <button type="button" class="db-btn primary" id="db-run-btn">▶ Çalıştır (Ctrl+Enter)</button>
              <button type="button" class="db-btn" id="db-clear-btn">Temizle</button>
              <button type="button" class="db-btn" id="db-export-csv">CSV İndir</button>
              <button type="button" class="db-btn" id="db-export-json">JSON İndir</button>
            </div>
            <textarea class="db-editor" id="db-editor" placeholder="SELECT * FROM ..."></textarea>
            <div class="db-results" id="db-results"></div>
          </div>

          <div class="db-pane" data-pane="designer" hidden>
            <div class="db-designer">
              <div style="display:flex;gap:8px;align-items:center;">
                <input id="db-des-table" placeholder="Yeni tablo adı (örn: users)" style="width:220px;" />
                <button type="button" class="db-btn" id="db-des-add-col">+ Sütun Ekle</button>
                <button type="button" class="db-btn primary" id="db-des-create">Tabloyu Oluştur</button>
              </div>
              <div class="db-designer-row" style="font-size:11px;opacity:.7;font-weight:600;">
                <span>Sütun Adı</span><span>Veri Tipi</span><span>Boyut/Kapsam</span><span>PK</span><span>NOT NULL</span><span>İlişki (FK: tablo.sütun)</span><span></span>
              </div>
              <div id="db-des-cols" style="display:flex;flex-direction:column;gap:6px;"></div>
              <pre id="db-des-preview" style="background:rgba(0,0,0,0.28);padding:10px;border-radius:6px;font-size:12px;overflow:auto;"></pre>
            </div>
          </div>

          <div class="db-pane" data-pane="er" hidden>
            <div class="db-toolbar">
              <button type="button" class="db-btn primary" id="db-er-refresh">Şemayı Çiz</button>
              <span style="font-size:12px;opacity:.7;">Tablolar ve Foreign Key ilişkileri</span>
            </div>
            <div class="db-er-canvas" id="db-er-canvas">
              <svg class="db-er-svg" id="db-er-svg"></svg>
              <div class="db-er-grid" id="db-er-grid"></div>
            </div>
          </div>

          <div class="db-pane" data-pane="backup" hidden>
            <div class="db-backup-box">
              <strong>Veritabanı Yedekleme & Geri Yükleme</strong>
              <p style="font-size:12px;opacity:.75;margin:0;">Aktif bağlantının tüm tablolarını .sql dosyası olarak dışa aktarın veya mevcut .sql yedeğini geri yükleyin.</p>
              <div style="display:flex;gap:10px;">
                <button type="button" class="db-btn primary" id="db-bk-export">SQL Yedek Al (.sql)</button>
                <button type="button" class="db-btn" id="db-bk-restore">SQL Yedek Yükle</button>
              </div>
              <div id="db-bk-msg" style="font-size:12px;"></div>
            </div>
          </div>
        </main>
      </div>

      <div class="db-modal" id="db-modal" hidden>
        <div class="db-modal-card">
          <strong>Yeni Veritabanı Bağlantısı</strong>
          <label>Ad <input id="db-f-name" placeholder="Örn: Yerel Postgres" /></label>
          <label>Tip
            <select id="db-f-type">
              <option value="postgres">PostgreSQL (+ pgvector)</option>
              <option value="mysql">MySQL / MariaDB</option>
              <option value="mssql">MSSQL (SQL Server)</option>
              <option value="sqlite">SQLite3 (Dosya)</option>
              <option value="qdrant">Qdrant (Vector DB)</option>
              <option value="chroma">Chroma (Vector DB)</option>
            </select>
          </label>
          <div id="db-f-net">
            <label>Host <input id="db-f-host" value="127.0.0.1" /></label>
            <label>Port <input id="db-f-port" value="5432" /></label>
            <label>Kullanıcı <input id="db-f-user" value="postgres" /></label>
            <label>Şifre / API Key <input id="db-f-pass" type="password" /></label>
            <label>Veritabanı <input id="db-f-db" value="postgres" /></label>
          </div>
          <div id="db-f-file-wrap" hidden>
            <label>SQLite Dosya Yolu
              <div style="display:flex;gap:6px;">
                <input id="db-f-file" placeholder="C:\\path\\to\\app.db" style="flex:1;" />
                <button type="button" class="db-btn" id="db-f-browse">Seç</button>
              </div>
            </label>
          </div>
          <label style="flex-direction:row;align-items:center;gap:8px;margin-top:4px;">
            <input type="checkbox" id="db-f-ssh-on" />
            <span>SSH Tünel Kullan</span>
          </label>
          <div id="db-f-ssh-wrap" hidden style="display:flex;flex-direction:column;gap:6px;padding-left:8px;border-left:2px solid rgba(59,130,246,0.4);">
            <label>SSH Host <input id="db-f-ssh-host" placeholder="sunucu.com" /></label>
            <label>SSH Port <input id="db-f-ssh-port" value="22" /></label>
            <label>SSH Kullanıcı <input id="db-f-ssh-user" value="root" /></label>
            <label>SSH Şifre / Passphrase <input id="db-f-ssh-pass" type="password" /></label>
            <label>Private Key (.pem/.ppk/id_rsa)
              <div style="display:flex;gap:6px;">
                <input id="db-f-ssh-key" placeholder="Opsiyonel" style="flex:1;" />
                <button type="button" class="db-btn" id="db-f-ssh-browse">Seç</button>
              </div>
            </label>
          </div>
          <div id="db-f-msg" style="font-size:12px;"></div>
          <div class="db-modal-actions">
            <button type="button" class="db-btn" id="db-f-test">Test Et</button>
            <button type="button" class="db-btn" id="db-f-cancel">İptal</button>
            <button type="button" class="db-btn primary" id="db-f-save">Kaydet</button>
          </div>
        </div>
      </div>
    `;

    view.querySelectorAll('.db-tab').forEach((tab) => {
      tab.onclick = () => {
        view.querySelectorAll('.db-tab').forEach((t) => t.classList.toggle('active', t === tab));
        view.querySelectorAll('.db-pane').forEach((p) => { p.hidden = p.dataset.pane !== tab.dataset.tab; });
        if (tab.dataset.tab === 'er' && activeConn) drawErDiagram();
      };
    });

    document.getElementById('db-add-btn').onclick = openModal;
    document.getElementById('db-f-cancel').onclick = () => { document.getElementById('db-modal').hidden = true; };
    document.getElementById('db-f-type').onchange = syncModalFields;
    document.getElementById('db-f-browse').onclick = async () => {
      const p = await window.db.pickFile([{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3'] }]);
      if (p) document.getElementById('db-f-file').value = p;
    };
    document.getElementById('db-f-ssh-on').onchange = (e) => {
      document.getElementById('db-f-ssh-wrap').hidden = !e.target.checked;
    };
    document.getElementById('db-f-ssh-browse').onclick = async () => {
      const p = await window.db.pickFile([]);
      if (p) document.getElementById('db-f-ssh-key').value = p;
    };
    document.getElementById('db-f-test').onclick = testModalConn;
    document.getElementById('db-f-save').onclick = saveModalConn;
    document.getElementById('db-refresh-tables').onclick = () => activeConn && loadTables(activeConn);
    document.getElementById('db-run-btn').onclick = executeQuery;
    document.getElementById('db-clear-btn').onclick = () => {
      document.getElementById('db-editor').value = '';
      document.getElementById('db-results').innerHTML = '';
    };
    document.getElementById('db-export-csv').onclick = () => exportResult('csv');
    document.getElementById('db-export-json').onclick = () => exportResult('json');
    document.getElementById('db-editor').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); executeQuery(); }
    });

    document.getElementById('db-des-add-col').onclick = () => addDesignerCol();
    document.getElementById('db-des-table').oninput = updateDesignerPreview;
    document.getElementById('db-des-create').onclick = createDesignedTable;
    addDesignerCol({ name: 'id', type: 'INTEGER', pk: true, nn: true });
    addDesignerCol({ name: 'name', type: 'VARCHAR', len: '255', nn: true });

    document.getElementById('db-er-refresh').onclick = () => activeConn && drawErDiagram();
    document.getElementById('db-bk-export').onclick = doExportBackup;
    document.getElementById('db-bk-restore').onclick = doRestoreBackup;
  }

  function syncModalFields() {
    const t = document.getElementById('db-f-type').value;
    const isSqlite = t === 'sqlite';
    document.getElementById('db-f-net').hidden = isSqlite;
    document.getElementById('db-f-file-wrap').hidden = !isSqlite;
    const ports = { postgres: '5432', mysql: '3306', mssql: '1433', qdrant: '6333', chroma: '8000' };
    const users = { postgres: 'postgres', mysql: 'root', mssql: 'sa', qdrant: '', chroma: '' };
    if (ports[t]) document.getElementById('db-f-port').value = ports[t];
    if (users[t] !== undefined) document.getElementById('db-f-user').value = users[t];
  }

  function readModalConn() {
    return {
      name: document.getElementById('db-f-name').value.trim() || 'Bağlantı',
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

  function openModal() {
    document.getElementById('db-f-name').value = '';
    document.getElementById('db-f-type').value = 'postgres';
    document.getElementById('db-f-host').value = '127.0.0.1';
    document.getElementById('db-f-pass').value = '';
    document.getElementById('db-f-db').value = 'postgres';
    document.getElementById('db-f-file').value = '';
    document.getElementById('db-f-ssh-on').checked = false;
    document.getElementById('db-f-ssh-wrap').hidden = true;
    document.getElementById('db-f-ssh-host').value = '';
    document.getElementById('db-f-ssh-port').value = '22';
    document.getElementById('db-f-ssh-user').value = 'root';
    document.getElementById('db-f-ssh-pass').value = '';
    document.getElementById('db-f-ssh-key').value = '';
    document.getElementById('db-f-msg').textContent = '';
    document.getElementById('db-modal').hidden = false;
    syncModalFields();
  }

  async function testModalConn() {
    const msg = document.getElementById('db-f-msg');
    msg.textContent = 'Test ediliyor...';
    const res = await window.db.testConnection(readModalConn());
    msg.style.color = res.ok ? '#4ade80' : '#f87171';
    msg.textContent = res.ok ? 'Bağlantı başarılı!' : res.error;
  }

  async function saveModalConn() {
    const res = await window.db.saveConnection(readModalConn());
    if (res.ok) {
      connections = res.list;
      document.getElementById('db-modal').hidden = true;
      renderConnections();
      selectConnection(res.connection);
    }
  }

  function renderConnections() {
    const el = document.getElementById('db-conn-list');
    if (!connections.length) {
      el.innerHTML = '<div style="padding:8px;font-size:12px;opacity:.6;">Henüz bağlantı yok.</div>';
      return;
    }
    el.innerHTML = connections.map((c) => `
      <div class="db-item ${activeConn && activeConn.id === c.id ? 'active' : ''}" data-id="${esc(c.id)}">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(c.name)}</span>
        <span style="display:flex;align-items:center;gap:4px;">
          <span class="db-badge">${esc(c.type)}</span>
          <button type="button" class="db-btn danger" data-del="${esc(c.id)}" style="padding:1px 5px;font-size:10px;">×</button>
        </span>
      </div>`).join('');
    el.querySelectorAll('.db-item').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.dataset.del) return;
        const found = connections.find((c) => c.id === row.dataset.id);
        if (found) selectConnection(found);
      };
    });
    el.querySelectorAll('[data-del]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const res = await window.db.deleteConnection(btn.dataset.del);
        connections = res.list || [];
        if (activeConn && activeConn.id === btn.dataset.del) { activeConn = null; tables = []; renderTables(); }
        renderConnections();
      };
    });
  }

  async function selectConnection(conn) {
    activeConn = conn;
    renderConnections();
    await loadTables(conn);
  }

  async function loadTables(conn) {
    const status = document.getElementById('db-status');
    status.textContent = `${conn.name}: yükleniyor...`;
    const res = await window.db.listTables(conn);
    if (!res.ok) { status.textContent = `Hata: ${res.error}`; tables = []; }
    else { tables = res.tables || []; status.textContent = `${conn.name} (${tables.length})`; }
    renderTables();
  }

  function renderTables() {
    const el = document.getElementById('db-table-list');
    if (!tables.length) { el.innerHTML = '<div style="padding:8px;font-size:12px;opacity:.6;">Tablo yok.</div>'; return; }
    el.innerHTML = tables.map((t) => `
      <div class="db-item" data-table="${esc(t.name)}" data-schema="${esc(t.schema || '')}">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(t.name)}</span>
        <span class="db-badge">${esc(t.type === 'VECTOR' ? 'vec' : t.type === 'VIEW' || t.type === 'view' ? 'view' : 'tbl')}</span>
      </div>`).join('');
    el.querySelectorAll('.db-item').forEach((row) => {
      row.onclick = () => {
        const tbl = row.dataset.table;
        let q = `SELECT * FROM ${tbl} LIMIT 100;`;
        if (activeConn?.type === 'postgres' && row.dataset.schema) q = `SELECT * FROM "${row.dataset.schema}"."${tbl}" LIMIT 100;`;
        else if (activeConn?.type === 'mssql') q = `SELECT TOP 100 * FROM [${row.dataset.schema || 'dbo'}].[${tbl}];`;
        document.getElementById('db-editor').value = q;
        executeQuery();
      };
    });
  }

  async function executeQuery() {
    if (!activeConn) { document.getElementById('db-status').textContent = 'Önce bağlantı seçin.'; return; }
    const sql = document.getElementById('db-editor').value.trim();
    if (!sql) return;
    const status = document.getElementById('db-status');
    const results = document.getElementById('db-results');
    status.textContent = 'Çalıştırılıyor...';
    const res = await window.db.runQuery(activeConn, sql);
    lastResult = res;
    if (!res.ok) {
      status.textContent = `Hata (${res.durationMs || 0} ms)`;
      results.innerHTML = `<div class="db-error">${esc(res.error)}</div>`;
      return;
    }
    status.textContent = `${res.rowCount ?? 0} satır · ${res.durationMs || 0} ms`;
    if (res.message) { results.innerHTML = `<div style="padding:8px;font-size:13px;">${esc(res.message)}</div>`; return; }
    const cols = res.columns || [];
    const rows = res.rows || [];
    if (!cols.length) { results.innerHTML = '<div style="padding:8px;font-size:12px;opacity:.7;">Sonuç boş.</div>'; return; }
    results.innerHTML = `
      <table class="db-table">
        <thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>
        <tbody>${rows.slice(0, 500).map((r) => `<tr>${cols.map((c) => `<td title="${esc(r[c])}">${esc(r[c])}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>`;
  }

  function exportResult(fmt) {
    if (!lastResult || !lastResult.rows || !lastResult.rows.length) return;
    let content = '';
    if (fmt === 'json') content = JSON.stringify(lastResult.rows, null, 2);
    else {
      const cols = lastResult.columns || [];
      content = [cols.join(','), ...lastResult.rows.map((r) => cols.map((c) => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
    }
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `query-result.${fmt}`;
    a.click();
  }

  function addDesignerCol(preset = {}) {
    const wrap = document.getElementById('db-des-cols');
    const row = document.createElement('div');
    row.className = 'db-designer-row';
    row.innerHTML = `
      <input class="dc-name" value="${esc(preset.name || '')}" placeholder="sütun_adı" />
      <select class="dc-type">
        ${['INTEGER','BIGINT','VARCHAR','TEXT','BOOLEAN','DECIMAL','TIMESTAMP','JSONB','VECTOR'].map((t) => `<option ${preset.type === t ? 'selected' : ''}>${t}</option>`).join('')}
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
    const tbl = document.getElementById('db-des-table').value.trim() || 'yeni_tablo';
    const rows = [...document.querySelectorAll('#db-des-cols .db-designer-row')];
    const defs = [];
    const fks = [];
    for (const r of rows) {
      const name = r.querySelector('.dc-name').value.trim();
      if (!name) continue;
      const type = r.querySelector('.dc-type').value;
      const len = r.querySelector('.dc-len').value.trim();
      const pk = r.querySelector('.dc-pk').checked;
      const nn = r.querySelector('.dc-nn').checked;
      const fk = r.querySelector('.dc-fk').value.trim();
      let def = `  ${name} ${type}${len ? `(${len})` : ''}`;
      if (pk) def += ' PRIMARY KEY';
      if (nn && !pk) def += ' NOT NULL';
      defs.push(def);
      if (fk && fk.includes('.')) {
        const [refT, refC] = fk.split('.');
        if (refT.trim() && refC.trim()) {
          fks.push(`  FOREIGN KEY (${name}) REFERENCES ${refT.trim()}(${refC.trim()})`);
        }
      }
    }
    if (!defs.length) return '-- En az 1 sütun adı girin.';
    return `CREATE TABLE ${tbl} (\n${[...defs, ...fks].join(',\n')}\n);`;
  }

  function updateDesignerPreview() {
    document.getElementById('db-des-preview').textContent = buildDesignerSql();
  }

  async function createDesignedTable() {
    if (!activeConn) return;
    const sql = buildDesignerSql();
    const res = await window.db.runQuery(activeConn, sql);
    document.getElementById('db-status').textContent = res.ok ? 'Tablo oluşturuldu!' : `Hata: ${res.error}`;
    if (res.ok) await loadTables(activeConn);
  }

  async function drawErDiagram() {
    if (!activeConn) return;
    const grid = document.getElementById('db-er-grid');
    const svg = document.getElementById('db-er-svg');
    grid.innerHTML = 'Yükleniyor...';
    svg.innerHTML = '';
    const res = await window.db.getSchemaGraph(activeConn);
    if (!res.ok) { grid.innerHTML = `<div class="db-error">${esc(res.error)}</div>`; return; }
    grid.innerHTML = res.tables.map((t) => `
      <div class="db-er-card" data-er-table="${esc(t.name)}">
        <div class="db-er-card-head">${esc(t.name)}</div>
        ${(t.columns || []).map((c) => `<div class="db-er-col"><span>${c.key === 'PRI' ? '🔑 ' : ''}${esc(c.name)}</span><span>${esc(c.type)}</span></div>`).join('')}
      </div>`).join('');
    requestAnimationFrame(() => {
      const canvas = document.getElementById('db-er-canvas');
      const canvasRect = canvas.getBoundingClientRect();
      svg.style.width = `${canvas.scrollWidth}px`;
      svg.style.height = `${canvas.scrollHeight}px`;
      svg.innerHTML = (res.foreignKeys || []).map((fk) => {
        const a = grid.querySelector(`[data-er-table="${CSS.escape(fk.from_table)}"]`);
        const b = grid.querySelector(`[data-er-table="${CSS.escape(fk.to_table)}"]`);
        if (!a || !b) return '';
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        const x1 = ar.left - canvasRect.left + canvas.scrollLeft + ar.width / 2;
        const y1 = ar.top - canvasRect.top + canvas.scrollTop + ar.height / 2;
        const x2 = br.left - canvasRect.left + canvas.scrollLeft + br.width / 2;
        const y2 = br.top - canvasRect.top + canvas.scrollTop + br.height / 2;
        return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#3b82f6" stroke-width="2" stroke-dasharray="4 3" />`;
      }).join('');
    });
  }

  async function doExportBackup() {
    if (!activeConn) return;
    const p = await window.db.saveFile(`${activeConn.name}-backup.sql`, [{ name: 'SQL', extensions: ['sql'] }]);
    if (!p) return;
    const msg = document.getElementById('db-bk-msg');
    msg.textContent = 'Yedekleniyor...';
    const res = await window.db.exportBackup(activeConn, p);
    msg.style.color = res.ok ? '#4ade80' : '#f87171';
    msg.textContent = res.ok ? `Yedek alındı: ${res.filePath}` : res.error;
  }

  async function doRestoreBackup() {
    if (!activeConn) return;
    const p = await window.db.pickFile([{ name: 'SQL', extensions: ['sql'] }]);
    if (!p) return;
    const msg = document.getElementById('db-bk-msg');
    msg.textContent = 'Geri yükleniyor...';
    const res = await window.db.restoreBackup(activeConn, p);
    msg.style.color = res.ok ? '#4ade80' : '#f87171';
    msg.textContent = res.ok ? 'Yedek başarıyla geri yüklendi!' : res.error;
    if (res.ok) await loadTables(activeConn);
  }

  async function init() {
    if (!initialized) {
      initialized = true;
      renderShell();
      connections = await window.db.listConnections();
      renderConnections();
      if (connections.length) selectConnection(connections[0]);
    }
  }

  const trackerBtn = document.getElementById('nav-tracker');
  if (trackerBtn) {
    trackerBtn.addEventListener('click', () => {
      view.hidden = true;
      navBtn.classList.remove('active');
    });
  }

  navBtn.addEventListener('click', async () => {
    const trackerView = document.getElementById('tracker-view');
    if (trackerView) trackerView.hidden = true;
    if (trackerBtn) trackerBtn.classList.remove('active');
    const isHidden = view.hidden;
    view.hidden = !isHidden;
    navBtn.classList.toggle('active', !isHidden);
    if (!isHidden) await init();
  });
})();
