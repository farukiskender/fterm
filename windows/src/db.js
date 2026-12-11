'use strict';

const fs = require('fs');
const fsp = fs.promises;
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
  const tmp = `${CONNECTIONS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, CONNECTIONS_FILE);
}

function defaultPortFor(type) {
  return { postgres: 5432, mysql: 3306, mssql: 1433, qdrant: 6333, chroma: 8000 }[type] || 5432;
}

function quoteIdent(type, name) {
  const s = String(name || '');
  if (type === 'mysql') return `\`${s.replace(/`/g, '``')}\``;
  if (type === 'mssql') return `[${s.replace(/\]/g, ']]')}]`;
  return `"${s.replace(/"/g, '""')}"`;
}

function qualifyTable(type, tableName, schema) {
  if (type === 'postgres') return `${quoteIdent('postgres', schema || 'public')}.${quoteIdent('postgres', tableName)}`;
  if (type === 'mssql') return `${quoteIdent('mssql', schema || 'dbo')}.${quoteIdent('mssql', tableName)}`;
  return quoteIdent(type, tableName);
}

async function withSshTunnel(conn, fn) {
  if (!conn.ssh || !conn.ssh.enabled || !conn.ssh.host) return fn(conn);
  const { Client } = require('ssh2');
  const targetHost = conn.host || '127.0.0.1';
  const targetPort = Number(conn.port) || defaultPortFor(conn.type);
  const sshClient = new Client();
  const openSockets = new Set();
  let server = null;

  try {
    const cfg = {
      host: conn.ssh.host,
      port: Number(conn.ssh.port) || 22,
      username: conn.ssh.user || 'root',
      readyTimeout: 10000,
    };
    if (conn.ssh.keyPath) {
      if (!fs.existsSync(conn.ssh.keyPath)) {
        throw new Error(`SSH Private Key dosyası bulunamadı: ${conn.ssh.keyPath}`);
      }
      cfg.privateKey = fs.readFileSync(conn.ssh.keyPath);
      if (conn.ssh.password) cfg.passphrase = conn.ssh.password;
    } else if (conn.ssh.password) {
      cfg.password = conn.ssh.password;
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      sshClient.on('ready', () => done());
      sshClient.on('error', (err) => done(err));
      sshClient.on('close', () => done(new Error('SSH bağlantısı hazır olmadan kapandı.')));
      sshClient.connect(cfg);
    });

    const localPort = await new Promise((resolve, reject) => {
      server = net.createServer((sock) => {
        openSockets.add(sock);
        sock.on('error', () => { try { sock.destroy(); } catch {} });
        sock.on('close', () => openSockets.delete(sock));
        sshClient.forwardOut(
          sock.remoteAddress || '127.0.0.1',
          sock.remotePort || 0,
          targetHost,
          targetPort,
          (err, stream) => {
            if (err) {
              try { sock.destroy(); } catch {}
              return;
            }
            stream.on('error', () => { try { sock.destroy(); } catch {} });
            stream.on('close', () => { try { sock.destroy(); } catch {} });
            sock.on('close', () => { try { stream.end(); stream.destroy(); } catch {} });
            sock.pipe(stream).pipe(sock);
          }
        );
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });

    return await fn({ ...conn, host: '127.0.0.1', port: localPort, url: undefined });
  } finally {
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    openSockets.clear();
    if (server) { try { server.close(); } catch {} }
    try { sshClient.end(); } catch {}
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
    client.on('error', () => {});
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
    connection.on('error', () => {});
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
    const pool = new sql.ConnectionPool({
      server: c2.host || '127.0.0.1',
      port: Number(c2.port) || 1433,
      user: c2.user || 'sa',
      password: c2.password || '',
      database: c2.database || 'master',
      options: { encrypt: false, trustServerCertificate: true },
      connectionTimeout: 8000,
    });
    pool.on('error', () => {});
    await pool.connect();
    try {
      return await fn(pool);
    } finally {
      await pool.close().catch(() => {});
    }
  });
}

let sqlJsPromise = null;
function resolveSqlWasmPath() {
  try {
    const p = require.resolve('sql.js/dist/sql-wasm.wasm');
    const unpacked = p.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
    if (fs.existsSync(unpacked)) return unpacked;
    return p;
  } catch {
    return null;
  }
}

function getSqlJs() {
  if (!sqlJsPromise) {
    const initSqlJs = require('sql.js');
    const wasmPath = resolveSqlWasmPath();
    const opts = wasmPath && fs.existsSync(wasmPath)
      ? { wasmBinary: fs.readFileSync(wasmPath) }
      : { locateFile: (file) => (wasmPath ? path.join(path.dirname(wasmPath), file) : file) };
    sqlJsPromise = initSqlJs(opts).catch((err) => {
      sqlJsPromise = null;
      throw err;
    });
  }
  return sqlJsPromise;
}

async function withSqlite(conn, fn, persist = false) {
  const SQL = await getSqlJs();
  const filePath = conn.filePath;
  if (!filePath) throw new Error('SQLite file path not specified.');
  let buf = null;
  try { buf = await fsp.readFile(filePath); } catch {}
  const db = buf ? new SQL.Database(buf) : new SQL.Database();
  try {
    const res = await fn(db);
    if (persist) {
      const exported = db.export();
      const tmp = `${filePath}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, Buffer.from(exported));
      await fsp.rename(tmp, filePath);
    }
    return res;
  } finally {
    db.close();
  }
}

function vectorBaseUrl(conn) {
  if (conn.url) return String(conn.url).replace(/\/+$/, '');
  const port = conn.port || (conn.type === 'qdrant' ? 6333 : 8000);
  return `http://${conn.host || '127.0.0.1'}:${port}`;
}

async function vectorFetch(conn, endpoint, opts = {}) {
  return withSshTunnel(conn, async (c2) => {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (c2.type === 'qdrant' && c2.password) headers['api-key'] = c2.password;
    else if (c2.type === 'chroma' && c2.password) headers['Authorization'] = `Bearer ${c2.password}`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    try {
      const res = await fetch(`${vectorBaseUrl(c2)}${endpoint}`, { ...opts, headers, signal: ac.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      return res.json();
    } finally {
      clearTimeout(timer);
    }
  });
}

async function chromaCollections(conn) {
  try {
    return { ver: 'v2', list: await vectorFetch(conn, '/api/v2/tenants/default_tenant/databases/default_database/collections') };
  } catch {
    return { ver: 'v1', list: await vectorFetch(conn, '/api/v1/collections') };
  }
}

async function testConnection(conn) {
  try {
    if (conn.type === 'postgres') await withPg(conn, (c) => c.query('SELECT 1'));
    else if (conn.type === 'mysql') await withMysql(conn, (c) => c.query('SELECT 1'));
    else if (conn.type === 'mssql') await withMssql(conn, (p) => p.request().query('SELECT 1'));
    else if (conn.type === 'sqlite') {
      if (!conn.filePath) return { ok: false, error: 'SQLite dosya yolu belirtilmedi.' };
      const parentDir = path.dirname(conn.filePath);
      if (!fs.existsSync(conn.filePath) && !fs.existsSync(parentDir)) {
        return { ok: false, error: `Klasör bulunamadı: ${parentDir}` };
      }
      await withSqlite(conn, (db) => db.exec('SELECT 1'));
    } else if (conn.type === 'qdrant') await vectorFetch(conn, '/collections');
    else if (conn.type === 'chroma') await chromaCollections(conn);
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
        if (!conn.database) {
          const [dbs] = await c.query('SHOW DATABASES');
          return {
            ok: false,
            error: `Veritabanı seçilmedi. Mevcut DB'ler: ${dbs.map((r) => Object.values(r)[0]).slice(0, 10).join(', ')}`,
          };
        }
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
      const { list } = await chromaCollections(conn);
      const cols = (Array.isArray(list) ? list : []).map((c) => ({ schema: 'chroma', name: c.name, type: 'VECTOR' }));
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
          `SELECT c.column_name AS name, c.data_type AS type, c.is_nullable AS nullable,
                  CASE WHEN pk.column_name IS NOT NULL THEN 'PRI' ELSE '' END AS key
           FROM information_schema.columns c
           LEFT JOIN (
             SELECT kcu.column_name
             FROM information_schema.table_constraints tc
             JOIN information_schema.key_column_usage kcu
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
             WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 AND tc.table_name = $2
           ) pk ON pk.column_name = c.column_name
           WHERE c.table_schema = $1 AND c.table_name = $2
           ORDER BY c.ordinal_position`,
          [schema || 'public', tableName]
        );
        return { ok: true, columns: r.rows };
      });
    }
    if (conn.type === 'mysql') {
      return await withMysql(conn, async (c) => {
        const tbl = schema ? `${quoteIdent('mysql', schema)}.${quoteIdent('mysql', tableName)}` : quoteIdent('mysql', tableName);
        const [rows] = await c.query(`SHOW COLUMNS FROM ${tbl}`);
        return {
          ok: true,
          columns: rows.map((r) => ({ name: r.Field, type: r.Type, nullable: r.Null, key: r.Key })),
        };
      });
    }
    if (conn.type === 'mssql') {
      return await withMssql(conn, async (p) => {
        const sql = require('mssql');
        const r = await p.request()
          .input('schema', sql.NVarChar, schema || 'dbo')
          .input('table', sql.NVarChar, tableName)
          .query(`
            SELECT c.COLUMN_NAME AS name, c.DATA_TYPE AS type, c.IS_NULLABLE AS nullable,
                   CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 'PRI' ELSE '' END AS [key]
            FROM INFORMATION_SCHEMA.COLUMNS c
            LEFT JOIN (
              SELECT ku.COLUMN_NAME
              FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
              JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku
                ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = ku.TABLE_SCHEMA
              WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = @schema AND tc.TABLE_NAME = @table
            ) pk ON pk.COLUMN_NAME = c.COLUMN_NAME
            WHERE c.TABLE_SCHEMA = @schema AND c.TABLE_NAME = @table
            ORDER BY c.ORDINAL_POSITION
          `);
        return { ok: true, columns: r.recordset || [] };
      });
    }
    if (conn.type === 'sqlite') {
      return await withSqlite(conn, (db) => {
        const res = db.exec(`PRAGMA table_info(${quoteIdent('sqlite', tableName)})`);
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
    return {
      ok: true,
      columns: [
        { name: 'id', type: 'vector_id', key: 'PRI' },
        { name: 'payload', type: 'json' },
        { name: 'vector', type: 'float[]' },
      ],
    };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

async function getSchemaGraph(conn) {
  try {
    if (conn.type === 'postgres') {
      return await withPg(conn, async (c) => {
        const tRes = await c.query(
          `SELECT table_schema AS schema, table_name AS name, table_type AS type
           FROM information_schema.tables
           WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY table_schema, table_name LIMIT 40`
        );
        const cRes = await c.query(
          `SELECT c.table_schema AS schema, c.table_name AS table_name, c.column_name AS name,
                  c.data_type AS type, c.is_nullable AS nullable,
                  CASE WHEN pk.column_name IS NOT NULL THEN 'PRI' ELSE '' END AS key
           FROM information_schema.columns c
           LEFT JOIN (
             SELECT kcu.table_schema, kcu.table_name, kcu.column_name
             FROM information_schema.table_constraints tc
             JOIN information_schema.key_column_usage kcu
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
             WHERE tc.constraint_type = 'PRIMARY KEY'
           ) pk ON pk.table_schema = c.table_schema AND pk.table_name = c.table_name AND pk.column_name = c.column_name
           WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY c.table_schema, c.table_name, c.ordinal_position`
        );
        const fkRes = await c.query(`
          SELECT tc.table_schema AS from_schema, tc.table_name AS from_table, kcu.column_name AS from_col,
                 ccu.table_schema AS to_schema, ccu.table_name AS to_table, ccu.column_name AS to_col
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu
            ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
          JOIN information_schema.constraint_column_usage ccu
            ON ccu.constraint_name = tc.constraint_name AND ccu.constraint_schema = tc.constraint_schema
          WHERE tc.constraint_type = 'FOREIGN KEY'
            AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')
        `);
        const colMap = new Map();
        for (const col of cRes.rows) {
          const k = `${col.schema}.${col.table_name}`;
          if (!colMap.has(k)) colMap.set(k, []);
          colMap.get(k).push({ name: col.name, type: col.type, nullable: col.nullable, key: col.key });
        }
        const tables = tRes.rows.map((t) => ({ ...t, columns: colMap.get(`${t.schema}.${t.name}`) || [] }));
        return { ok: true, tables, foreignKeys: fkRes.rows };
      });
    }
    if (conn.type === 'mysql') {
      return await withMysql(conn, async (c) => {
        if (!conn.database) return { ok: false, error: 'ER diyagramı için bağlantı ayarında veritabanı seçin.' };
        const [tRows] = await c.query('SHOW FULL TABLES');
        const tables = [];
        for (const row of tRows.slice(0, 40)) {
          const vals = Object.values(row);
          const name = vals[0];
          const [cols] = await c.query(`SHOW COLUMNS FROM ${quoteIdent('mysql', name)}`);
          tables.push({
            schema: conn.database,
            name,
            type: vals[1] || 'TABLE',
            columns: cols.map((r) => ({ name: r.Field, type: r.Type, nullable: r.Null, key: r.Key })),
          });
        }
        const [fkRows] = await c.query(
          `SELECT TABLE_NAME AS from_table, COLUMN_NAME AS from_col,
                  REFERENCED_TABLE_NAME AS to_table, REFERENCED_COLUMN_NAME AS to_col
           FROM information_schema.KEY_COLUMN_USAGE
           WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
          [conn.database]
        );
        return { ok: true, tables, foreignKeys: fkRows };
      });
    }
    if (conn.type === 'mssql') {
      return await withMssql(conn, async (p) => {
        const tRes = await p.request().query(
          `SELECT TOP 40 TABLE_SCHEMA AS [schema], TABLE_NAME AS [name], TABLE_TYPE AS [type]
           FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA, TABLE_NAME`
        );
        const cRes = await p.request().query(`
          SELECT c.TABLE_SCHEMA AS [schema], c.TABLE_NAME AS table_name, c.COLUMN_NAME AS name,
                 c.DATA_TYPE AS type, c.IS_NULLABLE AS nullable,
                 CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 'PRI' ELSE '' END AS [key]
          FROM INFORMATION_SCHEMA.COLUMNS c
          LEFT JOIN (
            SELECT ku.TABLE_SCHEMA, ku.TABLE_NAME, ku.COLUMN_NAME
            FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
            JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku
              ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = ku.TABLE_SCHEMA
            WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
          ) pk ON pk.TABLE_SCHEMA = c.TABLE_SCHEMA AND pk.TABLE_NAME = c.TABLE_NAME AND pk.COLUMN_NAME = c.COLUMN_NAME
          ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION
        `);
        const fkRes = await p.request().query(`
          SELECT OBJECT_SCHEMA_NAME(f.parent_object_id) AS from_schema,
                 OBJECT_NAME(f.parent_object_id) AS from_table,
                 COL_NAME(fc.parent_object_id, fc.parent_column_id) AS from_col,
                 OBJECT_SCHEMA_NAME(f.referenced_object_id) AS to_schema,
                 OBJECT_NAME(f.referenced_object_id) AS to_table,
                 COL_NAME(fc.referenced_object_id, fc.referenced_column_id) AS to_col
          FROM sys.foreign_keys f
          JOIN sys.foreign_key_columns fc ON f.object_id = fc.constraint_object_id
        `);
        const colMap = new Map();
        for (const col of (cRes.recordset || [])) {
          const k = `${col.schema}.${col.table_name}`;
          if (!colMap.has(k)) colMap.set(k, []);
          colMap.get(k).push({ name: col.name, type: col.type, nullable: col.nullable, key: col.key });
        }
        const tables = (tRes.recordset || []).map((t) => ({ ...t, columns: colMap.get(`${t.schema}.${t.name}`) || [] }));
        return { ok: true, tables, foreignKeys: fkRes.recordset || [] };
      });
    }
    if (conn.type === 'sqlite') {
      return await withSqlite(conn, (db) => {
        const res = db.exec(
          `SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT 40`
        );
        const tables = [];
        const foreignKeys = [];
        if (res.length) {
          for (const [name, type] of res[0].values) {
            const cRes = db.exec(`PRAGMA table_info(${quoteIdent('sqlite', name)})`);
            const columns = cRes.length
              ? cRes[0].values.map((v) => ({ name: v[1], type: v[2] || 'TEXT', nullable: v[3] ? 'NO' : 'YES', key: v[5] ? 'PRI' : '' }))
              : [];
            tables.push({ schema: 'main', name, type, columns });
            const fkRes = db.exec(`PRAGMA foreign_key_list(${quoteIdent('sqlite', name)})`);
            if (fkRes.length) {
              for (const v of fkRes[0].values) {
                foreignKeys.push({ from_schema: 'main', from_table: name, from_col: v[3], to_schema: 'main', to_table: v[2], to_col: v[4] });
              }
            }
          }
        }
        return { ok: true, tables, foreignKeys };
      });
    }
    const tblRes = await listTables(conn);
    if (!tblRes.ok) return tblRes;
    return {
      ok: true,
      tables: tblRes.tables.map((t) => ({
        ...t,
        columns: [{ name: 'id', type: 'vector_id', key: 'PRI' }, { name: 'payload', type: 'json' }],
      })),
      foreignKeys: [],
    };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

function isSqliteWriteSql(sqlText) {
  const cleaned = String(sqlText || '')
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  return /\b(insert|update|delete|create|drop|alter|replace|vacuum|reindex|attach)\b/i.test(cleaned);
}

function parseVectorQuery(sqlText) {
  const limitMatch = sqlText.match(/\bLIMIT\s+(\d+)/i);
  const limit = limitMatch ? Math.max(1, Math.min(500, Number(limitMatch[1]))) : 50;
  const colMatch = sqlText.match(/FROM\s+["'`[]?([^\s"'`\];,]+)["'`\]]?/i);
  const colName = colMatch ? colMatch[1] : sqlText.trim().replace(/;$/, '');
  return { colName, limit };
}

async function runQuery(conn, sqlText) {
  const t0 = Date.now();
  try {
    if (conn.type === 'postgres') {
      return await withPg(conn, async (c) => {
        const r = await c.query(sqlText);
        const last = Array.isArray(r) ? r[r.length - 1] : r;
        if (!last) {
          return { ok: true, columns: [], rows: [], rowCount: 0, message: 'Sorgu tamamlandı.', durationMs: Date.now() - t0 };
        }
        const columns = (last.fields || []).map((f) => f.name);
        const rows = last.rows || [];
        const rowCount = last.rowCount ?? rows.length;
        return {
          ok: true,
          columns,
          rows,
          rowCount,
          message: !columns.length ? `Sorgu tamamlandı (${rowCount} satır etkilendi).` : undefined,
          durationMs: Date.now() - t0,
        };
      });
    }
    if (conn.type === 'mysql') {
      return await withMysql(conn, async (c) => {
        const [rows, fields] = await c.query(sqlText);
        // Multi-statement query returns array of results
        if (Array.isArray(rows) && rows.length && (Array.isArray(rows[0]) || (rows[0] && typeof rows[0].affectedRows === 'number'))) {
          let lastRows = null;
          let lastFields = null;
          let totalAffected = 0;
          for (let i = 0; i < rows.length; i++) {
            const item = rows[i];
            if (Array.isArray(item)) {
              lastRows = item;
              lastFields = Array.isArray(fields) ? fields[i] : null;
            } else if (item && typeof item.affectedRows === 'number') {
              totalAffected += item.affectedRows;
            }
          }
          if (lastRows) {
            const cols = Array.isArray(lastFields)
              ? lastFields.filter(Boolean).map((f) => f.name)
              : lastRows.length
              ? Object.keys(lastRows[0])
              : [];
            return { ok: true, columns: cols, rows: lastRows, rowCount: lastRows.length, durationMs: Date.now() - t0 };
          }
          return {
            ok: true,
            columns: [],
            rows: [],
            rowCount: totalAffected,
            message: `Çoklu sorgu tamamlandı (${totalAffected} satır etkilendi).`,
            durationMs: Date.now() - t0,
          };
        }
        if (Array.isArray(rows)) {
          const columns = Array.isArray(fields)
            ? fields.filter(Boolean).map((f) => f.name)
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
        const batches = String(sqlText || '').split(/^\s*GO\s*$/gim).map((b) => b.trim()).filter(Boolean);
        let lastRes = null;
        let totalAffected = 0;
        for (const batch of batches) {
          lastRes = await p.request().query(batch);
          if (Array.isArray(lastRes.rowsAffected)) {
            totalAffected += lastRes.rowsAffected.reduce((a, b) => a + (Number(b) || 0), 0);
          }
        }
        const sets = lastRes?.recordsets || [];
        const lastSet = sets.length ? sets[sets.length - 1] : (lastRes?.recordset || []);
        const columns = lastSet.columns ? Object.keys(lastSet.columns) : (lastSet.length ? Object.keys(lastSet[0]) : []);
        return {
          ok: true,
          columns,
          rows: Array.isArray(lastSet) ? lastSet : [],
          rowCount: Array.isArray(lastSet) && columns.length ? lastSet.length : totalAffected,
          message: !columns.length ? `Etkilenen satır: ${totalAffected}` : undefined,
          durationMs: Date.now() - t0,
        };
      });
    }
    if (conn.type === 'sqlite') {
      const isWrite = isSqliteWriteSql(sqlText);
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
            columns.forEach((col, idx) => { obj[col] = vals[idx]; });
            return obj;
          });
          return { ok: true, columns, rows, rowCount: rows.length, durationMs: Date.now() - t0 };
        },
        isWrite
      );
    }
    if (conn.type === 'qdrant') {
      const { colName, limit } = parseVectorQuery(sqlText);
      const data = await vectorFetch(conn, `/collections/${encodeURIComponent(colName)}/points/scroll`, {
        method: 'POST',
        body: JSON.stringify({ limit, with_payload: true, with_vector: false }),
      });
      const points = data.result?.points || [];
      const rows = points.map((pt) => ({ id: pt.id, payload: JSON.stringify(pt.payload || {}) }));
      return { ok: true, columns: ['id', 'payload'], rows, rowCount: rows.length, durationMs: Date.now() - t0 };
    }
    if (conn.type === 'chroma') {
      const { colName, limit } = parseVectorQuery(sqlText);
      const { ver, list } = await chromaCollections(conn);
      const found = (Array.isArray(list) ? list : []).find((c) => c.name === colName);
      if (!found) return { ok: false, error: `Chroma koleksiyonu bulunamadı: ${colName}` };
      const getUrl = ver === 'v2'
        ? `/api/v2/tenants/default_tenant/databases/default_database/collections/${encodeURIComponent(found.id)}/get`
        : `/api/v1/collections/${encodeURIComponent(found.id)}/get`;
      const data = await vectorFetch(conn, getUrl, {
        method: 'POST',
        body: JSON.stringify({ limit, include: ['metadatas', 'documents'] }),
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

function sqlLiteral(type, v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return type === 'mssql' ? (v ? '1' : '0') : (v ? 'TRUE' : 'FALSE');
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const hex = Buffer.from(v).toString('hex');
    if (type === 'postgres') return `'\\x${hex}'`;
    if (type === 'mssql') return `0x${hex}`;
    return `X'${hex}'`;
  }
  let str;
  if (v instanceof Date) {
    str = type === 'mysql' ? v.toISOString().slice(0, 19).replace('T', ' ') : v.toISOString();
  } else if (typeof v === 'object') {
    str = JSON.stringify(v);
  } else {
    str = String(v);
  }
  const escaped = type === 'mysql' ? str.replace(/\\/g, '\\\\').replace(/'/g, "''") : str.replace(/'/g, "''");
  return `'${escaped}'`;
}

async function exportBackup(conn, filePath) {
  try {
    if (conn.type === 'qdrant' || conn.type === 'chroma') {
      return { ok: false, error: 'Vector veritabanları için SQL yedeği desteklenmez.' };
    }
    const lines = [
      `-- Faruk Workspaces DB Backup (${conn.name} / ${conn.type})`,
      `-- Date: ${new Date().toISOString()}`,
      '',
    ];
    let exportedCount = 0;

    const writeRows = (tableName, schema, cols, rows) => {
      const target = qualifyTable(conn.type, tableName, schema);
      const qCols = cols.map((c) => quoteIdent(conn.type, c)).join(', ');
      lines.push(`-- Table: ${target} (${rows.length} rows)`);
      for (const r of rows) {
        const vals = cols.map((c) => sqlLiteral(conn.type, r[c]));
        lines.push(`INSERT INTO ${target} (${qCols}) VALUES (${vals.join(', ')});`);
      }
      lines.push('');
      exportedCount++;
    };

    if (conn.type === 'postgres') {
      await withPg(conn, async (c) => {
        const tRes = await c.query(
          `SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
           WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY table_schema, table_name`
        );
        for (const t of tRes.rows) {
          const r = await c.query(`SELECT * FROM ${qualifyTable('postgres', t.name, t.schema)}`);
          const cols = (r.fields || []).map((f) => f.name);
          if (cols.length && r.rows.length) writeRows(t.name, t.schema, cols, r.rows);
        }
      });
    } else if (conn.type === 'mysql') {
      await withMysql(conn, async (c) => {
        if (!conn.database) throw new Error('Yedekleme için veritabanı adı gerekli.');
        const [tRows] = await c.query('SHOW FULL TABLES');
        for (const row of tRows) {
          const vals = Object.values(row);
          if (vals[1] === 'VIEW') continue;
          const name = vals[0];
          const [ddl] = await c.query(`SHOW CREATE TABLE ${quoteIdent('mysql', name)}`);
          if (ddl && ddl[0] && ddl[0]['Create Table']) lines.push(`${ddl[0]['Create Table']};`, '');
          const [rows, fields] = await c.query(`SELECT * FROM ${quoteIdent('mysql', name)}`);
          const cols = Array.isArray(fields) ? fields.map((f) => f.name) : [];
          if (cols.length && rows.length) writeRows(name, conn.database, cols, rows);
        }
      });
    } else if (conn.type === 'mssql') {
      await withMssql(conn, async (p) => {
        const tRes = await p.request().query(
          `SELECT TABLE_SCHEMA AS [schema], TABLE_NAME AS [name] FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE = 'BASE TABLE'`
        );
        for (const t of (tRes.recordset || [])) {
          const r = await p.request().query(`SELECT * FROM ${qualifyTable('mssql', t.name, t.schema)}`);
          const rows = r.recordset || [];
          const cols = rows.length ? Object.keys(rows[0]) : [];
          if (cols.length && rows.length) writeRows(t.name, t.schema, cols, rows);
        }
      });
    } else if (conn.type === 'sqlite') {
      await withSqlite(conn, (db) => {
        const tRes = db.exec(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
        if (tRes.length) {
          for (const [name, ddl] of tRes[0].values) {
            if (ddl) lines.push(`${ddl};`, '');
            const r = db.exec(`SELECT * FROM ${quoteIdent('sqlite', name)}`);
            if (r.length && r[0].values.length) {
              const cols = r[0].columns;
              const rows = r[0].values.map((vals) => {
                const obj = {};
                cols.forEach((col, i) => { obj[col] = vals[i]; });
                return obj;
              });
              writeRows(name, 'main', cols, rows);
            }
          }
        }
      });
    }

    await fsp.writeFile(filePath, lines.join('\n'), 'utf8');
    return { ok: true, filePath, tables: exportedCount };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

async function restoreBackup(conn, filePath) {
  try {
    if (conn.type === 'qdrant' || conn.type === 'chroma') {
      return { ok: false, error: 'SQL backup restore is not supported for vector databases.' };
    }
    const sqlText = await fsp.readFile(filePath, 'utf8');
    return await runQuery(conn, sqlText);
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

async function dropTable(conn, tableName, schema) {
  if (conn.type === 'qdrant' || conn.type === 'chroma') {
    return { ok: false, error: 'Vector koleksiyon silme bu ekrandan desteklenmiyor.' };
  }
  const target = qualifyTable(conn.type, tableName, schema);
  return runQuery(conn, `DROP TABLE ${target};`);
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
  ipcMain.handle('db:dropTable', (_e, conn, tableName, schema) => dropTable(conn, tableName, schema));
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
