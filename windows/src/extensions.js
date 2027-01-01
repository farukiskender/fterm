'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { ipcMain, app } = require('electron');

const DEFAULT_BUILTINS = {
  htmlPreview: true,
  codeRunner: true,
  wordWrap: true,
  minimap: false,
};

function extRoot() {
  return path.join(app.getPath('userData'), 'extensions');
}

function storeFile() {
  return path.join(extRoot(), 'installed.json');
}

async function readStore() {
  try {
    const raw = await fsp.readFile(storeFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      installed: Array.isArray(parsed.installed) ? parsed.installed : [],
      builtins: { ...DEFAULT_BUILTINS, ...(parsed.builtins && typeof parsed.builtins === 'object' ? parsed.builtins : {}) },
    };
  } catch {
    return { installed: [], builtins: { ...DEFAULT_BUILTINS } };
  }
}

async function writeStore(data) {
  await fsp.mkdir(extRoot(), { recursive: true });
  const tmp = `${storeFile()}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmp, storeFile());
}

function mapOpenVsxItem(e) {
  const ns = String(e.namespace || '').trim();
  const name = String(e.name || '').trim();
  const id = `${ns}.${name}`;
  return {
    id,
    namespace: ns,
    name,
    displayName: e.displayName || name,
    description: e.description || '',
    version: e.version || '',
    downloads: Number(e.downloadCount) || 0,
    rating: Number(e.averageRating) || 0,
    iconUrl: (e.files && e.files.icon) || '',
    downloadUrl: (e.files && e.files.download) || '',
    url: `https://open-vsx.org/extension/${encodeURIComponent(ns)}/${encodeURIComponent(name)}`,
  };
}

async function searchOpenVsx(query, size = 24) {
  const q = String(query || '').trim();
  const params = new URLSearchParams({ size: String(Math.min(40, Math.max(1, size))) });
  if (q) params.set('query', q);
  else params.set('sortBy', 'downloadCount');
  const url = `https://open-vsx.org/api/-/search?${params.toString()}`;
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`Open VSX HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data.extensions) ? data.extensions : [];
  return list.map(mapOpenVsxItem);
}

function extractZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      execFile('tar.exe', ['-xf', zipPath, '-C', destDir], { windowsHide: true, timeout: 60000 }, (err) => {
        if (!err) return resolve();
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
          { windowsHide: true, timeout: 60000 },
          (err2) => (err2 ? reject(err2) : resolve()),
        );
      });
    } else {
      execFile('unzip', ['-oq', zipPath, '-d', destDir], { timeout: 60000 }, (err) => (err ? reject(err) : resolve()));
    }
  });
}

async function installExtension(item) {
  if (!item || !item.namespace || !item.name) throw new Error('Invalid extension metadata.');
  const id = `${item.namespace}.${item.name}`;
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
  let downloadUrl = item.downloadUrl;
  let version = item.version || '';
  let displayName = item.displayName || item.name;
  let description = item.description || '';
  let iconUrl = item.iconUrl || '';

  if (!downloadUrl) {
    const metaUrl = `https://open-vsx.org/api/${encodeURIComponent(item.namespace)}/${encodeURIComponent(item.name)}`;
    const r = await fetch(metaUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error(`Metadata fetch failed (${r.status})`);
    const m = await r.json();
    downloadUrl = m.files && m.files.download;
    version = m.version || version;
    displayName = m.displayName || displayName;
    description = m.description || description;
    iconUrl = (m.files && m.files.icon) || iconUrl;
  }
  if (!downloadUrl) throw new Error('No .vsix download URL available for this extension.');

  const res = await fetch(downloadUrl, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());

  const tmpZip = path.join(os.tmpdir(), `fterm-ext-${safeId}-${Date.now()}.zip`);
  const destDir = path.join(extRoot(), safeId);
  await fsp.mkdir(extRoot(), { recursive: true });
  await fsp.writeFile(tmpZip, buf);
  try {
    await fsp.rm(destDir, { recursive: true, force: true });
    await fsp.mkdir(destDir, { recursive: true });
    await extractZip(tmpZip, destDir);
  } finally {
    await fsp.rm(tmpZip, { force: true }).catch(() => {});
  }

  let contributes = { languages: [], grammars: [], themes: [], snippets: [] };
  try {
    const pkgRaw = await fsp.readFile(path.join(destDir, 'extension', 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw);
    const c = pkg.contributes || {};
    contributes = {
      languages: Array.isArray(c.languages) ? c.languages.map((l) => l.id).filter(Boolean) : [],
      grammars: Array.isArray(c.grammars) ? c.grammars.map((g) => g.scopeName).filter(Boolean) : [],
      themes: Array.isArray(c.themes) ? c.themes.map((t) => t.label || t.id).filter(Boolean) : [],
      snippets: Array.isArray(c.snippets) ? c.snippets.map((s) => s.language).filter(Boolean) : [],
    };
  } catch {}

  const store = await readStore();
  const entry = {
    id,
    namespace: item.namespace,
    name: item.name,
    displayName,
    description,
    version,
    iconUrl,
    downloads: Number(item.downloads) || 0,
    installedAt: Date.now(),
    dir: destDir,
    contributes,
  };
  store.installed = store.installed.filter((x) => x.id !== id);
  store.installed.unshift(entry);
  await writeStore(store);
  return { ok: true, extension: entry, store };
}

async function uninstallExtension(id) {
  const store = await readStore();
  const found = store.installed.find((x) => x.id === id);
  if (found && found.dir) {
    await fsp.rm(found.dir, { recursive: true, force: true }).catch(() => {});
  }
  store.installed = store.installed.filter((x) => x.id !== id);
  await writeStore(store);
  return { ok: true, store };
}

function registerExtensionsIpc({ isDashSender } = {}) {
  const allow = (e) => !isDashSender || isDashSender(e);
  ipcMain.handle('ext:list', (e) => (allow(e) ? readStore() : { installed: [], builtins: { ...DEFAULT_BUILTINS } }));
  ipcMain.handle('ext:search', async (e, query) => {
    if (!allow(e)) return { ok: false, error: 'Forbidden', items: [] };
    try {
      const items = await searchOpenVsx(query, 24);
      return { ok: true, items };
    } catch (err) {
      return { ok: false, error: err.message || String(err), items: [] };
    }
  });
  ipcMain.handle('ext:install', async (e, item) => {
    if (!allow(e)) return { ok: false, error: 'Forbidden' };
    try {
      return await installExtension(item);
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('ext:uninstall', async (e, id) => {
    if (!allow(e)) return { ok: false, error: 'Forbidden' };
    try {
      return await uninstallExtension(id);
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('ext:toggleBuiltin', async (e, key, enabled) => {
    if (!allow(e)) return { ok: false, error: 'Forbidden' };
    const store = await readStore();
    if (Object.prototype.hasOwnProperty.call(DEFAULT_BUILTINS, key)) {
      store.builtins[key] = !!enabled;
      await writeStore(store);
    }
    return { ok: true, store };
  });
}

module.exports = { registerExtensionsIpc };
