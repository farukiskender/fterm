'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { ipcMain, dialog, BrowserWindow, safeStorage } = require('electron');

const STORE_DIR = path.join(os.homedir(), '.orbiterm');
const CONNECTIONS_FILE = path.join(STORE_DIR, 'db-connections.json');
const DEFAULT_IDLE_TIMEOUT_MIN = 5;
const MIN_IDLE_TIMEOUT_MIN = 1;
const MAX_IDLE_TIMEOUT_MIN = 60;
const VALID_TYPES = new Set(['postgres', 'mysql', 'mssql', 'sqlite', 'qdrant', 'chroma']);

// Active managed sessions keyed by connection profile ID.
const sessions = new Map();
let webContentsGetter = null;

function ensureDir() {
  if (!fs.existsSync(STORE_DIR)) fs.mkdirSync(STORE_DIR, { recursive: true });
}

function expandHome(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function canEncrypt() {
  try {
    return Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable());
  } catch {
    return false;
  }
}

function encryptSecret(plain) {
  if (!plain) return '';
  const str = String(plain);
  if (canEncrypt()) {
    try {
      return { __enc: safeStorage.encryptString(str).toString('base64') };
    } catch {
      // Fallback to plain if OS keyring temporarily unavailable
    }
  }
  return str;
}

function decryptSecret(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object' && typeof val.__enc === 'string') {
    if (canEncrypt()) {
      try {
        return safeStorage.decryptString(Buffer.from(val.__enc, 'base64'));
      } catch {
        return '';
      }
    }
    return '';
  }
  return '';
}

function hasSecret(val) {
  if (!val) return false;
  if (typeof val === 'string') return val.length > 0;
  if (val && typeof val === 'object' && typeof val.__enc === 'string') return val.__enc.length > 0;
  return false;
}

function clampIdleMin(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_IDLE_TIMEOUT_MIN;
  return Math.max(MIN_IDLE_TIMEOUT_MIN, Math.min(MAX_IDLE_TIMEOUT_MIN, Math.round(n)));
}

function defaultPortFor(type) {
  return { postgres: 5432, mysql: 3306, mssql: 1433, qdrant: 6333, chroma: 8000 }[type] || 5432;
}

function readRawConnections() {
  try {
    if (!fs.existsSync(CONNECTIONS_FILE)) return [];
    const text = fs.readFileSync(CONNECTIONS_FILE, 'utf8');
    if (!text.trim()) return [];
    const data = JSON.parse(text);
    return Array.isArray(data) ? data : [];
  } catch (err) {
    try {
      if (fs.existsSync(CONNECTIONS_FILE)) {
        const backup = `${CONNECTIONS_FILE}.corrupt.${Date.now()}`;
        fs.copyFileSync(CONNECTIONS_FILE, backup);
      }
    } catch {}
    return [];
  }
}

function writeRawConnections(list) {
  ensureDir();
  const payload = JSON.stringify(list, null, 2);
  const tmp = `${CONNECTIONS_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, CONNECTIONS_FILE);
  } catch {
    try {
      fs.copyFileSync(tmp, CONNECTIONS_FILE);
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

function decryptProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ssh = raw.ssh && typeof raw.ssh === 'object' ? raw.ssh : {};
  return {
    id: String(raw.id || ''),
    name: String(raw.name || 'Connection'),
    type: VALID_TYPES.has(raw.type) ? raw.type : 'postgres',
    host: String(raw.host || ''),
    port: raw.port !== undefined && raw.port !== null ? String(raw.port) : '',
    user: String(raw.user || ''),
    password: decryptSecret(raw.password),
    database: String(raw.database || ''),
    filePath: String(raw.filePath || ''),
    url: raw.url ? String(raw.url) : undefined,
    ssl: Boolean(raw.ssl),
    idleTimeoutMin: clampIdleMin(raw.idleTimeoutMin),
    ssh: {
      enabled: Boolean(ssh.enabled),
      host: String(ssh.host || ''),
      port: ssh.port !== undefined && ssh.port !== null && String(ssh.port).trim() ? String(ssh.port) : '22',
      user: String(ssh.user || ''),
      password: decryptSecret(ssh.password),
      keyPath: String(ssh.keyPath || ''),
    },
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
  };
}

function toPublicProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ssh = raw.ssh && typeof raw.ssh === 'object' ? raw.ssh : {};
  return {
    id: String(raw.id || ''),
    name: String(raw.name || 'Connection'),
    type: VALID_TYPES.has(raw.type) ? raw.type : 'postgres',
    host: String(raw.host || ''),
    port: raw.port !== undefined && raw.port !== null ? String(raw.port) : '',
    user: String(raw.user || ''),
    password: '',
    hasPassword: hasSecret(raw.password),
    database: String(raw.database || ''),
    filePath: String(raw.filePath || ''),
    url: raw.url ? String(raw.url) : undefined,
    ssl: Boolean(raw.ssl),
    idleTimeoutMin: clampIdleMin(raw.idleTimeoutMin),
    ssh: {
      enabled: Boolean(ssh.enabled),
      host: String(ssh.host || ''),
      port: ssh.port !== undefined && ssh.port !== null && String(ssh.port).trim() ? String(ssh.port) : '22',
      user: String(ssh.user || ''),
      password: '',
      hasPassword: hasSecret(ssh.password),
      keyPath: String(ssh.keyPath || ''),
    },
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
  };
}

function listPublicConnections() {
  return readRawConnections().map(toPublicProfile).filter(Boolean);
}

function findDecryptedProfileById(id) {
  if (!id) return null;
  const raw = readRawConnections().find((c) => c && c.id === id);
  return raw ? decryptProfile(raw) : null;
}

function validateProfileInput(conn) {
  if (!conn || typeof conn !== 'object') return 'Geçersiz bağlantı verisi.';
  const type = String(conn.type || '');
  if (!VALID_TYPES.has(type)) return `Desteklenmeyen veritabanı tipi: ${type}`;
  const name = String(conn.name || '').trim();
  if (!name) return 'Bağlantı adı boş olamaz.';
  if (type === 'sqlite') {
    const fp = expandHome(conn.filePath);
    if (!fp) return 'SQLite dosya yolu belirtilmelidir.';
  } else {
    const host = String(conn.host || '').trim();
    const url = String(conn.url || '').trim();
    if (!host && !url) return 'Host adresi boş olamaz.';
    if (conn.port !== undefined && conn.port !== null && String(conn.port).trim() !== '') {
      const p = Number(conn.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return 'Port 1 ile 65535 arasında geçerli bir sayı olmalıdır.';
    }
    if (conn.ssh && conn.ssh.enabled) {
      if (!String(conn.ssh.host || '').trim()) return 'SSH tüneli aktifken SSH Host boş olamaz.';
      if (conn.ssh.port !== undefined && String(conn.ssh.port).trim() !== '') {
        const sp = Number(conn.ssh.port);
        if (!Number.isInteger(sp) || sp < 1 || sp > 65535) return 'SSH Port 1 ile 65535 arasında geçerli bir sayı olmalıdır.';
      }
    }
  }
  return null;
}

function hydrateDraftWithStoredSecrets(input) {
  const existing = input && input.id ? findDecryptedProfileById(input.id) : null;
  const sshIn = input && input.ssh && typeof input.ssh === 'object' ? input.ssh : {};
  const password = input.clearPassword
    ? ''
    : (input.password !== undefined && input.password !== '' ? String(input.password) : (existing ? existing.password : ''));
  const sshPassword = sshIn.clearPassword
    ? ''
    : (sshIn.password !== undefined && sshIn.password !== '' ? String(sshIn.password) : (existing?.ssh?.password || ''));
  return {
    id: input.id || '',
    name: String(input.name || '').trim(),
    type: VALID_TYPES.has(input.type) ? input.type : 'postgres',
    host: String(input.host || '').trim(),
    port: input.port !== undefined && input.port !== null ? String(input.port).trim() : '',
    user: String(input.user || '').trim(),
    password,
    database: String(input.database || '').trim(),
    filePath: expandHome(input.filePath),
    url: input.url ? String(input.url).trim() : undefined,
    ssl: Boolean(input.ssl),
    idleTimeoutMin: clampIdleMin(input.idleTimeoutMin),
    ssh: {
      enabled: Boolean(sshIn.enabled),
      host: String(sshIn.host || '').trim(),
      port: String(sshIn.port || '22').trim() || '22',
      user: String(sshIn.user || 'root').trim() || 'root',
      password: sshPassword,
      keyPath: expandHome(sshIn.keyPath),
    },
  };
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

function emitStatus(payload) {
  try {
    const wc = typeof webContentsGetter === 'function' ? webContentsGetter() : null;
    if (wc && !wc.isDestroyed()) {
      wc.send('db:statusChanged', payload);
      return;
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send('db:statusChanged', payload);
      }
    }
  } catch {}
}

function serializeSessionState(session) {
  const now = Date.now();
  const elapsed = now - session.lastActivityAt;
  const remainingMs = Math.max(0, session.idleTimeoutMs - elapsed);
  return {
    id: session.id,
    state: session.state,
    connectedAt: session.connectedAt,
    lastActivityAt: session.lastActivityAt,
    idleTimeoutMs: session.idleTimeoutMs,
    remainingMs,
    busy: session.busyCount > 0,
  };
}

function getAllSessionStates() {
  const out = {};
  for (const [id, session] of sessions.entries()) {
    out[id] = serializeSessionState(session);
  }
  return out;
}

// ---------- SQL.js loader ----------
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

async function atomicWriteFile(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    await fsp.mkdir(dir, { recursive: true });
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, data);
  try {
    await fsp.rename(tmp, filePath);
  } catch {
    try {
      await fsp.copyFile(tmp, filePath);
    } finally {
      await fsp.unlink(tmp).catch(() => {});
    }
  }
}

async function openSqliteDb(conn) {
  const SQL = await getSqlJs();
  const filePath = expandHome(conn.filePath);
  if (!filePath) throw new Error('SQLite dosya yolu belirtilmedi.');
  if (fs.existsSync(filePath)) {
    const st = await fsp.stat(filePath);
    if (st.isDirectory()) throw new Error(`Belirtilen yol bir klasör, SQLite dosyası değil: ${filePath}`);
    const buf = await fsp.readFile(filePath);
    if (buf.length > 0) {
      const header = buf.subarray(0, 16).toString('utf8');
      if (!header.startsWith('SQLite format 3')) {
        throw new Error(`Geçerli bir SQLite 3 veritabanı dosyası değil: ${filePath}`);
      }
      return new SQL.Database(buf);
    }
    return new SQL.Database();
  }
  const parentDir = path.dirname(filePath);
  if (!fs.existsSync(parentDir)) {
    throw new Error(`SQLite hedef klasörü bulunamadı: ${parentDir}`);
  }
  return new SQL.Database();
}

async function persistSqliteDb(db, filePath) {
  const exported = db.export();
  await atomicWriteFile(expandHome(filePath), Buffer.from(exported));
}

// ---------- SSH Tunnel ----------
function resolveTargetEndpoint(conn) {
  const rawHost = String(conn.host || '').trim();
  const rawUrl = String(conn.url || '').trim();
  const urlCandidate = rawUrl || (/^https?:\/\//i.test(rawHost) ? rawHost : '');
  if (urlCandidate) {
    try {
      const u = new URL(urlCandidate);
      const isHttps = u.protocol === 'https:';
      return {
        host: u.hostname || '127.0.0.1',
        port: Number(u.port) || Number(conn.port) || (isHttps ? 443 : defaultPortFor(conn.type)),
        protocol: u.protocol,
        basePath: u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '',
      };
    } catch {}
  }
  return {
    host: rawHost || '127.0.0.1',
    port: Number(conn.port) || defaultPortFor(conn.type),
    protocol: conn.ssl ? 'https:' : 'http:',
    basePath: '',
  };
}

async function openSshTunnel(conn, onUnexpectedClose) {
  if (!conn.ssh || !conn.ssh.enabled) return null;
  const sshHost = String(conn.ssh.host || '').trim();
  if (!sshHost) throw new Error('SSH tüneli aktif ancak SSH Host belirtilmedi.');

  const { Client } = require('ssh2');
  const ep = resolveTargetEndpoint(conn);
  const sshClient = new Client();
  const openSockets = new Set();
  let server = null;
  let closing = false;

  const close = () => {
    if (closing) return;
    closing = true;
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    openSockets.clear();
    if (server) { try { server.close(); } catch {} server = null; }
    try { sshClient.end(); } catch {}
  };

  try {
    const cfg = {
      host: sshHost,
      port: Number(conn.ssh.port) || 22,
      username: conn.ssh.user || 'root',
      readyTimeout: 10000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
    };
    const keyPath = expandHome(conn.ssh.keyPath);
    if (keyPath) {
      if (!fs.existsSync(keyPath)) {
        throw new Error(`SSH Private Key dosyası bulunamadı: ${keyPath}`);
      }
      if (/\.ppk$/i.test(keyPath)) {
        throw new Error('PuTTY .ppk anahtar formatı desteklenmiyor. OpenSSH (.pem / id_rsa) anahtarı kullanın.');
      }
      cfg.privateKey = await fsp.readFile(keyPath);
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
      sshClient.once('ready', () => done());
      sshClient.once('error', (err) => done(err));
      sshClient.once('close', () => done(new Error('SSH bağlantısı hazır olmadan kapandı.')));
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
          ep.host,
          ep.port,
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

    const handleDrop = (err) => {
      if (closing) return;
      close();
      if (typeof onUnexpectedClose === 'function') onUnexpectedClose(err);
    };
    sshClient.on('error', handleDrop);
    sshClient.on('close', () => handleDrop(new Error('SSH tüneli kapandı.')));
    sshClient.on('end', () => handleDrop(new Error('SSH tüneli sonlandı.')));

    return {
      localPort,
      protocol: ep.protocol,
      basePath: ep.basePath,
      close,
    };
  } catch (err) {
    close();
    throw err;
  }
}

function applyTunnelConn(conn, tunnel) {
  if (!tunnel) return conn;
  const rewrittenUrl = (conn.type === 'qdrant' || conn.type === 'chroma')
    ? `${tunnel.protocol || 'http:'}//127.0.0.1:${tunnel.localPort}${tunnel.basePath || ''}`
    : undefined;
  return {
    ...conn,
    host: '127.0.0.1',
    port: String(tunnel.localPort),
    url: rewrittenUrl,
  };
}

// ---------- Vector DB helpers ----------
function vectorBaseUrl(conn) {
  if (conn.url) return String(conn.url).replace(/\/+$/, '');
  const rawHost = String(conn.host || '').trim();
  if (/^https?:\/\//i.test(rawHost)) {
    const u = new URL(rawHost);
    if (!u.port && conn.port) u.port = String(conn.port);
    return u.toString().replace(/\/+$/, '');
  }
  const proto = conn.ssl ? 'https' : 'http';
  const port = Number(conn.port) || (conn.type === 'qdrant' ? 6333 : 8000);
  return `${proto}://${rawHost || '127.0.0.1'}:${port}`;
}

async function vectorFetchDirect(conn, endpoint, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (conn.type === 'qdrant' && conn.password) headers['api-key'] = conn.password;
  else if (conn.type === 'chroma' && conn.password) headers['Authorization'] = `Bearer ${conn.password}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10000);
  try {
    const res = await fetch(`${vectorBaseUrl(conn)}${endpoint}`, { ...opts, headers, signal: ac.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('Vector DB isteği zaman aşımına uğradı (10s).');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function chromaCollectionsDirect(conn) {
  try {
    const data = await vectorFetchDirect(conn, '/api/v2/tenants/default_tenant/databases/default_database/collections');
    const list = Array.isArray(data) ? data : (Array.isArray(data?.collections) ? data.collections : []);
    return { ver: 'v2', list };
  } catch {
    const data = await vectorFetchDirect(conn, '/api/v1/collections');
    const list = Array.isArray(data) ? data : (Array.isArray(data?.collections) ? data.collections : []);
    return { ver: 'v1', list };
  }
}

// ---------- Value Normalization ----------
function normalizeCellValue(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') return val.toString();
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    const buf = Buffer.from(val);
    if (buf.length <= 32) return `0x${buf.toString('hex')}`;
    return `0x${buf.subarray(0, 32).toString('hex')}… (${buf.length} bytes)`;
  }
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? String(val) : val.toISOString();
  }
  if (typeof val === 'object') {
    try {
      return JSON.parse(JSON.stringify(val, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    } catch {
      return String(val);
    }
  }
  return val;
}

function dedupeColumnNames(rawCols) {
  const seen = new Map();
  return rawCols.map((name, idx) => {
    const base = name && String(name).trim() ? String(name) : `col_${idx + 1}`;
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base} (${count + 1})`;
  });
}

// ---------- Managed Session Driver Open / Close ----------
async function openDriverClient(conn, onUnexpectedDrop) {
  const tunnel = await openSshTunnel(conn, onUnexpectedDrop);
  const effectiveConn = applyTunnelConn(conn, tunnel);
  try {
    if (effectiveConn.type === 'postgres') {
      const { Client } = require('pg');
      const client = new Client({
        host: effectiveConn.host || '127.0.0.1',
        port: Number(effectiveConn.port) || 5432,
        user: effectiveConn.user || 'postgres',
        password: effectiveConn.password || '',
        database: effectiveConn.database || 'postgres',
        connectionTimeoutMillis: 8000,
        ssl: effectiveConn.ssl ? { rejectUnauthorized: false } : undefined,
      });
      await client.connect();
      await client.query('SELECT 1');
      client.on('error', (err) => onUnexpectedDrop && onUnexpectedDrop(err));
      client.on('end', () => onUnexpectedDrop && onUnexpectedDrop(new Error('PostgreSQL bağlantısı kapandı.')));
      return { client, tunnel, effectiveConn };
    }
    if (effectiveConn.type === 'mysql') {
      const mysql = require('mysql2/promise');
      const connection = await mysql.createConnection({
        host: effectiveConn.host || '127.0.0.1',
        port: Number(effectiveConn.port) || 3306,
        user: effectiveConn.user || 'root',
        password: effectiveConn.password || '',
        database: effectiveConn.database || undefined,
        connectTimeout: 8000,
        multipleStatements: true,
        ssl: effectiveConn.ssl ? { rejectUnauthorized: false } : undefined,
      });
      await connection.query('SELECT 1');
      connection.on('error', (err) => onUnexpectedDrop && onUnexpectedDrop(err));
      connection.on('end', () => onUnexpectedDrop && onUnexpectedDrop(new Error('MySQL bağlantısı kapandı.')));
      return { client: connection, tunnel, effectiveConn };
    }
    if (effectiveConn.type === 'mssql') {
      const sql = require('mssql');
      const pool = new sql.ConnectionPool({
        server: effectiveConn.host || '127.0.0.1',
        port: Number(effectiveConn.port) || 1433,
        user: effectiveConn.user || 'sa',
        password: effectiveConn.password || '',
        database: effectiveConn.database || 'master',
        options: { encrypt: Boolean(effectiveConn.ssl), trustServerCertificate: true },
        connectionTimeout: 8000,
        requestTimeout: 30000,
        pool: { max: 4, min: 0, idleTimeoutMillis: 30000 },
      });
      await pool.connect();
      await pool.request().query('SELECT 1');
      pool.on('error', (err) => onUnexpectedDrop && onUnexpectedDrop(err));
      return { client: pool, tunnel, effectiveConn };
    }
    if (effectiveConn.type === 'sqlite') {
      const db = await openSqliteDb(effectiveConn);
      db.exec('SELECT 1');
      return { client: db, tunnel: null, effectiveConn };
    }
    if (effectiveConn.type === 'qdrant') {
      await vectorFetchDirect(effectiveConn, '/collections');
      return { client: { vector: true }, tunnel, effectiveConn };
    }
    if (effectiveConn.type === 'chroma') {
      await chromaCollectionsDirect(effectiveConn);
      return { client: { vector: true }, tunnel, effectiveConn };
    }
    throw new Error(`Desteklenmeyen veritabanı tipi: ${effectiveConn.type}`);
  } catch (err) {
    if (tunnel) tunnel.close();
    throw err;
  }
}

async function closeDriverClient(type, client, tunnel) {
  if (client) {
    try {
      if (type === 'postgres') {
        client.removeAllListeners?.('error');
        client.removeAllListeners?.('end');
        await client.end();
      } else if (type === 'mysql') {
        client.removeAllListeners?.('error');
        client.removeAllListeners?.('end');
        await client.end();
      } else if (type === 'mssql') {
        client.removeAllListeners?.('error');
        await client.close();
      } else if (type === 'sqlite') {
        client.close();
      }
    } catch {}
  }
  if (tunnel) {
    try { tunnel.close(); } catch {}
  }
}

function scheduleIdleTimer(session) {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  session.idleTimer = setTimeout(() => {
    session.idleTimer = null;
    if (sessions.get(session.id) !== session) return;
    if (session.busyCount > 0) {
      session.pendingIdleClose = true;
      return;
    }
    disconnectSession(session.id, 'idle').catch(() => {});
  }, session.idleTimeoutMs);
  if (typeof session.idleTimer.unref === 'function') {
    session.idleTimer.unref();
  }
}

async function connectSession(connId) {
  const id = typeof connId === 'string' ? connId : connId?.id;
  if (!id) return { ok: false, error: 'Bağlantı profili seçilmedi.' };

  const existing = sessions.get(id);
  if (existing && existing.state === 'connected') {
    existing.lastActivityAt = Date.now();
    scheduleIdleTimer(existing);
    const snap = serializeSessionState(existing);
    emitStatus({ ...snap, reason: 'already-connected' });
    return { ok: true, session: snap };
  }

  const profile = findDecryptedProfileById(id);
  if (!profile) return { ok: false, error: 'Bağlantı profili bulunamadı.' };

  const validationErr = validateProfileInput(profile);
  if (validationErr) return { ok: false, error: validationErr };

  const idleTimeoutMs = clampIdleMin(profile.idleTimeoutMin) * 60 * 1000;
  let sessionRef = null;
  const onUnexpectedDrop = (err) => {
    if (!sessionRef || sessionRef.closing) return;
    if (sessions.get(id) !== sessionRef) return;
    disconnectSession(id, 'error', err?.message || 'Bağlantı koptu.').catch(() => {});
  };

  try {
    const { client, tunnel, effectiveConn } = await openDriverClient(profile, onUnexpectedDrop);
    const now = Date.now();
    sessionRef = {
      id,
      conn: profile,
      effectiveConn,
      type: profile.type,
      state: 'connected',
      client,
      tunnel,
      connectedAt: now,
      lastActivityAt: now,
      idleTimeoutMs,
      idleTimer: null,
      busyCount: 0,
      pendingIdleClose: false,
      closing: false,
      opChain: Promise.resolve(),
    };
    sessions.set(id, sessionRef);
    scheduleIdleTimer(sessionRef);
    const snap = serializeSessionState(sessionRef);
    emitStatus({ ...snap, reason: 'manual' });
    return { ok: true, session: snap };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function disconnectSession(connId, reason = 'manual', detail = '') {
  const id = typeof connId === 'string' ? connId : connId?.id;
  if (!id) return { ok: true };
  const session = sessions.get(id);
  if (!session) {
    emitStatus({ id, state: 'disconnected', reason, detail, at: Date.now() });
    return { ok: true };
  }
  session.closing = true;
  sessions.delete(id);
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  await closeDriverClient(session.type, session.client, session.tunnel);
  emitStatus({ id, state: 'disconnected', reason, detail, at: Date.now() });
  return { ok: true };
}

async function disconnectAllSessions(reason = 'manual') {
  const ids = [...sessions.keys()];
  await Promise.allSettled(ids.map((id) => disconnectSession(id, reason)));
  return { ok: true, closed: ids.length };
}

async function withActiveSession(connOrId, fn) {
  const id = typeof connOrId === 'string' ? connOrId : connOrId?.id;
  const session = id ? sessions.get(id) : null;
  if (!session || session.closing || session.state !== 'connected') {
    return {
      ok: false,
      disconnected: true,
      error: 'Aktif bağlantı yok. Önce "Connect" butonuna basarak bağlanın.',
    };
  }

  const execute = async () => {
    if (sessions.get(id) !== session || session.closing) {
      return {
        ok: false,
        disconnected: true,
        error: 'Bağlantı kapatıldı. Lütfen tekrar bağlanın.',
      };
    }
    session.busyCount++;
    session.pendingIdleClose = false;
    session.lastActivityAt = Date.now();
    scheduleIdleTimer(session);
    try {
      return await fn(session);
    } finally {
      session.busyCount = Math.max(0, session.busyCount - 1);
      if (sessions.get(id) === session && !session.closing) {
        session.lastActivityAt = Date.now();
        if (session.pendingIdleClose && session.busyCount === 0) {
          disconnectSession(id, 'idle').catch(() => {});
        } else {
          scheduleIdleTimer(session);
          emitStatus({ ...serializeSessionState(session), reason: 'activity' });
        }
      }
    }
  };

  // Serialize single-connection drivers (pg, mysql, sqlite) to avoid interleaved queries/writes
  if (session.type === 'postgres' || session.type === 'mysql' || session.type === 'sqlite') {
    const run = session.opChain.then(execute, execute);
    session.opChain = run.catch(() => {});
    return run;
  }
  return execute();
}

// ---------- Standalone Test Connection (ephemeral, always closed immediately) ----------
async function testConnection(draftInput) {
  const conn = hydrateDraftWithStoredSecrets(draftInput);
  const validationErr = validateProfileInput({ ...conn, name: conn.name || 'Test' });
  if (validationErr) return { ok: false, error: validationErr };

  let opened = null;
  try {
    opened = await openDriverClient(conn, null);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (opened) {
      await closeDriverClient(conn.type, opened.client, opened.tunnel);
    }
  }
}

// ---------- Schema & Table Operations ----------
async function listTables(connOrId) {
  return withActiveSession(connOrId, async (session) => {
    const { type, client, effectiveConn } = session;
    try {
      if (type === 'postgres') {
        const r = await client.query(
          `SELECT table_schema AS schema, table_name AS name, table_type AS type
           FROM information_schema.tables
           WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY table_schema, table_name`
        );
        return { ok: true, tables: r.rows };
      }
      if (type === 'mysql') {
        const [curRows] = await client.query('SELECT DATABASE() AS db');
        const activeDb = (curRows && curRows[0] && curRows[0].db) || effectiveConn.database || '';
        if (!activeDb) {
          const [dbs] = await client.query('SHOW DATABASES');
          const names = dbs.map((r) => Object.values(r)[0]).filter((d) => !['information_schema', 'performance_schema', 'mysql', 'sys'].includes(d));
          return {
            ok: false,
            error: `Veritabanı seçilmedi. Profilde Database girin veya "USE <db>;" çalıştırın. Mevcut DB'ler: ${names.slice(0, 12).join(', ')}`,
          };
        }
        const [rows] = await client.query('SHOW FULL TABLES');
        const tables = rows.map((row) => {
          const vals = Object.values(row);
          return { schema: activeDb, name: vals[0], type: vals[1] || 'BASE TABLE' };
        });
        return { ok: true, tables };
      }
      if (type === 'mssql') {
        const r = await client.request().query(
          `SELECT TABLE_SCHEMA AS [schema], TABLE_NAME AS [name], TABLE_TYPE AS [type]
           FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA, TABLE_NAME`
        );
        return { ok: true, tables: r.recordset || [] };
      }
      if (type === 'sqlite') {
        const res = client.exec(
          `SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name`
        );
        const tables = res.length
          ? res[0].values.map(([name, t]) => ({ schema: 'main', name, type: t }))
          : [];
        return { ok: true, tables };
      }
      if (type === 'qdrant') {
        const data = await vectorFetchDirect(effectiveConn, '/collections');
        const cols = (data.result?.collections || []).map((c) => ({ schema: 'qdrant', name: c.name, type: 'VECTOR' }));
        return { ok: true, tables: cols };
      }
      if (type === 'chroma') {
        const { list } = await chromaCollectionsDirect(effectiveConn);
        const cols = (Array.isArray(list) ? list : []).map((c) => ({ schema: 'chroma', name: c.name, type: 'VECTOR' }));
        return { ok: true, tables: cols };
      }
      return { ok: false, error: 'Desteklenmeyen tip' };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

async function getColumns(connOrId, tableName, schema) {
  return withActiveSession(connOrId, async (session) => {
    const { type, client } = session;
    try {
      if (type === 'postgres') {
        const r = await client.query(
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
      }
      if (type === 'mysql') {
        const tbl = schema ? `${quoteIdent('mysql', schema)}.${quoteIdent('mysql', tableName)}` : quoteIdent('mysql', tableName);
        const [rows] = await client.query(`SHOW COLUMNS FROM ${tbl}`);
        return {
          ok: true,
          columns: rows.map((r) => ({ name: r.Field, type: r.Type, nullable: r.Null, key: r.Key })),
        };
      }
      if (type === 'mssql') {
        const sql = require('mssql');
        const r = await client.request()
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
      }
      if (type === 'sqlite') {
        const res = client.exec(`PRAGMA table_info(${quoteIdent('sqlite', tableName)})`);
        const columns = res.length
          ? res[0].values.map((v) => ({
              name: v[1],
              type: v[2] || 'TEXT',
              nullable: v[3] ? 'NO' : 'YES',
              key: v[5] ? 'PRI' : '',
            }))
          : [];
        return { ok: true, columns };
      }
      return {
        ok: true,
        columns: [
          { name: 'id', type: 'vector_id', nullable: 'NO', key: 'PRI' },
          { name: 'payload', type: 'json', nullable: 'YES', key: '' },
          { name: 'vector', type: 'float[]', nullable: 'YES', key: '' },
        ],
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

async function getSchemaGraph(connOrId) {
  return withActiveSession(connOrId, async (session) => {
    const { type, client, effectiveConn } = session;
    try {
      if (type === 'postgres') {
        const tRes = await client.query(
          `SELECT table_schema AS schema, table_name AS name, table_type AS type
           FROM information_schema.tables
           WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY table_schema, table_name LIMIT 40`
        );
        const cRes = await client.query(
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
        const fkRes = await client.query(`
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
      }
      if (type === 'mysql') {
        const [curRows] = await client.query('SELECT DATABASE() AS db');
        const activeDb = (curRows && curRows[0] && curRows[0].db) || effectiveConn.database || '';
        if (!activeDb) return { ok: false, error: 'ER diyagramı için bağlantı ayarında veritabanı seçin veya USE <db>; çalıştırın.' };
        const [tRows] = await client.query('SHOW FULL TABLES');
        const tables = [];
        for (const row of tRows.slice(0, 40)) {
          const vals = Object.values(row);
          const name = vals[0];
          const [cols] = await client.query(`SHOW COLUMNS FROM ${quoteIdent('mysql', name)}`);
          tables.push({
            schema: activeDb,
            name,
            type: vals[1] || 'TABLE',
            columns: cols.map((r) => ({ name: r.Field, type: r.Type, nullable: r.Null, key: r.Key })),
          });
        }
        const [fkRows] = await client.query(
          `SELECT TABLE_SCHEMA AS from_schema, TABLE_NAME AS from_table, COLUMN_NAME AS from_col,
                  REFERENCED_TABLE_SCHEMA AS to_schema, REFERENCED_TABLE_NAME AS to_table, REFERENCED_COLUMN_NAME AS to_col
           FROM information_schema.KEY_COLUMN_USAGE
           WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
          [activeDb]
        );
        return { ok: true, tables, foreignKeys: fkRows };
      }
      if (type === 'mssql') {
        const tRes = await client.request().query(
          `SELECT TOP 40 TABLE_SCHEMA AS [schema], TABLE_NAME AS [name], TABLE_TYPE AS [type]
           FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA, TABLE_NAME`
        );
        const cRes = await client.request().query(`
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
        const fkRes = await client.request().query(`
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
      }
      if (type === 'sqlite') {
        const res = client.exec(
          `SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT 40`
        );
        const tables = [];
        const foreignKeys = [];
        if (res.length) {
          for (const [name, t] of res[0].values) {
            const cRes = client.exec(`PRAGMA table_info(${quoteIdent('sqlite', name)})`);
            const columns = cRes.length
              ? cRes[0].values.map((v) => ({ name: v[1], type: v[2] || 'TEXT', nullable: v[3] ? 'NO' : 'YES', key: v[5] ? 'PRI' : '' }))
              : [];
            tables.push({ schema: 'main', name, type: t, columns });
            const fkRes = client.exec(`PRAGMA foreign_key_list(${quoteIdent('sqlite', name)})`);
            if (fkRes.length) {
              for (const v of fkRes[0].values) {
                foreignKeys.push({ from_schema: 'main', from_table: name, from_col: v[3], to_schema: 'main', to_table: v[2], to_col: v[4] });
              }
            }
          }
        }
        return { ok: true, tables, foreignKeys };
      }
      // Vector DBs
      let vecTables = [];
      if (type === 'qdrant') {
        const data = await vectorFetchDirect(effectiveConn, '/collections');
        vecTables = (data.result?.collections || []).map((c) => ({ schema: 'qdrant', name: c.name, type: 'VECTOR' }));
      } else if (type === 'chroma') {
        const { list } = await chromaCollectionsDirect(effectiveConn);
        vecTables = (Array.isArray(list) ? list : []).map((c) => ({ schema: 'chroma', name: c.name, type: 'VECTOR' }));
      }
      return {
        ok: true,
        tables: vecTables.map((t) => ({
          ...t,
          columns: [{ name: 'id', type: 'vector_id', key: 'PRI' }, { name: 'payload', type: 'json' }],
        })),
        foreignKeys: [],
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

// ---------- Query Execution ----------
function stripSqlCommentsAndStrings(sqlText) {
  return String(sqlText || '')
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function isSqliteWriteSql(sqlText) {
  const cleaned = stripSqlCommentsAndStrings(sqlText);
  return /\b(insert|update|delete|create|drop|alter|replace|vacuum|reindex|attach|detach|analyze)\b/i.test(cleaned);
}

function isLikelySelectSql(sqlText) {
  const cleaned = stripSqlCommentsAndStrings(sqlText).trim();
  return /^(select|with|pragma|explain)\b/i.test(cleaned);
}

function parseVectorQuery(sqlText) {
  const limitMatch = sqlText.match(/\bLIMIT\s+(\d+)/i);
  const limit = limitMatch ? Math.max(1, Math.min(500, Number(limitMatch[1]))) : 50;
  const quotedMatch = sqlText.match(/FROM\s+(?:"([^"]+)"|`([^`]+)`|'([^']+)'|\[([^\]]+)\])/i);
  if (quotedMatch) {
    return { colName: quotedMatch[1] || quotedMatch[2] || quotedMatch[3] || quotedMatch[4], limit };
  }
  const bareMatch = sqlText.match(/FROM\s+([^\s;,]+)/i);
  const colName = bareMatch ? bareMatch[1] : sqlText.trim().replace(/;$/, '');
  return { colName, limit };
}

async function executeQueryOnSession(session, sqlText) {
  const t0 = Date.now();
  const { type, client, effectiveConn } = session;
  try {
    if (type === 'postgres') {
      const r = await client.query({ text: sqlText, rowMode: 'array' });
      const last = Array.isArray(r) ? r[r.length - 1] : r;
      if (!last) {
        return { ok: true, columns: [], rows: [], rowCount: 0, message: 'Sorgu tamamlandı.', durationMs: Date.now() - t0 };
      }
      const columns = dedupeColumnNames((last.fields || []).map((f) => f.name));
      const rawRows = last.rows || [];
      const rows = rawRows.map((arr) => {
        const obj = {};
        columns.forEach((col, i) => { obj[col] = normalizeCellValue(arr[i]); });
        return obj;
      });
      const rowCount = last.rowCount ?? rows.length;
      return {
        ok: true,
        columns,
        rows,
        rowCount,
        message: !columns.length ? `Sorgu tamamlandı (${rowCount} satır etkilendi).` : undefined,
        durationMs: Date.now() - t0,
      };
    }
    if (type === 'mysql') {
      const [rows, fields] = await client.query({ sql: sqlText, rowsAsArray: true });
      const isMulti = Array.isArray(rows) && rows.length > 0 && Array.isArray(fields) && Array.isArray(fields[0]);
      if (isMulti) {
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
        if (lastRows !== null) {
          const columns = Array.isArray(lastFields)
            ? dedupeColumnNames(lastFields.filter(Boolean).map((f) => f.name))
            : [];
          const mapped = lastRows.map((arr) => {
            const obj = {};
            columns.forEach((col, idx) => { obj[col] = normalizeCellValue(arr[idx]); });
            return obj;
          });
          return { ok: true, columns, rows: mapped, rowCount: mapped.length, durationMs: Date.now() - t0 };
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
          ? dedupeColumnNames(fields.filter(Boolean).map((f) => f.name))
          : [];
        const mapped = rows.map((arr) => {
          const obj = {};
          if (Array.isArray(arr)) {
            columns.forEach((col, idx) => { obj[col] = normalizeCellValue(arr[idx]); });
          } else if (arr && typeof arr === 'object') {
            columns.forEach((col) => { obj[col] = normalizeCellValue(arr[col]); });
          }
          return obj;
        });
        return { ok: true, columns, rows: mapped, rowCount: mapped.length, durationMs: Date.now() - t0 };
      }
      return {
        ok: true,
        columns: [],
        rows: [],
        rowCount: rows?.affectedRows ?? 0,
        message: `Etkilenen satır: ${rows?.affectedRows ?? 0}`,
        durationMs: Date.now() - t0,
      };
    }
    if (type === 'mssql') {
      const batches = String(sqlText || '').split(/^\s*GO\s*$/gim).map((b) => b.trim()).filter(Boolean);
      let lastRes = null;
      let totalAffected = 0;
      for (const batch of batches) {
        lastRes = await client.request().query(batch);
        if (Array.isArray(lastRes.rowsAffected)) {
          totalAffected += lastRes.rowsAffected.reduce((a, b) => a + (Number(b) || 0), 0);
        }
      }
      const sets = lastRes?.recordsets || [];
      const lastSet = sets.length ? sets[sets.length - 1] : (lastRes?.recordset || []);
      const columns = lastSet.columns ? Object.keys(lastSet.columns) : (lastSet.length ? Object.keys(lastSet[0]) : []);
      const rows = Array.isArray(lastSet)
        ? lastSet.map((r) => {
            const obj = {};
            for (const c of columns) obj[c] = normalizeCellValue(r[c]);
            return obj;
          })
        : [];
      return {
        ok: true,
        columns,
        rows,
        rowCount: columns.length ? rows.length : totalAffected,
        message: !columns.length ? `Etkilenen satır: ${totalAffected}` : undefined,
        durationMs: Date.now() - t0,
      };
    }
    if (type === 'sqlite') {
      const isWrite = isSqliteWriteSql(sqlText);
      const res = client.exec(sqlText);
      if (isWrite) {
        await persistSqliteDb(client, effectiveConn.filePath);
      }
      if (!res.length) {
        if (!isWrite && isLikelySelectSql(sqlText)) {
          let columns = [];
          try {
            const stmt = client.prepare(sqlText);
            try {
              columns = dedupeColumnNames(stmt.getColumnNames() || []);
            } finally {
              stmt.free();
            }
          } catch {}
          if (columns.length) {
            return { ok: true, columns, rows: [], rowCount: 0, durationMs: Date.now() - t0 };
          }
        }
        const changes = client.getRowsModified();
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
      const columns = dedupeColumnNames(last.columns || []);
      const rows = (last.values || []).map((vals) => {
        const obj = {};
        columns.forEach((col, idx) => { obj[col] = normalizeCellValue(vals[idx]); });
        return obj;
      });
      return { ok: true, columns, rows, rowCount: rows.length, durationMs: Date.now() - t0 };
    }
    if (type === 'qdrant') {
      const { colName, limit } = parseVectorQuery(sqlText);
      const data = await vectorFetchDirect(effectiveConn, `/collections/${encodeURIComponent(colName)}/points/scroll`, {
        method: 'POST',
        body: JSON.stringify({ limit, with_payload: true, with_vector: false }),
      });
      const points = data.result?.points || [];
      const rows = points.map((pt) => ({ id: normalizeCellValue(pt.id), payload: JSON.stringify(pt.payload || {}) }));
      return { ok: true, columns: ['id', 'payload'], rows, rowCount: rows.length, durationMs: Date.now() - t0 };
    }
    if (type === 'chroma') {
      const { colName, limit } = parseVectorQuery(sqlText);
      const { ver, list } = await chromaCollectionsDirect(effectiveConn);
      const found = (Array.isArray(list) ? list : []).find((c) => c.name === colName);
      if (!found) return { ok: false, error: `Chroma koleksiyonu bulunamadı: ${colName}`, durationMs: Date.now() - t0 };
      const getUrl = ver === 'v2'
        ? `/api/v2/tenants/default_tenant/databases/default_database/collections/${encodeURIComponent(found.id)}/get`
        : `/api/v1/collections/${encodeURIComponent(found.id)}/get`;
      const data = await vectorFetchDirect(effectiveConn, getUrl, {
        method: 'POST',
        body: JSON.stringify({ limit, include: ['metadatas', 'documents'] }),
      });
      const ids = data.ids || [];
      const rows = ids.map((id, i) => ({
        id: normalizeCellValue(id),
        document: (data.documents || [])[i] ?? '',
        metadata: JSON.stringify((data.metadatas || [])[i] || {}),
      }));
      return { ok: true, columns: ['id', 'document', 'metadata'], rows, rowCount: rows.length, durationMs: Date.now() - t0 };
    }
    return { ok: false, error: 'Desteklenmeyen tip', durationMs: Date.now() - t0 };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), durationMs: Date.now() - t0 };
  }
}

async function runQuery(connOrId, sqlText) {
  return withActiveSession(connOrId, (session) => executeQueryOnSession(session, sqlText));
}

// ---------- Backup & Restore ----------
function sqlLiteral(type, v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'bigint') return v.toString();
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

async function exportBackup(connOrId, filePath) {
  return withActiveSession(connOrId, async (session) => {
    const { type, client, conn, effectiveConn } = session;
    try {
      if (type === 'qdrant' || type === 'chroma') {
        return { ok: false, error: 'Vector veritabanları için SQL yedeği desteklenmez.' };
      }
      const lines = [
        `-- F-Term DB Backup (${conn.name} / ${type})`,
        `-- Date: ${new Date().toISOString()}`,
        '',
      ];
      let exportedCount = 0;

      const writeRows = (tableName, schema, cols, rows) => {
        const target = qualifyTable(type, tableName, schema);
        const qCols = cols.map((c) => quoteIdent(type, c)).join(', ');
        lines.push(`-- Table: ${target} (${rows.length} rows)`);
        for (const r of rows) {
          const vals = cols.map((c) => sqlLiteral(type, r[c]));
          lines.push(`INSERT INTO ${target} (${qCols}) VALUES (${vals.join(', ')});`);
        }
        lines.push('');
      };

      if (type === 'postgres') {
        const tRes = await client.query(
          `SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
           WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY table_schema, table_name`
        );
        for (const t of tRes.rows) {
          const colRes = await client.query(
            `SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
             FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = $2
             ORDER BY ordinal_position`,
            [t.schema, t.name]
          );
          if (colRes.rows.length) {
            const target = qualifyTable('postgres', t.name, t.schema);
            const colDefs = colRes.rows.map((c) => {
              const dt = c.character_maximum_length ? `${c.data_type}(${c.character_maximum_length})` : c.data_type;
              const nn = c.is_nullable === 'NO' ? ' NOT NULL' : '';
              return `  ${quoteIdent('postgres', c.column_name)} ${dt}${nn}`;
            });
            lines.push(`CREATE TABLE IF NOT EXISTS ${target} (\n${colDefs.join(',\n')}\n);`, '');
          }
          const r = await client.query(`SELECT * FROM ${qualifyTable('postgres', t.name, t.schema)}`);
          const cols = (r.fields || []).map((f) => f.name);
          if (cols.length && r.rows.length) writeRows(t.name, t.schema, cols, r.rows);
          exportedCount++;
        }
      } else if (type === 'mysql') {
        const [curRows] = await client.query('SELECT DATABASE() AS db');
        const activeDb = (curRows && curRows[0] && curRows[0].db) || effectiveConn.database || '';
        if (!activeDb) throw new Error('Yedekleme için veritabanı adı gerekli.');
        lines.push('SET FOREIGN_KEY_CHECKS = 0;', '');
        const [tRows] = await client.query('SHOW FULL TABLES');
        for (const row of tRows) {
          const vals = Object.values(row);
          if (vals[1] === 'VIEW') continue;
          const name = vals[0];
          const [ddl] = await client.query(`SHOW CREATE TABLE ${quoteIdent('mysql', name)}`);
          if (ddl && ddl[0] && ddl[0]['Create Table']) {
            lines.push(`DROP TABLE IF EXISTS ${quoteIdent('mysql', name)};`);
            lines.push(`${ddl[0]['Create Table']};`, '');
          }
          const [rows, fields] = await client.query(`SELECT * FROM ${quoteIdent('mysql', name)}`);
          const cols = Array.isArray(fields) ? fields.map((f) => f.name) : [];
          if (cols.length && rows.length) writeRows(name, activeDb, cols, rows);
          exportedCount++;
        }
        lines.push('SET FOREIGN_KEY_CHECKS = 1;', '');
      } else if (type === 'mssql') {
        const sql = require('mssql');
        const tRes = await client.request().query(
          `SELECT TABLE_SCHEMA AS [schema], TABLE_NAME AS [name] FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_SCHEMA, TABLE_NAME`
        );
        for (const t of (tRes.recordset || [])) {
          const colRes = await client.request()
            .input('schema', sql.NVarChar, t.schema)
            .input('table', sql.NVarChar, t.name)
            .query(`
              SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE
              FROM INFORMATION_SCHEMA.COLUMNS
              WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table
              ORDER BY ORDINAL_POSITION
            `);
          const colRows = colRes.recordset || [];
          if (colRows.length) {
            const target = qualifyTable('mssql', t.name, t.schema);
            const colDefs = colRows.map((c) => {
              const len = c.CHARACTER_MAXIMUM_LENGTH === -1 ? 'MAX' : c.CHARACTER_MAXIMUM_LENGTH;
              const dt = len ? `${c.DATA_TYPE}(${len})` : c.DATA_TYPE;
              const nn = c.IS_NULLABLE === 'NO' ? ' NOT NULL' : '';
              return `  ${quoteIdent('mssql', c.COLUMN_NAME)} ${dt}${nn}`;
            });
            const safeObj = `${t.schema}.${t.name}`.replace(/'/g, "''");
            lines.push(`IF OBJECT_ID(N'${safeObj}', N'U') IS NULL\nCREATE TABLE ${target} (\n${colDefs.join(',\n')}\n);`, '');
          }
          const r = await client.request().query(`SELECT * FROM ${qualifyTable('mssql', t.name, t.schema)}`);
          const rows = r.recordset || [];
          const cols = rows.length ? Object.keys(rows[0]) : [];
          if (cols.length && rows.length) writeRows(t.name, t.schema, cols, rows);
          exportedCount++;
        }
      } else if (type === 'sqlite') {
        lines.push('PRAGMA foreign_keys = OFF;', 'BEGIN TRANSACTION;', '');
        const tRes = client.exec(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
        if (tRes.length) {
          for (const [name, ddl] of tRes[0].values) {
            if (ddl) lines.push(`${ddl};`, '');
            const r = client.exec(`SELECT * FROM ${quoteIdent('sqlite', name)}`);
            if (r.length && r[0].values.length) {
              const cols = r[0].columns;
              const rows = r[0].values.map((vals) => {
                const obj = {};
                cols.forEach((col, i) => { obj[col] = vals[i]; });
                return obj;
              });
              writeRows(name, 'main', cols, rows);
            }
            exportedCount++;
          }
        }
        lines.push('COMMIT;', 'PRAGMA foreign_keys = ON;', '');
      }

      await atomicWriteFile(filePath, lines.join('\n'));
      return { ok: true, filePath, tables: exportedCount };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

async function restoreBackup(connOrId, filePath) {
  return withActiveSession(connOrId, async (session) => {
    try {
      if (session.type === 'qdrant' || session.type === 'chroma') {
        return { ok: false, error: 'SQL backup restore is not supported for vector databases.' };
      }
      const sqlText = await fsp.readFile(filePath, 'utf8');
      if (!sqlText.trim()) return { ok: false, error: 'SQL yedek dosyası boş.' };
      return await executeQueryOnSession(session, sqlText);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

async function dropTable(connOrId, tableName, schema, tableType) {
  return withActiveSession(connOrId, async (session) => {
    if (session.type === 'qdrant' || session.type === 'chroma') {
      return { ok: false, error: 'Vector koleksiyon silme bu ekrandan desteklenmiyor.' };
    }
    const target = qualifyTable(session.type, tableName, schema);
    const isView = String(tableType || '').toUpperCase().includes('VIEW');
    return executeQueryOnSession(session, `DROP ${isView ? 'VIEW' : 'TABLE'} ${target};`);
  });
}

// ---------- IPC Registration ----------
function registerDbIpc(opts = {}) {
  webContentsGetter = typeof opts.getWebContents === 'function' ? opts.getWebContents : null;

  ipcMain.handle('db:listConnections', () => listPublicConnections());

  ipcMain.handle('db:saveConnection', async (_e, input) => {
    try {
      const hydrated = hydrateDraftWithStoredSecrets(input);
      const validationErr = validateProfileInput(hydrated);
      if (validationErr) return { ok: false, error: validationErr };

      const list = readRawConnections();
      const now = new Date().toISOString();
      const id = hydrated.id || `db_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const idx = list.findIndex((c) => c && c.id === id);
      const existing = idx >= 0 ? list[idx] : null;

      const storedItem = {
        id,
        name: hydrated.name,
        type: hydrated.type,
        host: hydrated.host,
        port: hydrated.port,
        user: hydrated.user,
        password: encryptSecret(hydrated.password),
        database: hydrated.database,
        filePath: hydrated.filePath,
        url: hydrated.url,
        ssl: hydrated.ssl,
        idleTimeoutMin: hydrated.idleTimeoutMin,
        ssh: {
          enabled: hydrated.ssh.enabled,
          host: hydrated.ssh.host,
          port: hydrated.ssh.port,
          user: hydrated.ssh.user,
          password: encryptSecret(hydrated.ssh.password),
          keyPath: hydrated.ssh.keyPath,
        },
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };

      if (idx >= 0) list[idx] = storedItem;
      else list.push(storedItem);

      writeRawConnections(list);

      // If profile had an open session, close it so edited credentials/config take effect on next explicit Connect
      if (sessions.has(id)) {
        await disconnectSession(id, 'updated');
      }

      return {
        ok: true,
        connection: toPublicProfile(storedItem),
        list: list.map(toPublicProfile).filter(Boolean),
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('db:deleteConnection', async (_e, id) => {
    try {
      if (sessions.has(id)) {
        await disconnectSession(id, 'deleted');
      }
      const list = readRawConnections().filter((c) => c && c.id !== id);
      writeRawConnections(list);
      return { ok: true, list: list.map(toPublicProfile).filter(Boolean) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('db:connect', (_e, id) => connectSession(id));
  ipcMain.handle('db:disconnect', (_e, id, reason) => disconnectSession(id, reason || 'manual'));
  ipcMain.handle('db:disconnectAll', (_e, reason) => disconnectAllSessions(reason || 'manual'));
  ipcMain.handle('db:getSessionStates', () => getAllSessionStates());

  ipcMain.handle('db:testConnection', (_e, conn) => testConnection(conn));
  ipcMain.handle('db:listTables', (_e, conn) => listTables(conn));
  ipcMain.handle('db:getColumns', (_e, conn, tableName, schema) => getColumns(conn, tableName, schema));
  ipcMain.handle('db:getSchemaGraph', (_e, conn) => getSchemaGraph(conn));
  ipcMain.handle('db:runQuery', (_e, conn, sqlText) => runQuery(conn, sqlText));
  ipcMain.handle('db:dropTable', (_e, conn, tableName, schema, tableType) => dropTable(conn, tableName, schema, tableType));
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

module.exports = {
  registerDbIpc,
  closeAllDbSessions: disconnectAllSessions,
};
