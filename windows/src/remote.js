'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ipcMain, dialog } = require('electron');
const { Client: SshClient } = require('ssh2');
const ftp = require('basic-ftp');

const STORE_DIR = path.join(os.homedir(), '.orbiterm');
const STORE_FILE = path.join(STORE_DIR, 'remote-profiles.json');
const TMP_ROOT = path.join(os.tmpdir(), 'fterm-remote');
const DEFAULT_PORT = { sftp: 22, ftp: 21, 'ftps-explicit': 21, 'ftps-implicit': 990 };
const MAX_EDIT_BYTES = 10 * 1024 * 1024;

function loadRawProfiles() {
  try {
    if (!fs.existsSync(STORE_FILE)) return [];
    const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveRawProfiles(list) {
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const tmp = `${STORE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STORE_FILE);
}

function sanitizeProfile(p) {
  return {
    id: p.id,
    name: p.name || p.host,
    protocol: p.protocol || 'sftp',
    host: p.host || '',
    port: Number(p.port) || DEFAULT_PORT[p.protocol] || 22,
    username: p.username || '',
    authType: p.authType || 'password',
    hasPassword: !!p.passwordEnc,
    privateKeyPath: p.privateKeyPath || '',
    hasPassphrase: !!p.passphraseEnc,
    remoteRoot: p.remoteRoot || '/',
    localRoot: p.localRoot || os.homedir(),
    passiveMode: p.passiveMode !== false,
    tlsRejectUnauthorized: p.tlsRejectUnauthorized !== false,
    idleTimeoutMin: Number.isFinite(Number(p.idleTimeoutMin)) ? Math.max(0, Number(p.idleTimeoutMin)) : 15,
    createdAt: p.createdAt || Date.now(),
    updatedAt: p.updatedAt || Date.now(),
  };
}

function joinPosix(base, name) {
  const b = String(base || '/').replace(/\\/g, '/');
  if (!name) return b || '/';
  const n = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
  return b === '/' ? `/${n}` : `${b.replace(/\/+$/, '')}/${n}`;
}

function parentPosix(p) {
  const norm = String(p || '/').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  if (norm === '/') return '/';
  const idx = norm.lastIndexOf('/');
  return idx <= 0 ? '/' : norm.slice(0, idx);
}

function permString(mode) {
  if (typeof mode !== 'number') return '';
  const bits = ['r', 'w', 'x'];
  let out = '';
  for (let i = 6; i >= 0; i -= 3) {
    for (let j = 0; j < 3; j++) {
      out += (mode & (1 << (i + 2 - j))) ? bits[j] : '-';
    }
  }
  return out;
}

function createSftpAdapter(profile, creds) {
  let client = null;
  let sftp = null;
  let alive = false;

  const connect = () => new Promise((resolve, reject) => {
    const c = new SshClient();
    const cfg = {
      host: profile.host,
      port: Number(profile.port) || 22,
      username: profile.username,
      readyTimeout: 15000,
    };
    if (profile.authType === 'key' && profile.privateKeyPath) {
      try {
        cfg.privateKey = fs.readFileSync(profile.privateKeyPath);
        if (creds.passphrase) cfg.passphrase = creds.passphrase;
      } catch (e) {
        return reject(new Error(`Key read failed: ${e.message}`));
      }
    } else if (creds.password !== undefined) {
      cfg.password = creds.password;
    }
    let settled = false;
    c.once('ready', () => {
      c.sftp((err, handle) => {
        if (err) {
          c.end();
          if (!settled) { settled = true; reject(err); }
          return;
        }
        client = c;
        sftp = handle;
        alive = true;
        if (!settled) { settled = true; resolve(); }
      });
    });
    c.once('error', (err) => {
      alive = false;
      if (!settled) { settled = true; reject(err); }
    });
    c.once('close', () => { alive = false; });
    try { c.connect(cfg); } catch (e) { reject(e); }
  });

  const disconnect = async () => {
    alive = false;
    try { if (sftp) sftp.end(); } catch {}
    try { if (client) client.end(); } catch {}
    sftp = null;
    client = null;
  };

  const list = (remoteDir) => new Promise((resolve, reject) => {
    if (!sftp) return reject(new Error('Not connected'));
    const dir = remoteDir || '/';
    sftp.readdir(dir, (err, entries) => {
      if (err) return reject(err);
      const out = (entries || []).map((ent) => {
        const mode = ent.attrs?.mode || 0;
        const isDir = (mode & 0o170000) === 0o040000;
        const isSymlink = (mode & 0o170000) === 0o120000;
        return {
          name: ent.filename,
          path: joinPosix(dir, ent.filename),
          isDir,
          isSymlink,
          size: Number(ent.attrs?.size || 0),
          mtime: ent.attrs?.mtime ? ent.attrs.mtime * 1000 : 0,
          permissions: permString(mode),
        };
      });
      out.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })));
      resolve(out);
    });
  });

  const stat = (remotePath) => new Promise((resolve, reject) => {
    if (!sftp) return reject(new Error('Not connected'));
    sftp.stat(remotePath, (err, st) => {
      if (err) return reject(err);
      resolve({
        size: Number(st.size || 0),
        isDir: (st.mode & 0o170000) === 0o040000,
        mtime: st.mtime ? st.mtime * 1000 : 0,
        permissions: permString(st.mode || 0),
      });
    });
  });

  const mkdir = (remotePath) => new Promise((resolve, reject) => {
    if (!sftp) return reject(new Error('Not connected'));
    sftp.mkdir(remotePath, (err) => (err ? reject(err) : resolve()));
  });

  const rename = (from, to) => new Promise((resolve, reject) => {
    if (!sftp) return reject(new Error('Not connected'));
    sftp.rename(from, to, (err) => (err ? reject(err) : resolve()));
  });

  const delFile = (p) => new Promise((resolve, reject) => sftp.unlink(p, (e) => (e ? reject(e) : resolve())));
  const delEmptyDir = (p) => new Promise((resolve, reject) => sftp.rmdir(p, (e) => (e ? reject(e) : resolve())));

  const remove = async (remotePath, isDir) => {
    if (!sftp) throw new Error('Not connected');
    if (!isDir) return delFile(remotePath);
    const entries = await list(remotePath);
    for (const ent of entries) {
      if (ent.isDir) await remove(ent.path, true);
      else await delFile(ent.path);
    }
    return delEmptyDir(remotePath);
  };

  const chmod = (remotePath, mode) => new Promise((resolve, reject) => {
    if (!sftp) return reject(new Error('Not connected'));
    sftp.chmod(remotePath, parseInt(String(mode), 8), (err) => (err ? reject(err) : resolve()));
  });

  const upload = (localPath, remotePath, onProgress, controller) => new Promise((resolve, reject) => {
    if (!sftp) return reject(new Error('Not connected'));
    const total = (() => { try { return fs.statSync(localPath).size; } catch { return 0; } })();
    const rs = fs.createReadStream(localPath);
    const ws = sftp.createWriteStream(remotePath);
    let sent = 0;
    const onAbort = () => {
      rs.destroy(new Error('Canceled'));
      ws.destroy(new Error('Canceled'));
    };
    controller?.signal.addEventListener('abort', onAbort, { once: true });
    rs.on('data', (chunk) => {
      sent += chunk.length;
      if (onProgress) onProgress(sent, total);
    });
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      controller?.signal.removeEventListener('abort', onAbort);
      try { rs.destroy(); } catch {}
      try { ws.destroy(); } catch {}
      reject(err);
    };
    rs.on('error', fail);
    ws.on('error', fail);
    ws.on('close', () => {
      if (settled) return;
      settled = true;
      controller?.signal.removeEventListener('abort', onAbort);
      if (controller?.signal.aborted) return reject(new Error('Canceled'));
      resolve();
    });
    rs.pipe(ws);
  });

  const download = (remotePath, localPath, onProgress, controller) => new Promise((resolve, reject) => {
    if (!sftp) return reject(new Error('Not connected'));
    sftp.stat(remotePath, (stErr, st) => {
      const total = stErr ? 0 : Number(st?.size || 0);
      const rs = sftp.createReadStream(remotePath);
      const ws = fs.createWriteStream(localPath);
      let got = 0;
      const onAbort = () => {
        rs.destroy(new Error('Canceled'));
        ws.destroy(new Error('Canceled'));
      };
      controller?.signal.addEventListener('abort', onAbort, { once: true });
      rs.on('data', (chunk) => {
        got += chunk.length;
        if (onProgress) onProgress(got, total);
      });
      rs.on('error', (err) => reject(err));
      ws.on('error', (err) => reject(err));
      ws.on('close', () => {
        controller?.signal.removeEventListener('abort', onAbort);
        if (controller?.signal.aborted) return reject(new Error('Canceled'));
        resolve();
      });
      rs.pipe(ws);
    });
  });

  return { connect, disconnect, isConnected: () => alive && !!sftp, list, stat, mkdir, rename, delete: remove, chmod, upload, download };
}

function createFtpAdapter(profile, creds) {
  let client = null;
  let alive = false;

  const connect = async () => {
    const c = new ftp.Client(15000);
    c.ftp.verbose = false;
    const secure = profile.protocol === 'ftps-implicit'
      ? 'implicit'
      : (profile.protocol === 'ftps-explicit' ? true : false);
    await c.access({
      host: profile.host,
      port: Number(profile.port) || DEFAULT_PORT[profile.protocol] || 21,
      user: profile.username || 'anonymous',
      password: creds.password || '',
      secure,
      secureOptions: { rejectUnauthorized: profile.tlsRejectUnauthorized !== false },
    });
    client = c;
    alive = true;
  };

  const disconnect = async () => {
    alive = false;
    try { if (client) client.close(); } catch {}
    client = null;
  };

  const list = async (remoteDir) => {
    if (!client) throw new Error('Not connected');
    const dir = remoteDir || '/';
    const entries = await client.list(dir);
    const out = (entries || [])
      .filter((e) => e.name !== '.' && e.name !== '..')
      .map((ent) => ({
        name: ent.name,
        path: joinPosix(dir, ent.name),
        isDir: ent.isDirectory,
        isSymlink: ent.isSymbolicLink,
        size: Number(ent.size || 0),
        mtime: ent.modifiedAt ? ent.modifiedAt.getTime() : 0,
        permissions: ent.rawModifiedAt ? '' : (ent.permissions ? JSON.stringify(ent.permissions) : ''),
      }));
    out.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })));
    return out;
  };

  const stat = async (remotePath) => {
    if (!client) throw new Error('Not connected');
    const dir = parentPosix(remotePath);
    const name = path.posix.basename(remotePath);
    const listRes = await list(dir);
    const found = listRes.find((x) => x.name === name);
    if (!found) throw new Error('File not found');
    return found;
  };

  const mkdir = async (remotePath) => {
    if (!client) throw new Error('Not connected');
    await client.ensureDir(remotePath);
  };

  const rename = async (from, to) => {
    if (!client) throw new Error('Not connected');
    await client.rename(from, to);
  };

  const remove = async (remotePath, isDir) => {
    if (!client) throw new Error('Not connected');
    if (isDir) await client.removeDir(remotePath);
    else await client.remove(remotePath);
  };

  const chmod = async () => {
    throw new Error('chmod is only supported on SFTP');
  };

  const upload = async (localPath, remotePath, onProgress, controller) => {
    if (!client) throw new Error('Not connected');
    const total = (() => { try { return fs.statSync(localPath).size; } catch { return 0; } })();
    client.trackProgress((info) => {
      if (onProgress) onProgress(info.bytesOverall, total);
    });
    const onAbort = () => { try { client.close(); alive = false; } catch {} };
    controller?.signal.addEventListener('abort', onAbort, { once: true });
    try {
      await client.uploadFrom(localPath, remotePath);
    } finally {
      controller?.signal.removeEventListener('abort', onAbort);
      client.trackProgress();
    }
  };

  const download = async (remotePath, localPath, onProgress, controller) => {
    if (!client) throw new Error('Not connected');
    let total = 0;
    try { total = await client.size(remotePath); } catch {}
    client.trackProgress((info) => {
      if (onProgress) onProgress(info.bytesOverall, total);
    });
    const onAbort = () => { try { client.close(); alive = false; } catch {} };
    controller?.signal.addEventListener('abort', onAbort, { once: true });
    try {
      await client.downloadTo(localPath, remotePath);
    } finally {
      controller?.signal.removeEventListener('abort', onAbort);
      client.trackProgress();
    }
  };

  return { connect, disconnect, isConnected: () => alive && !!client && !client.closed, list, stat, mkdir, rename, delete: remove, chmod, upload, download };
}

function registerRemoteIpc({ getDash, getDashView, safeStorage, files, powerMonitor, onOpenSshTerminal }) {
  const sessions = new Map();
  const transfers = new Map();
  const editWatchers = new Map(); // tmpPath -> { profileId, remotePath, watcher, timer }

  const emit = (channel, payload) => {
    const dv = getDashView?.();
    if (dv && !dv.webContents.isDestroyed()) {
      try { dv.webContents.send(channel, payload); } catch {}
    }
  };

  const encrypt = (plain) => {
    if (!plain) return null;
    if (!safeStorage?.isEncryptionAvailable?.()) {
      throw new Error('OS credential encryption (safeStorage) unavailable');
    }
    return safeStorage.encryptString(String(plain)).toString('base64');
  };

  const decrypt = (enc) => {
    if (!enc) return '';
    if (!safeStorage?.isEncryptionAvailable?.()) return '';
    try {
      return safeStorage.decryptString(Buffer.from(enc, 'base64'));
    } catch {
      return '';
    }
  };

  const getProfile = (id) => loadRawProfiles().find((p) => p.id === id) || null;

  const scheduleIdle = (session) => {
    clearTimeout(session.idleTimer);
    const min = Number(session.profile.idleTimeoutMin ?? 15);
    if (!min || min <= 0) return;
    session.idleTimer = setTimeout(() => {
      if (session.activeTransfers > 0) return scheduleIdle(session);
      disconnect(session.profileId, 'idle').catch(() => {});
    }, min * 60_000);
    if (session.idleTimer.unref) session.idleTimer.unref();
  };

  const touch = (session) => {
    session.lastActivityAt = Date.now();
    scheduleIdle(session);
  };

  const runOnSession = (profileId, fn) => {
    const s = sessions.get(profileId);
    if (!s || !s.adapter.isConnected()) return Promise.reject(new Error('Not connected'));
    touch(s);
    const next = s.queue.then(() => fn(s), () => fn(s));
    s.queue = next.catch(() => {});
    return next;
  };

  const connect = async (profileId) => {
    const profile = getProfile(profileId);
    if (!profile) return { ok: false, error: 'Profile not found' };
    const existing = sessions.get(profileId);
    if (existing && existing.adapter.isConnected()) {
      touch(existing);
      return { ok: true, state: 'connected', remoteRoot: profile.remoteRoot || '/' };
    }
    emit('remote:status', { profileId, state: 'connecting' });
    const creds = {
      password: decrypt(profile.passwordEnc),
      passphrase: decrypt(profile.passphraseEnc),
    };
    const adapter = profile.protocol === 'sftp'
      ? createSftpAdapter(profile, creds)
      : createFtpAdapter(profile, creds);
    try {
      await adapter.connect();
      const s = {
        profileId,
        profile,
        adapter,
        state: 'connected',
        connectedAt: Date.now(),
        lastActivityAt: Date.now(),
        idleTimer: null,
        activeTransfers: 0,
        queue: Promise.resolve(),
      };
      sessions.set(profileId, s);
      scheduleIdle(s);
      emit('remote:status', {
        profileId,
        state: 'connected',
        connectedAt: s.connectedAt,
        idleTimeoutMin: profile.idleTimeoutMin ?? 15,
      });
      return { ok: true, state: 'connected', remoteRoot: profile.remoteRoot || '/' };
    } catch (err) {
      emit('remote:status', { profileId, state: 'error', error: err.message || String(err) });
      return { ok: false, error: err.message || String(err) };
    }
  };

  const closeEdit = async (tmpPath) => {
    const entry = editWatchers.get(tmpPath);
    if (!entry) return { ok: true };
    clearTimeout(entry.timer);
    try { entry.watcher.close(); } catch {}
    editWatchers.delete(tmpPath);
    try { await fsp.unlink(tmpPath); } catch {}
    return { ok: true };
  };

  const disconnect = async (profileId, reason = 'manual') => {
    const s = sessions.get(profileId);
    if (s) {
      clearTimeout(s.idleTimer);
      sessions.delete(profileId);
      try { await s.adapter.disconnect(); } catch {}
    }
    for (const [tmp, entry] of [...editWatchers.entries()]) {
      if (entry.profileId === profileId) await closeEdit(tmp);
    }
    emit('remote:status', { profileId, state: 'disconnected', reason });
    return { ok: true };
  };

  const disconnectAll = async (reason = 'quit') => {
    const ids = [...sessions.keys()];
    for (const id of ids) await disconnect(id, reason);
  };

  const syncEdited = async (tmpPath) => {
    const entry = editWatchers.get(tmpPath);
    if (!entry) return { ok: false, error: 'File is not tracked' };
    emit('remote:editSynced', { profileId: entry.profileId, remotePath: entry.remotePath, tmpPath, state: 'uploading' });
    try {
      await runOnSession(entry.profileId, (s) => s.adapter.upload(tmpPath, entry.remotePath));
      emit('remote:editSynced', { profileId: entry.profileId, remotePath: entry.remotePath, tmpPath, state: 'synced', syncedAt: Date.now() });
      return { ok: true };
    } catch (err) {
      emit('remote:editSynced', { profileId: entry.profileId, remotePath: entry.remotePath, tmpPath, state: 'error', error: err.message || String(err) });
      return { ok: false, error: err.message || String(err) };
    }
  };

  if (powerMonitor?.on) {
    powerMonitor.on('suspend', () => { disconnectAll('suspend').catch(() => {}); });
  }

  // Profiles
  ipcMain.handle('remote:listProfiles', () => loadRawProfiles().map(sanitizeProfile));

  ipcMain.handle('remote:saveProfile', (_e, input) => {
    try {
      const list = loadRawProfiles();
      const now = Date.now();
      const idx = input.id ? list.findIndex((x) => x.id === input.id) : -1;
      const prev = idx >= 0 ? list[idx] : null;
      const protocol = ['sftp', 'ftp', 'ftps-explicit', 'ftps-implicit'].includes(input.protocol) ? input.protocol : 'sftp';
      const rec = {
        id: prev ? prev.id : `rem_${now}`,
        name: String(input.name || input.host || 'Server').trim(),
        protocol,
        host: String(input.host || '').trim(),
        port: Number(input.port) || DEFAULT_PORT[protocol] || 22,
        username: String(input.username || '').trim(),
        authType: protocol === 'sftp' && input.authType === 'key' ? 'key' : 'password',
        passwordEnc: input.clearPassword ? null : (input.password ? encrypt(input.password) : (prev ? prev.passwordEnc : null)),
        privateKeyPath: String(input.privateKeyPath || '').trim(),
        passphraseEnc: input.clearPassphrase ? null : (input.passphrase ? encrypt(input.passphrase) : (prev ? prev.passphraseEnc : null)),
        remoteRoot: String(input.remoteRoot || '/').trim() || '/',
        localRoot: String(input.localRoot || os.homedir()).trim() || os.homedir(),
        passiveMode: input.passiveMode !== false,
        tlsRejectUnauthorized: input.tlsRejectUnauthorized !== false,
        idleTimeoutMin: Number.isFinite(Number(input.idleTimeoutMin)) ? Math.max(0, Number(input.idleTimeoutMin)) : 15,
        createdAt: prev ? prev.createdAt : now,
        updatedAt: now,
      };
      if (idx >= 0) list[idx] = rec;
      else list.push(rec);
      saveRawProfiles(list);
      return { ok: true, profile: sanitizeProfile(rec) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('remote:deleteProfile', async (_e, id) => {
    await disconnect(id, 'deleted');
    const list = loadRawProfiles().filter((x) => x.id !== id);
    saveRawProfiles(list);
    return { ok: true };
  });

  ipcMain.handle('remote:testProfile', async (_e, input) => {
    const prev = input.id ? getProfile(input.id) : null;
    const protocol = ['sftp', 'ftp', 'ftps-explicit', 'ftps-implicit'].includes(input.protocol) ? input.protocol : 'sftp';
    const profile = {
      ...input,
      protocol,
      port: Number(input.port) || DEFAULT_PORT[protocol] || 22,
    };
    const creds = {
      password: input.password || (prev ? decrypt(prev.passwordEnc) : ''),
      passphrase: input.passphrase || (prev ? decrypt(prev.passphraseEnc) : ''),
    };
    const adapter = protocol === 'sftp' ? createSftpAdapter(profile, creds) : createFtpAdapter(profile, creds);
    try {
      await adapter.connect();
      await adapter.disconnect();
      return { ok: true };
    } catch (err) {
      try { await adapter.disconnect(); } catch {}
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('remote:pickKeyFile', async () => {
    const res = await dialog.showOpenDialog(getDash() || undefined, { properties: ['openFile'], title: 'Select SSH Private Key' });
    return res.canceled ? { canceled: true } : { ok: true, path: res.filePaths[0] };
  });

  ipcMain.handle('remote:pickLocalFolder', async () => {
    const res = await dialog.showOpenDialog(getDash() || undefined, { properties: ['openDirectory'], title: 'Select Local Folder' });
    return res.canceled ? { canceled: true } : { ok: true, path: res.filePaths[0] };
  });

  // Session lifecycle
  ipcMain.handle('remote:connect', (_e, id) => connect(id));
  ipcMain.handle('remote:disconnect', (_e, id) => disconnect(id, 'manual'));
  ipcMain.handle('remote:getSessions', () => {
    const out = [];
    for (const s of sessions.values()) {
      out.push({
        profileId: s.profileId,
        state: s.adapter.isConnected() ? 'connected' : 'disconnected',
        connectedAt: s.connectedAt,
        idleTimeoutMin: s.profile.idleTimeoutMin ?? 15,
      });
    }
    return out;
  });

  // Remote FS
  ipcMain.handle('remote:listRemote', async (_e, profileId, remoteDir) => {
    try {
      const items = await runOnSession(profileId, (s) => s.adapter.list(remoteDir));
      return { ok: true, dir: remoteDir || '/', items };
    } catch (err) {
      return { ok: false, error: err.message || String(err), items: [] };
    }
  });

  ipcMain.handle('remote:statRemote', async (_e, profileId, remotePath) => {
    try {
      const info = await runOnSession(profileId, (s) => s.adapter.stat(remotePath));
      return { ok: true, info };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('remote:mkdirRemote', async (_e, profileId, remoteDir, name) => {
    try {
      const target = joinPosix(remoteDir, name);
      await runOnSession(profileId, (s) => s.adapter.mkdir(target));
      return { ok: true, path: target };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('remote:renameRemote', async (_e, profileId, oldPath, newPath) => {
    try {
      await runOnSession(profileId, (s) => s.adapter.rename(oldPath, newPath));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('remote:deleteRemote', async (_e, profileId, remotePath, isDir) => {
    try {
      await runOnSession(profileId, (s) => s.adapter.delete(remotePath, !!isDir));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('remote:chmodRemote', async (_e, profileId, remotePath, mode) => {
    try {
      await runOnSession(profileId, (s) => s.adapter.chmod(remotePath, mode));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  // Local FS
  ipcMain.handle('remote:listLocal', async (_e, localDir) => {
    const dir = localDir || os.homedir();
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const items = [];
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        let size = 0;
        let mtime = 0;
        try {
          const st = await fsp.stat(full);
          size = st.size;
          mtime = st.mtimeMs;
        } catch {}
        items.push({ name: ent.name, path: full, isDir: ent.isDirectory(), size, mtime });
      }
      items.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })));
      return { ok: true, dir, items };
    } catch (err) {
      return { ok: false, dir, error: err.message || String(err), items: [] };
    }
  });

  ipcMain.handle('remote:mkdirLocal', async (_e, localDir, name) => {
    try {
      const target = path.join(localDir, path.basename(String(name).trim()));
      await fsp.mkdir(target, { recursive: true });
      return { ok: true, path: target };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('remote:renameLocal', async (_e, oldPath, newPath) => {
    try {
      await fsp.rename(oldPath, newPath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('remote:deleteLocal', async (_e, localPath, isDir) => {
    try {
      if (isDir) await fsp.rm(localPath, { recursive: true, force: true });
      else await fsp.unlink(localPath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  // Transfers
  ipcMain.handle('remote:upload', async (_e, profileId, localPath, remoteDir) => {
    const transferId = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const name = path.basename(localPath);
    const remotePath = joinPosix(remoteDir, name);
    const controller = new AbortController();
    transfers.set(transferId, controller);
    const s = sessions.get(profileId);
    if (s) s.activeTransfers++;
    emit('remote:progress', { transferId, profileId, direction: 'up', name, bytes: 0, total: 0, state: 'active' });
    try {
      await runOnSession(profileId, (sess) =>
        sess.adapter.upload(localPath, remotePath, (bytes, total) => {
          emit('remote:progress', { transferId, profileId, direction: 'up', name, bytes, total, state: 'active' });
        }, controller));
      emit('remote:progress', { transferId, profileId, direction: 'up', name, bytes: 1, total: 1, state: 'done' });
      return { ok: true, transferId, remotePath };
    } catch (err) {
      const state = controller.signal.aborted ? 'canceled' : 'error';
      emit('remote:progress', { transferId, profileId, direction: 'up', name, bytes: 0, total: 0, state, error: err.message || String(err) });
      return { ok: false, transferId, error: err.message || String(err) };
    } finally {
      transfers.delete(transferId);
      if (s && s.activeTransfers > 0) s.activeTransfers--;
    }
  });

  ipcMain.handle('remote:download', async (_e, profileId, remotePath, localDir) => {
    const transferId = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const name = path.posix.basename(remotePath);
    const localPath = path.join(localDir, name);
    const controller = new AbortController();
    transfers.set(transferId, controller);
    const s = sessions.get(profileId);
    if (s) s.activeTransfers++;
    emit('remote:progress', { transferId, profileId, direction: 'down', name, bytes: 0, total: 0, state: 'active' });
    try {
      await runOnSession(profileId, (sess) =>
        sess.adapter.download(remotePath, localPath, (bytes, total) => {
          emit('remote:progress', { transferId, profileId, direction: 'down', name, bytes, total, state: 'active' });
        }, controller));
      emit('remote:progress', { transferId, profileId, direction: 'down', name, bytes: 1, total: 1, state: 'done' });
      return { ok: true, transferId, localPath };
    } catch (err) {
      const state = controller.signal.aborted ? 'canceled' : 'error';
      emit('remote:progress', { transferId, profileId, direction: 'down', name, bytes: 0, total: 0, state, error: err.message || String(err) });
      return { ok: false, transferId, error: err.message || String(err) };
    } finally {
      transfers.delete(transferId);
      if (s && s.activeTransfers > 0) s.activeTransfers--;
    }
  });

  ipcMain.handle('remote:cancelTransfer', (_e, transferId) => {
    const c = transfers.get(transferId);
    if (c) c.abort();
    return { ok: !!c };
  });

  // Edit remote file in Monaco (with save-back watcher)
  ipcMain.handle('remote:openForEdit', async (_e, profileId, remotePath) => {
    try {
      const info = await runOnSession(profileId, (s) => s.adapter.stat(remotePath));
      if (info.size > MAX_EDIT_BYTES) return { ok: false, error: 'File too large to edit (>10 MB)' };
      const hash = crypto.createHash('sha1').update(remotePath).digest('hex').slice(0, 8);
      const tmpDir = path.join(TMP_ROOT, profileId);
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmpPath = path.join(tmpDir, `${hash}_${path.posix.basename(remotePath)}`);
      await runOnSession(profileId, (s) => s.adapter.download(remotePath, tmpPath));
      if (files?.allow) files.allow(tmpPath);
      if (editWatchers.has(tmpPath)) await closeEdit(tmpPath);
      const watcher = fs.watch(tmpPath, () => {
        const entry = editWatchers.get(tmpPath);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => syncEdited(tmpPath), 400);
      });
      editWatchers.set(tmpPath, { profileId, remotePath, watcher, timer: null });
      return { ok: true, tmpPath, remotePath };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('remote:syncEdited', (_e, tmpPath) => syncEdited(tmpPath));
  ipcMain.handle('remote:closeEdit', (_e, tmpPath) => closeEdit(tmpPath));

  ipcMain.handle('remote:openSshTerminal', (_e, profileId, remoteCwd) => {
    const p = getProfile(profileId);
    if (!p || p.protocol !== 'sftp') return { ok: false, error: 'SSH terminal is only available for SFTP profiles' };
    if (onOpenSshTerminal) onOpenSshTerminal(p, remoteCwd || p.remoteRoot || '');
    return { ok: true };
  });

  return { disposeAll: () => disconnectAll('quit') };
}

module.exports = { registerRemoteIpc };
