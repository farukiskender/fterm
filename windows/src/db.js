const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { ipcMain, dialog, BrowserWindow } = require('electron');

const STORE_DIR = path.join(os.homedir(), '.orbiterm');
const CONNECTIONS_FILE = path.join(STORE_DIR, 'db-connections.json');

function ensureDir() {
  if (!fs.existsSync(STORE_DIR)) fs.mkdirSync(STORE_DIR, { recursive: true });
}

function readConnections() {
  try {
    if (!fs.existsSync(CONNECTIONS_FILE)) return [];
    const data = JSON.parse(fs.readFileSync(CONNECTIONS_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeConnections(list) {
  ensureDir();
  fs.writeFileSync(CONNECTIONS_FILE, JSON.stringify(list, null, 2), 'utf8');
}

function defaultPortFor(type) {
  return { postgres: 5432, mysql: 3306, mssql: 1433, qdrant: 6333, chroma: 8000 }[type] || 5432;
}

async function withSshTunnel(conn, fn) {
  if (!conn.ssh || !conn.ssh.enabled || !conn.ssh.host) return fn(conn);
  const { Client } = require('ssh2');
  const targetHost = conn.host || '127.0.0.1';
  const targetPort = Number(conn.port) || defaultPortFor(conn.type);
  const sshClient = new Client();
  let server = null;
  try {
    await new Promise((resolve, reject) => {
      const cfg = {
        host: conn.ssh.host,
        port: Number(conn.ssh.port) || 22,
        username: conn.ssh.user || 'root',
        readyTimeout: 10000,
      };
      if (conn.ssh.keyPath && fs.existsSync(conn.ssh.keyPath)) {
        cfg.privateKey = fs.readFileSync(conn.ssh.keyPath);
        if (conn.ssh.password) cfg.passphrase = conn.ssh.password;
      } else if (conn.ssh.password) {
        cfg.password = conn.ssh.password;
      }
      sshClient.on('ready', resolve).on('error', reject).connect(cfg);
    });
    const localPort = await new Promise((resolve, reject) => {
      server = net.createServer((sock) => {
        sshClient.forwardOut(sock.remoteAddress || '127.0.0.1', sock.remotePort || 0, targetHost, targetPort, (err, stream) => {
          if (err) { sock.destroy(); return; }
          sock.pipe(stream).pipe(sock);
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    return await fn({ ...conn, host: '127.0.0.1', port: localPort });
  } finally {
    if (server) server.close();
    sshClient.end();
  }
}

async function withPg(conn, fn) {
  return withSshTunnel(conn, async (c2) => {
    const { Client } = require('pg');
    const client = new Client({
      host: c2.host || '127.0.0.1',
      port: Number(c2.port) || 5432,
      user: c2.user || 'postgres',
      password: c2.password || '',
      database: c2.database || 'postgres',
      connectionTimeoutMillis: 8000,
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => {});
    }
  });
}

async function withMysql(conn, fn) {
  return withSshTunnel(conn, async (c2) => {
    const mysql = require('mysql2/promise');
    const connection = await mysql.createConnection({
      host: c2.host || '127.0.0.1',
      port: Number(c2.port) || 3306,
      user: c2.user || 'root',
      password: c2.password || '',
      database: c2.database || undefined,
      connectTimeout: 8000,
      multipleStatements: true,
    });
    try {
      return await fn(connection);
    } finally {
      await connection.end().catch(() => {});
    }
  });
}

async function withMssql(conn, fn) {
  return withSshTunnel(conn, async (c2) => {
    const sql = require('mssql');
    const pool = await new sql.ConnectionPool({
      server: c2.host || '127.0.0.1',
      port: Number(c2.port) || 1433,
      user: c2.user || 'sa',
      password: c2.password || '',
      database: c2.database || 'master',
      options: { encrypt: false, trustServerCertificate: true },
      connectionTimeout: 8000,
    }).connect();
    try {
      return await fn(pool);
    } finally {
      await pool.close().catch(() => {});
    }
  });
}

let sqlJsPromise = null;
function getSqlJs() {
  if (!sqlJsPromise) {
    const initSqlJs = require('sql.js');
    sqlJsPromise = initSqlJs().catch((err) => {
      sqlJsPromise = null;
      throw err;
    });
  }
  return sqlJsPromise;
}

async function withSqlite(conn, fn, persist = false) {
  const SQL = await getSqlJs();
  const filePath = conn.filePath;
  if (!filePath) throw new Error('SQLite dosya yolu belirtilmedi.');
  const buf = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
  const db = buf ? new SQL.Database(buf) : new SQL.Database();
  try {
    const res = await fn(db);
    if (persist) {
      const exported = db.export();
      fs.writeFileSync(filePath, Buffer.from(exported));
    }
    return res;
  } finally {
    db.close();
  }
}

function vectorBaseUrl(conn) {
  if (conn.url) return conn.url.replace(/\/+$/, '');
  const port = conn.port || (conn.type === 'qdrant' ? 6333 : 8000);
  return `http://${conn.host || '127.0.0.1'}:${port}`;
}

async function vectorFetch(conn, endpoint, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (conn.type === 'qdrant' && conn.password) headers['api-key'] = conn.password;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  try {
    const res = await fetch(`${vectorBaseUrl(conn)}${endpoint}`, { ...opts, headers, signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function testConnection(conn) {
  try {
    if (conn.type === 'postgres') await withPg(conn, (c) => c.query('SELECT 1'));
    else if (conn.type === 'mysql') await withMysql(conn, (c) => c.query('SELECT 1'));
    else if (conn.type === 'mssql') await withMssql(conn, (p) => p.request().query('SELECT 1'));
    else if (conn.type === 'sqlite') await withSqlite(conn, (db) => db.exec('SELECT 1'));
    else if (conn.type === 'qdrant') await vectorFetch(conn, '/collections');
    else if (conn.type === 'chroma') await vectorFetch(conn, '/api/v1/collections');
    else return { ok: false, error: 'Desteklenmeyen veritabanı tipi: ' + conn.type };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

async function listTables(conn) {
  try {
    if (conn.type === 'postgres') {
      return await withPg(conn, async (c) => {
        const r = await c.query(
          `SELECT table_schema AS schema, table_name AS name, table_type AS type
           FROM information_schema.tables
           WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY table_schema, table_name`
        );
        return { ok: true, tables: r.rows };
      });
    }
    if (conn.type === 'mysql') {
      return await withMysql(conn, async (c) => {
        const [rows] = await c.query('SHOW FULL TABLES');
        const tables = rows.map((row) => {
          const vals = Object.values(row);
          return { schema: conn.database || '', name: vals[0], type: vals[1] || 'TABLE' };
        });
        return { ok: true, tables };
      });
    }
    if (conn.type === 'mssql') {
      return await withMssql(conn, async (p) => {
        const r = await p.request().query(
          `SELECT TABLE_SCHEMA AS [schema], TABLE_NAME AS [name], TABLE_TYPE AS [type]
           FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA, TABLE_NAME`
        );
        return { ok: true, tables: r.recordset || [] };
      });
    }
    if (conn.type === 'sqlite') {
      return await withSqlite(conn, (db) => {
        const res = db.exec(
          `SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name`
        );
        const tables = res.length
          ? res[0].values.map(([name, type]) => ({ schema: 'main', name, type }))
          : [];
        return { ok: true, tables };
      });
    }
    if (conn.type === 'qdrant') {
      const data = await vectorFetch(conn, '/collections');
      const cols = (data.result?.collections || []).map((c) => ({ schema: 'qdrant', name: c.name, type: 'VECTOR' }));
      return { ok: true, tables: cols };
    }
    if (conn.type === 'chroma') {
      const data = await vectorFetch(conn, '/api/v1/collections');
      const cols = (Array.isArray(data) ? data : []).map((c) => ({ schema: 'chroma', name: c.name, type: 'VECTOR' }));
      return { ok: true, tables: cols };
    }
    return { ok: false, error: 'Desteklenmeyen tip' };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

async function getColumns(conn, tableName, schema) {
  try {
    if (conn.type === 'postgres') {
      return await withPg(conn, async (c) => {
        const r = await c.query(
          `SELECT column_name AS name, data_type AS type, is_nullable AS nullable
           FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = $2
           ORDER BY ordinal_position`,
          [schema || 'public', tableName]
        );
        return { ok: true, columns: r.rows };
      });
    }
    if (conn.type === 'mysql') {
      return await withMysql(conn, async (c) => {
        const [rows] = await c.query(`SHOW COLUMNS FROM \`${String(tableName).replace(/`/g, '``')}\``);
        return {
          ok: true,
          columns: rows.map((r) => ({ name: r.Field, type: r.Type, nullable: r.Null, key: r.Key })),
        };
      });
    }
    if (conn.type === 'mssql') {
      return await withMssql(conn, async (p) => {
        const r = await p.request().query(
          `SELECT COLUMN_NAME AS name, DATA_TYPE AS type, IS_NULLABLE AS nullable
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = '${String(schema || 'dbo').replace(/'/g, "''")}'
             AND TABLE_NAME = '${String(tableName).replace(/'/g, "''")}'
           ORDER BY ORDINAL_POSITION`
        );
        return { ok: true, columns: r.recordset || [] };
      });
    }
    if (conn.type === 'sqlite') {
      return await withSqlite(conn, (db) => {
        const safe = String(tableName).replace(/"/g, '""');
        const res = db.exec(`PRAGMA table_info("${safe}")`);
        const columns = res.length
          ? res[0].values.map((v) => ({
              name: v[1],
              type: v[2] || 'TEXT',
              nullable: v[3] ? 'NO' : 'YES',
              key: v[5] ? 'PRI' : '',
            }))
          : [];
        return { ok: true, columns };
      });
    }
    return { ok: true, columns: [{ name: 'id', type: 'vector_id' }, { name: 'payload', type: 'json' }, { name: 'vector', type: 'float[]' }] };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

async function getSchemaGraph(conn) {
  try {
    const tblRes = await listTables(conn);
    if (!tblRes.ok) return tblRes;
    const tables = [];
    for (const t of tblRes.tables.slice(0, 40)) {
      const colRes = await getColumns(conn, t.name, t.schema);
      tables.push({ ...t, columns: colRes.ok ? colRes.columns : [] });
    }
    let foreignKeys = [];
    if (conn.type === 'postgres') {
      await withPg(conn, async (c) => {
        const r = await c.query(`
          SELECT tc.table_name AS from_table, kcu.column_name AS from_col,
                 ccu.table_name AS to_table, ccu.column_name AS to_col
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name
          JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
          WHERE tc.constraint_type = 'FOREIGN KEY'
        `);
        foreignKeys = r.rows;
      });
    } else if (conn.type === 'mysql') {
      await withMysql(conn, async (c) => {
        const [rows] = await c.query(
          `SELECT TABLE_NAME AS from_table, COLUMN_NAME AS from_col,
                  REFERENCED_TABLE_NAME AS to_table, REFERENCED_COLUMN_NAME AS to_col
           FROM information_schema.KEY_COLUMN_USAGE
           WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
          [conn.database || '']
        );
        foreignKeys = rows;
      });
    } else if (conn.type === 'mssql') {
      await withMssql(conn, async (p) => {
        const r = await p.request().query(`
          SELECT OBJECT_NAME(f.parent_object_id) AS from_table,
                 COL_NAME(fc.parent_object_id, fc.parent_column_id) AS from_col,
                 OBJECT_NAME(f.referenced_object_id) AS to_table,
                 COL_NAME(fc.referenced_object_id, fc.referenced_column_id) AS to_col
          FROM sys.foreign_keys f
          JOIN sys.foreign_key_columns fc ON f.object_id = fc.constraint_object_id
        `);
        foreignKeys = r.recordset || [];
      });
    } else if (conn.type === 'sqlite') {
      await withSqlite(conn, (db) => {
        for (const t of tables) {
          const safe = String(t.name).replace(/"/g, '""');
          const res = db.exec(`PRAGMA foreign_key_list("${safe}")`);
          if (res.length) {
            for (const v of res[0].values) {
              foreignKeys.push({ from_table: t.name, from_col: v[3], to_table: v[2], to_col: v[4] });
            }
          }
        }
      });
    }
    return { ok: true, tables, foreignKeys };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

async function runQuery(conn, sqlText) {
  const t0 = Date.now();
  try {
    if (conn.type === 'postgres') {
      return await withPg(conn, async (c) => {
        const r = await c.query(sqlText);
        const last = Array.isArray(r) ? r[r.length - 1] : r;
        const columns = (last.fields || []).map((f) => f.name);
        return {
          ok: true,
          columns,
          rows: last.rows || [],
          rowCount: last.rowCount ?? (last.rows ? last.rows.length : 0),
          durationMs: Date.now() - t0,
        };
      });
    }
    if (conn.type === 'mysql') {
      return await withMysql(conn, async (c) => {
        const [rows, fields] = await c.query(sqlText);
        if (Array.isArray(rows)) {
          const columns = Array.isArray(fields)
            ? fields.map((f) => f.name)
            : rows.length
            ? Object.keys(rows[0])
            : [];
          return { ok: true, columns, rows, rowCount: rows.length, durationMs: Date.now() - t0 };
        }
        return {
          ok: true,
          columns: [],
          rows: [],
          rowCount: rows?.affectedRows ?? 0,
          message: `Etkilenen satır: ${rows?.affectedRows ?? 0}`,
          durationMs: Date.now() - t0,
        };
      });
    }
    if (conn.type === 'mssql') {
      return await withMssql(conn, async (p) => {
        const r = await p.request().query(sqlText);
        const rows = r.recordset || [];
        const columns = rows.length ? Object.keys(rows[0]) : [];
        return {
          ok: true,
          columns,
          rows,
          rowCount: rows.length || (r.rowsAffected ? r.rowsAffected[0] : 0),
          message: !rows.length ? `Etkilenen satır: ${r.rowsAffected ? r.rowsAffected[0] : 0}` : undefined,
          durationMs: Date.now() - t0,
        };
      });
    }
    if (conn.type === 'sqlite') {
      const stripped = sqlText.replace(/^\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '');
      const isWrite = /(?:^|;)\s*(insert|update|delete|create|drop|alter|replace|vacuum|pragma)\b/i.test(stripped);
      return await withSqlite(
        conn,
        (db) => {
          const res = db.exec(sqlText);
          if (!res.length) {
            const changes = db.getRowsModified();
            return {
              ok: true,
              columns: [],
              rows: [],
              rowCount: changes,
              message: `Sorgu tamamlandı (${changes} satır etkilendi).`,
              durationMs: Date.now() - t0,
            };
          }
          const last = res[res.length - 1];
          const columns = last.columns || [];
          const rows = (last.values || []).map((vals) => {
            const obj = {};
            columns.forEach((col, idx) => {
              obj[col] = vals[idx];
            });
            return obj;
          });
          return { ok: true, columns, rows, rowCount: rows.length, durationMs: Date.now() - t0 };
        },
        isWrite
      );
    }
    if (conn.type === 'qdrant') {
      const colMatch = sqlText.match(/FROM\s+([a-zA-Z0-9_-]+)/i);
      const colName = colMatch ? colMatch[1] : sqlText.trim();
      const data = await vectorFetch(conn, `/collections/${encodeURIComponent(colName)}/points/scroll`, {
        method: 'POST',
        body: JSON.stringify({ limit: 50, with_payload: true, with_vector: false }),
      });
      const points = data.result?.points || [];
      const rows = points.map((pt) => ({ id: pt.id, payload: JSON.stringify(pt.payload || {}) }));
      return { ok: true, columns: ['id', 'payload'], rows, rowCount: rows.length, durationMs: Date.now() - t0 };
    }
    if (conn.type === 'chroma') {
      const colMatch = sqlText.match(/FROM\s+([a-zA-Z0-9_-]+)/i);
      const colName = colMatch ? colMatch[1] : sqlText.trim();
      const cols = await vectorFetch(conn, '/api/v1/collections');
      const found = (Array.isArray(cols) ? cols : []).find((c) => c.name === colName);
      if (!found) return { ok: false, error: `Chroma koleksiyonu bulunamadı: ${colName}` };
      const data = await vectorFetch(conn, `/api/v1/collections/${encodeURIComponent(found.id)}/get`, {
        method: 'POST',
        body: JSON.stringify({ limit: 50, include: ['metadatas', 'documents'] }),
      });
      const ids = data.ids || [];
      const rows = ids.map((id, i) => ({
        id,
        document: (data.documents || [])[i] ?? '',
        metadata: JSON.stringify((data.metadatas || [])[i] || {}),
      }));
      return { ok: true, columns: ['id', 'document', 'metadata'], rows, rowCount: rows.length, durationMs: Date.now() - t0 };
    }
    return { ok: false, error: 'Desteklenmeyen tip' };
  } catch (err) {
    return { ok: false, error: err.message || String(err), durationMs: Date.now() - t0 };
  }
}

async function exportBackup(conn, filePath) {
  try {
    const tblRes = await listTables(conn);
    if (!tblRes.ok) return tblRes;
    const lines = [`-- Faruk Workspaces DB Backup (${conn.name} / ${conn.type})`, `-- Date: ${new Date().toISOString()}`, ''];
    for (const t of tblRes.tables) {
      if (t.type === 'VIEW' || t.type === 'view' || t.type === 'VECTOR') continue;
      const q =
        conn.type === 'postgres' && t.schema
          ? `SELECT * FROM "${t.schema}"."${t.name}"`
          : conn.type === 'mssql'
          ? `SELECT * FROM [${t.schema || 'dbo'}].[${t.name}]`
          : `SELECT * FROM ${t.name}`;
      const res = await runQuery(conn, q);
      if (res.ok && res.rows && res.rows.length) {
        lines.push(`-- Table: ${t.name} (${res.rows.length} rows)`);
        const cols = res.columns;
        for (const r of res.rows) {
          const vals = cols.map((c) => {
            const v = r[c];
            if (v === null || v === undefined) return 'NULL';
            if (typeof v === 'number' || typeof v === 'boolean') return String(v);
            const str = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
            const escaped = conn.type === 'mysql' ? str.replace(/\\/g, '\\\\').replace(/'/g, "''") : str.replace(/'/g, "''");
            return `'${escaped}'`;
          });
          lines.push(`INSERT INTO ${t.name} (${cols.join(', ')}) VALUES (${vals.join(', ')});`);
        }
        lines.push('');
      }
    }
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
    return { ok: true, filePath, tables: tblRes.tables.length };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

async function restoreBackup(conn, filePath) {
  try {
    const sqlText = fs.readFileSync(filePath, 'utf8');
    return await runQuery(conn, sqlText);
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

function registerDbIpc() {
  ipcMain.handle('db:listConnections', () => readConnections());
  ipcMain.handle('db:saveConnection', (_e, conn) => {
    const list = readConnections();
    const id = conn.id || `db_${Date.now()}`;
    const item = { ...conn, id };
    const idx = list.findIndex((c) => c.id === id);
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    writeConnections(list);
    return { ok: true, connection: item, list };
  });
  ipcMain.handle('db:deleteConnection', (_e, id) => {
    const list = readConnections().filter((c) => c.id !== id);
    writeConnections(list);
    return { ok: true, list };
  });
  ipcMain.handle('db:testConnection', (_e, conn) => testConnection(conn));
  ipcMain.handle('db:listTables', (_e, conn) => listTables(conn));
  ipcMain.handle('db:getColumns', (_e, conn, tableName, schema) => getColumns(conn, tableName, schema));
  ipcMain.handle('db:getSchemaGraph', (_e, conn) => getSchemaGraph(conn));
  ipcMain.handle('db:runQuery', (_e, conn, sqlText) => runQuery(conn, sqlText));
  ipcMain.handle('db:exportBackup', (_e, conn, filePath) => exportBackup(conn, filePath));
  ipcMain.handle('db:restoreBackup', (_e, conn, filePath) => restoreBackup(conn, filePath));
  ipcMain.handle('db:pickFile', async (_e, filters) => {
    const win = BrowserWindow.getFocusedWindow() || undefined;
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: filters || [] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('db:saveFile', async (_e, defaultName, filters) => {
    const win = BrowserWindow.getFocusedWindow() || undefined;
    const r = await dialog.showSaveDialog(win, { defaultPath: defaultName || 'backup.sql', filters: filters || [] });
    return r.canceled ? null : r.filePath;
  });
}

module.exports = { registerDbIpc };
