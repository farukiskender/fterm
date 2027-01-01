'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { ipcMain, dialog } = require('electron');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.turbo', '__pycache__', 'bin', 'obj', '.vs']);

function registerVscIpc({ getDash, isDashSender, files, onOpenFile, onOpenTerminal }) {
  const allow = (e) => !isDashSender || isDashSender(e);
  ipcMain.handle('vsc:pickFolder', async (e) => {
    if (!allow(e)) return { canceled: true };
    const res = await dialog.showOpenDialog(getDash() || undefined, {
      properties: ['openDirectory'],
      title: 'Open Folder in VSC Mode',
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return { canceled: true };
    return { ok: true, dir: res.filePaths[0] };
  });

  ipcMain.handle('vsc:listDir', async (e, dirPath) => {
    if (!allow(e)) return { ok: false, items: [] };
    if (!dirPath || typeof dirPath !== 'string') return { ok: false, items: [] };
    try {
      const entries = await fsp.readdir(dirPath, { withFileTypes: true });
      const dirs = [];
      const fileList = [];
      for (const ent of entries) {
        if (ent.name === '.' || ent.name === '..') continue;
        const full = path.join(dirPath, ent.name);
        if (ent.isDirectory()) {
          dirs.push({ name: ent.name, path: full, isDir: true, dim: SKIP_DIRS.has(ent.name) });
        } else if (ent.isFile()) {
          fileList.push({ name: ent.name, path: full, isDir: false });
        }
      }
      const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      dirs.sort(byName);
      fileList.sort(byName);
      return { ok: true, items: [...dirs, ...fileList] };
    } catch (err) {
      return { ok: false, error: err.message || String(err), items: [] };
    }
  });

  ipcMain.handle('vsc:createFile', async (e, dirPath, name) => {
    if (!allow(e)) return { ok: false, error: 'Forbidden' };
    if (!dirPath || !name) return { ok: false, error: 'Missing path or name' };
    const clean = path.basename(String(name).trim());
    if (!clean) return { ok: false, error: 'Invalid file name' };
    const full = path.join(dirPath, clean);
    try {
      await fsp.writeFile(full, '', { flag: 'wx' });
      files.allow(full);
      onOpenFile(full, 1, dirPath);
      return { ok: true, path: full };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('vsc:createFolder', async (e, dirPath, name) => {
    if (!allow(e)) return { ok: false, error: 'Forbidden' };
    if (!dirPath || !name) return { ok: false, error: 'Missing path or name' };
    const clean = path.basename(String(name).trim());
    if (!clean) return { ok: false, error: 'Invalid folder name' };
    const full = path.join(dirPath, clean);
    try {
      await fsp.mkdir(full, { recursive: true });
      return { ok: true, path: full };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('vsc:openFile', async (e, filePath, line, cwd) => {
    if (!allow(e)) return { ok: false };
    if (!filePath || typeof filePath !== 'string') return { ok: false };
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) return { ok: false, error: 'File not found' };
    files.allow(resolved);
    onOpenFile(resolved, Number.isInteger(line) ? line : null, cwd || path.dirname(resolved));
    return { ok: true, path: resolved };
  });

  ipcMain.handle('vsc:openTerminal', (e, cwd) => {
    if (!allow(e)) return { ok: false };
    onOpenTerminal(cwd);
    return { ok: true };
  });

  ipcMain.handle('vsc:search', async (e, rootDir, query) => {
    if (!allow(e)) return { ok: false, matches: [] };
    const q = String(query || '').trim();
    if (!rootDir || !q) return { ok: true, matches: [] };
    const lowQ = q.toLowerCase();
    const matches = [];
    const maxMatches = 120;
    const maxFiles = 1200;
    let scanned = 0;

    async function walk(dir) {
      if (matches.length >= maxMatches || scanned >= maxFiles) return;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (matches.length >= maxMatches || scanned >= maxFiles) return;
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
          await walk(path.join(dir, ent.name));
        } else if (ent.isFile()) {
          scanned++;
          const full = path.join(dir, ent.name);
          try {
            const st = await fsp.stat(full);
            if (st.size > 512 * 1024) continue;
            const buf = await fsp.readFile(full);
            if (buf.includes(0)) continue;
            const lines = buf.toString('utf8').split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(lowQ)) {
                matches.push({
                  file: full,
                  rel: path.relative(rootDir, full),
                  line: i + 1,
                  text: lines[i].trim().slice(0, 140),
                });
                if (matches.length >= maxMatches) break;
              }
            }
          } catch {}
        }
      }
    }

    await walk(rootDir);
    return { ok: true, matches };
  });
}

module.exports = { registerVscIpc };
