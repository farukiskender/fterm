'use strict';

// Out-of-chat Human Intervention Alert System (CAPTCHA / 2FA / Manual Browser Login / External Blockers).
// Dual trigger:
//   1. Explicit: local HTTP endpoint (127.0.0.1, bearer token in ~/.orbiterm/alert-endpoint.json)
//      + file dropbox (~/.orbiterm/human-alerts.jsonl) + helper script (~/.orbiterm/fterm-alert.ps1 / .cmd).
//   2. Automatic: high-precision scan of live AI sessions (engine.live()) for out-of-chat blockers
//      with deduplication and 5-minute cooldown.
// Presents a distinct crimson/amber always-on-top floating banner (pages/alert.html) with a unique chime,
// native Windows Notification, taskbar flash, "Focus Chrome/App" action, and "Solved -> Continue" button.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');

const ORBITERM_DIR = path.join(os.homedir(), '.orbiterm');
const ENDPOINT_FILE = path.join(ORBITERM_DIR, 'alert-endpoint.json');
const DROPBOX_FILE = path.join(ORBITERM_DIR, 'human-alerts.jsonl');
const HELPER_PS1 = path.join(ORBITERM_DIR, 'fterm-alert.ps1');
const HELPER_CMD = path.join(ORBITERM_DIR, 'fterm-alert.cmd');

const DEFAULT_PORT = 47921;
const MAX_ACTIVE = 4;
const COOLDOWN_MS = 5 * 60_000;

const TYPE_META = {
  captcha: { badge: 'CAPTCHA', title: 'Bot Doğrulaması Bekleniyor', defaultApp: 'chrome' },
  '2fa': { badge: '2FA / OTP', title: 'Doğrulama Kodu Gerekli', defaultApp: 'chrome' },
  login: { badge: 'LOGIN', title: 'Elle Giriş Bekleniyor', defaultApp: 'chrome' },
  browser: { badge: 'TARAYICI', title: 'Tarayıcıda Müdahale Gerekli', defaultApp: 'chrome' },
  action: { badge: 'MÜDAHALE', title: 'Dış Müdahale Gerekli', defaultApp: '' },
};

const APP_PROC_MAP = {
  chrome: ['chrome'],
  edge: ['msedge'],
  brave: ['brave'],
  firefox: ['firefox'],
  opera: ['opera'],
  vivaldi: ['vivaldi'],
  arc: ['Arc'],
  browser: ['chrome', 'msedge', 'brave', 'firefox'],
};

const CAPTCHA_RE = /\b(captcha|recaptcha|hcaptcha|turnstile|arkose|datadome|verify\s+you\s+are\s+human|human\s+verification|anti-?bot|bot\s+do[gğ]rulama|robot\s+olmad[ıi][gğ][ıi]n[ıi]z|cloudflare\s+(challenge|verify|check|turnstile))\b/i;
const TWOFA_RE = /\b(2fa|two-?factor|otp\s+code|sms\s+kodu|do[gğ]rulama\s+kodu|authenticator|manual\s+login|elle\s+giri[sş]|taray[ıi]c[ıi]da\s+giri[sş])\b/i;
const ACTION_CUE_RE = /\b(please|complete|solve|manual|blocked|waiting|cannot\s+bypass|gated|interven|your\s+turn|l[üu]tfen|elle|ç[öo]z|ge[çc]|tamamla|m[üu]dahale|bekliyor|tak[ıi]ld[ıi]|onayla|taray[ıi]c[ıi]|chrome|browser)\b/i;

function normType(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'captcha' || s === 'bot' || s === 'cloudflare') return 'captcha';
  if (s === '2fa' || s === 'otp' || s === 'mfa') return '2fa';
  if (s === 'login' || s === 'auth' || s === 'signin') return 'login';
  if (s === 'browser' || s === 'chrome' || s === 'web') return 'browser';
  return 'action';
}

function normApp(raw, type) {
  const s = String(raw || '').trim().toLowerCase();
  if (s) return s.replace(/\.exe$/i, '').slice(0, 32);
  return (TYPE_META[type] && TYPE_META[type].defaultApp) || '';
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function focusExternalApp(appName) {
  if (process.platform !== 'win32') return false;
  const key = String(appName || '').trim().toLowerCase();
  const names = APP_PROC_MAP[key] || (key && /^[a-z0-9._-]+$/i.test(key) ? [key] : ['chrome', 'msedge', 'brave', 'firefox']);
  const arr = names.map((n) => `'${n.replace(/'/g, "''")}'`).join(',');
  const script = [
    "Add-Type -Namespace FTermAlert -Name Win -MemberDefinition '",
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);',
    '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);\'',
    `$targets = @(${arr})`,
    'foreach ($n in $targets) {',
    '  $procs = Get-Process -Name $n -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }',
    '  foreach ($p in $procs) {',
    '    $h = $p.MainWindowHandle',
    '    if ([FTermAlert.Win]::IsIconic($h)) { [void][FTermAlert.Win]::ShowWindowAsync($h, 9) }',
    '    if (-not [FTermAlert.Win]::SetForegroundWindow($h)) { [void](New-Object -ComObject WScript.Shell).AppActivate([int]$p.Id) }',
    '    exit 0',
    '  }',
    '}',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 8000 }, () => {});
  return true;
}

function installHelperScripts() {
  try {
    fs.mkdirSync(ORBITERM_DIR, { recursive: true });
    const ps1 = [
      'param(',
      '  [string]$Type = "captcha",',
      '  [string]$App = "chrome",',
      '  [string]$Title = "",',
      '  [string]$Msg = "Elle müdahale bekleniyor",',
      '  [string]$Url = "",',
      '  [string]$SessionId = "",',
      '  [string]$Chat = ""',
      ')',
      '$ErrorActionPreference = "SilentlyContinue"',
      '$dir = Join-Path $env:USERPROFILE ".orbiterm"',
      '$epFile = Join-Path $dir "alert-endpoint.json"',
      '$dropFile = Join-Path $dir "human-alerts.jsonl"',
      '$payload = @{',
      '  type = $Type; app = $App; title = $Title; message = $Msg;',
      '  url = $Url; sessionId = $SessionId; chat = $Chat; ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
      '} | ConvertTo-Json -Compress',
      '$sent = $false',
      'if (Test-Path $epFile) {',
      '  try {',
      '    $ep = Get-Content -Raw $epFile | ConvertFrom-Json',
      '    if ($ep.port -and $ep.token) {',
      '      Invoke-RestMethod -Uri ("http://127.0.0.1:" + $ep.port + "/alert") -Method Post -Headers @{ Authorization = ("Bearer " + $ep.token) } -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 2 | Out-Null',
      '      $sent = $true',
      '    }',
      '  } catch {}',
      '}',
      'if (-not $sent) {',
      '  New-Item -ItemType Directory -Force -Path $dir | Out-Null',
      '  Add-Content -Path $dropFile -Value $payload -Encoding UTF8',
      '}',
    ].join('\r\n');
    fs.writeFileSync(HELPER_PS1, ps1, 'utf8');
    const cmd = `@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\\.orbiterm\\fterm-alert.ps1" %*\r\n`;
    fs.writeFileSync(HELPER_CMD, cmd, 'utf8');
  } catch (e) {
    console.error('alerts: helper install:', e.message);
  }
}

function createHumanAlerts({
  app,
  BrowserWindow,
  Notification,
  screen,
  ipcMain,
  settings,
  webPrefs,
  bootFor,
  openExternal,
  focusChat,
  writeToChat,
  flashDashboard,
  pagesDir,
}) {
  const active = new Map(); // id -> alert
  const recentKeys = new Map(); // fingerprint -> ts
  const autoSeen = new Map(); // sessionId -> lastCheckedText
  let primed = false;
  let win = null;
  let winReady = false;
  let server = null;
  let watcher = null;
  let pollTimer = null;
  let dropOffset = 0;
  let disposed = false;
  const token = crypto.randomBytes(24).toString('hex');

  const isAutoEnabled = () => settings.get('humanAlertAuto') !== false;
  const isSoundEnabled = () => settings.get('humanAlertSound') !== false;

  function ensureWindow() {
    if (disposed) return null;
    if (win && !win.isDestroyed()) return win;
    winReady = false;
    win = new BrowserWindow({
      width: 400,
      height: 160,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: webPrefs(),
    });
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch {}
    bootFor(win.webContents, { alertWin: true });
    win.webContents.once('did-finish-load', () => {
      winReady = true;
      syncWindow(false);
    });
    win.on('closed', () => {
      win = null;
      winReady = false;
    });
    win.loadFile(path.join(pagesDir, 'alert.html'));
    return win;
  }

  function positionWindow(height) {
    if (!win || win.isDestroyed()) return;
    const area = screen.getPrimaryDisplay().workArea;
    const w = 404;
    const h = Math.min(Math.max(120, Math.round(height || 160)), Math.max(220, area.height - 40));
    const x = area.x + area.width - w - 16;
    const y = area.y + area.height - h - 16;
    win.setBounds({ x, y, width: w, height: h });
  }

  function syncWindow(playChime = false) {
    const list = [...active.values()];
    if (!list.length) {
      if (win && !win.isDestroyed() && win.isVisible()) win.hide();
      return;
    }
    const w = ensureWindow();
    if (!w) return;
    if (winReady && !w.webContents.isDestroyed()) {
      w.webContents.send('alert:list', { items: list, chime: !!(playChime && isSoundEnabled()) });
      const estHeight = Math.min(620, list.length * 148 + 18);
      positionWindow(estHeight);
      if (!w.isVisible()) w.showInactive();
      try { w.setAlwaysOnTop(true, 'screen-saver'); } catch {}
    }
  }

  function raise(raw = {}) {
    if (disposed) return null;
    const type = normType(raw.type);
    const meta = TYPE_META[type] || TYPE_META.action;
    const appName = normApp(raw.app, type);
    const title = clip(raw.title || meta.title, 72);
    const message = clip(raw.message || raw.msg || 'Devam etmek için elle müdahale gerekiyor.', 220);
    const url = typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url.trim()) ? raw.url.trim() : '';
    const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : null;
    const tabId = typeof raw.tabId === 'string' && raw.tabId.trim() ? raw.tabId.trim() : null;
    const chat = clip(raw.chat || '', 60);
    const source = raw.source === 'auto' ? 'auto' : 'explicit';

    const fp = `${type}|${appName}|${sessionId || ''}|${message.toLowerCase().slice(0, 80)}`;
    const now = Date.now();
    if (!raw.force) {
      const prevAt = recentKeys.get(fp);
      if (prevAt && now - prevAt < COOLDOWN_MS) return null;
    }
    recentKeys.set(fp, now);
    if (recentKeys.size > 120) {
      for (const [k, ts] of recentKeys) if (now - ts > COOLDOWN_MS) recentKeys.delete(k);
    }

    const alert = {
      id: crypto.randomUUID(),
      type,
      badge: meta.badge,
      app: appName,
      title,
      message,
      url,
      sessionId,
      tabId,
      chat,
      source,
      createdAt: now,
    };

    if (active.size >= MAX_ACTIVE) {
      const oldestKey = active.keys().next().value;
      if (oldestKey) active.delete(oldestKey);
    }
    active.set(alert.id, alert);
    syncWindow(true);

    try { flashDashboard && flashDashboard(); } catch {}
    try {
      if (Notification && Notification.isSupported()) {
        const n = new Notification({
          title: `[${alert.badge}] ${alert.title}`,
          body: alert.chat ? `${alert.chat} · ${alert.message}` : alert.message,
          silent: true,
          urgency: 'critical',
        });
        n.on('click', () => {
          if (alert.app) focusExternalApp(alert.app);
          else if (alert.url && openExternal) openExternal(alert.url);
          else if (alert.sessionId && focusChat) focusChat(alert.sessionId, alert.tabId);
        });
        n.show();
      }
    } catch {}

    return alert;
  }

  function dismiss(id) {
    if (!id || !active.has(id)) return false;
    active.delete(id);
    syncWindow(false);
    return true;
  }

  function resolve(id, resume = false) {
    const alert = active.get(id);
    if (!alert) return false;
    active.delete(id);
    syncWindow(false);
    if (resume) {
      const sent = writeToChat && writeToChat(alert.sessionId, alert.tabId, 'Çözdüm, devam edebilirsin.\r');
      if (!sent && focusChat) focusChat(alert.sessionId, alert.tabId);
    }
    return true;
  }

  function focusTarget(id) {
    const alert = active.get(id);
    if (!alert) return false;
    if (alert.app) {
      focusExternalApp(alert.app);
      if (alert.url && openExternal && alert.app === 'url') openExternal(alert.url);
      return true;
    }
    if (alert.url && openExternal) {
      openExternal(alert.url);
      return true;
    }
    if (focusChat) focusChat(alert.sessionId, alert.tabId);
    return true;
  }

  function processDropbox() {
    try {
      if (!fs.existsSync(DROPBOX_FILE)) return;
      const st = fs.statSync(DROPBOX_FILE);
      if (st.size < dropOffset) dropOffset = 0;
      if (st.size === dropOffset) return;
      const len = Math.min(st.size - dropOffset, 65536);
      const fd = fs.openSync(DROPBOX_FILE, 'r');
      const buf = Buffer.alloc(len);
      try { fs.readSync(fd, buf, 0, len, dropOffset); } finally { fs.closeSync(fd); }
      dropOffset += len;
      const lines = buf.toString('utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj && obj.resolveId) dismiss(String(obj.resolveId));
          else if (obj && typeof obj === 'object') raise({ ...obj, source: 'explicit' });
        } catch {}
      }
      if (st.size > 256 * 1024) {
        try { fs.truncateSync(DROPBOX_FILE, 0); dropOffset = 0; } catch {}
      }
    } catch {}
  }

  function startDropboxWatcher() {
    try {
      fs.mkdirSync(ORBITERM_DIR, { recursive: true });
      if (fs.existsSync(DROPBOX_FILE)) {
        dropOffset = fs.statSync(DROPBOX_FILE).size;
      } else {
        fs.writeFileSync(DROPBOX_FILE, '', 'utf8');
        dropOffset = 0;
      }
      watcher = fs.watch(DROPBOX_FILE, () => processDropbox());
      watcher.on('error', () => {});
    } catch {}
    pollTimer = setInterval(processDropbox, 2500);
    if (pollTimer.unref) pollTimer.unref();
  }

  function startHttpServer() {
    const handler = (req, res) => {
      const sendJson = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && req.url === '/health') return sendJson(200, { ok: true, active: active.size });
      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${token}`) return sendJson(401, { ok: false, error: 'unauthorized' });
      if (req.method !== 'POST') return sendJson(405, { ok: false, error: 'method not allowed' });
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 32768) req.destroy();
      });
      req.on('end', () => {
        try {
          const body = raw ? JSON.parse(raw) : {};
          if (req.url === '/resolve') {
            const ok = dismiss(String(body.id || ''));
            return sendJson(200, { ok });
          }
          if (req.url === '/alert') {
            const a = raise({ ...body, source: 'explicit' });
            return sendJson(200, { ok: true, id: a ? a.id : null, deduplicated: !a });
          }
          return sendJson(404, { ok: false, error: 'not found' });
        } catch (e) {
          return sendJson(400, { ok: false, error: e.message });
        }
      });
    };

    const writeEndpoint = (port) => {
      try {
        fs.mkdirSync(ORBITERM_DIR, { recursive: true });
        fs.writeFileSync(ENDPOINT_FILE, JSON.stringify({ port, token, pid: process.pid }), { encoding: 'utf8', mode: 0o600 });
      } catch {}
    };

    server = http.createServer(handler);
    server.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        try {
          server = http.createServer(handler);
          server.listen(0, '127.0.0.1', () => writeEndpoint(server.address().port));
        } catch {}
      }
    });
    server.listen(DEFAULT_PORT, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && addr.port) writeEndpoint(addr.port);
    });
  }

  function checkLive(liveList) {
    if (!Array.isArray(liveList)) return;
    if (!isAutoEnabled()) {
      primed = true;
      return;
    }
    const present = new Set();
    for (const s of liveList) {
      if (!s || !s.sessionId) continue;
      const key = s.convId || s.sessionId;
      present.add(key);
      const text = [s.waitingFor || '', s.actionLabel || '', s.lastReply || '', s.summary || ''].filter(Boolean).join(' · ').trim();
      if (!text) continue;
      const prev = autoSeen.get(key);
      autoSeen.set(key, text);
      if (!primed || prev === text) continue;
      if (s.status !== 'waiting' && s.status !== 'idle') continue;

      const isCaptcha = CAPTCHA_RE.test(text);
      const isTwoFa = TWOFA_RE.test(text);
      if (!isCaptcha && !isTwoFa) continue;
      if (!s.waitingFor && !ACTION_CUE_RE.test(text)) continue;

      const type = isCaptcha ? 'captcha' : (/login|giri[sş]/i.test(text) ? 'login' : '2fa');
      const appHint = /edge/i.test(text) ? 'edge' : /brave/i.test(text) ? 'brave' : /firefox/i.test(text) ? 'firefox' : 'chrome';
      raise({
        type,
        app: appHint,
        message: clip(text, 200),
        sessionId: key,
        tabId: s.tab || null,
        chat: clip(s.title || s.name || path.basename(s.cwd || ''), 50),
        source: 'auto',
      });
    }
    for (const k of autoSeen.keys()) if (!present.has(k)) autoSeen.delete(k);
    primed = true;
  }

  // Register IPC handlers
  ipcMain.on('alert:action', (_e, msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'dismiss') dismiss(msg.id);
    else if (msg.type === 'resolve') resolve(msg.id, !!msg.resume);
    else if (msg.type === 'focus') focusTarget(msg.id);
    else if (msg.type === 'openChat') {
      const a = active.get(msg.id);
      if (a && focusChat) focusChat(a.sessionId, a.tabId);
    } else if (msg.type === 'resize' && Number.isFinite(msg.height)) {
      positionWindow(msg.height);
    }
  });
  ipcMain.handle('alerts:getPrefs', () => ({
    auto: isAutoEnabled(),
    sound: isSoundEnabled(),
    helperPath: HELPER_PS1,
  }));
  ipcMain.handle('alerts:setPrefs', (_e, prefs) => {
    const p = prefs && typeof prefs === 'object' ? prefs : {};
    if (typeof p.auto === 'boolean') settings.set('humanAlertAuto', p.auto);
    if (typeof p.sound === 'boolean') settings.set('humanAlertSound', p.sound);
    return { ok: true, auto: isAutoEnabled(), sound: isSoundEnabled() };
  });
  ipcMain.handle('alerts:test', () => {
    const a = raise({
      type: 'captcha',
      app: 'chrome',
      title: 'Test · Bot Doğrulaması (CAPTCHA)',
      message: 'Chrome penceresinde Cloudflare / CAPTCHA doğrulaması bekleniyor. Çözdükten sonra devam edebilirsin.',
      chat: 'F-Term Test',
      force: true,
    });
    return { ok: !!a, id: a ? a.id : null };
  });

  installHelperScripts();
  startDropboxWatcher();
  startHttpServer();

  return {
    raise,
    dismiss,
    resolve,
    checkLive,
    stop() {
      disposed = true;
      clearInterval(pollTimer);
      pollTimer = null;
      try { watcher && watcher.close(); } catch {}
      watcher = null;
      try { server && server.close(); } catch {}
      server = null;
      try { if (fs.existsSync(ENDPOINT_FILE)) fs.unlinkSync(ENDPOINT_FILE); } catch {}
      if (win && !win.isDestroyed()) {
        try { win.destroy(); } catch {}
      }
      win = null;
    },
  };
}

module.exports = { createHumanAlerts };
