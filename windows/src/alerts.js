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
  captcha: { badge: 'CAPTCHA', title: 'Bot Doğrulaması Bekleniyor', defaultApp: 'browser' },
  '2fa': { badge: '2FA / OTP', title: 'Doğrulama Kodu Gerekli', defaultApp: 'browser' },
  login: { badge: 'GİRİŞ', title: 'Elle Giriş / Oturum Bekleniyor', defaultApp: 'browser' },
  password: { badge: 'ŞİFRE', title: 'Şifre / Parola Girişi Bekleniyor', defaultApp: 'browser' },
  approval: { badge: 'ONAY', title: 'Kullanıcı Onayı Bekleniyor', defaultApp: 'browser' },
  browser: { badge: 'TARAYICI', title: 'Tarayıcıda Müdahale Gerekli', defaultApp: 'browser' },
  action: { badge: 'MÜDAHALE', title: 'Elle Müdahale Gerekli', defaultApp: '' },
};

const ALL_BROWSER_PROCS = ['chrome', 'msedge', 'brave', 'firefox', 'opera', 'vivaldi', 'Arc', 'zen', 'chromium', 'comet'];

const APP_PROC_MAP = {
  chrome: ['chrome'],
  edge: ['msedge'],
  msedge: ['msedge'],
  brave: ['brave'],
  firefox: ['firefox'],
  opera: ['opera'],
  operagx: ['opera'],
  vivaldi: ['vivaldi'],
  arc: ['Arc'],
  zen: ['zen'],
  chromium: ['chromium'],
  comet: ['comet'],
  browser: ALL_BROWSER_PROCS,
};

const CAPTCHA_RE = /\b(captcha|recaptcha|hcaptcha|turnstile|arkose|datadome|verify\s+you\s+are\s+human|human\s+verification|anti-?bot|bot\s+do[gğ]rulama|robot\s+olmad[ıi][gğ][ıi]n[ıi]z|cloudflare\s+(challenge|verify|check|turnstile))\b/i;
const TWOFA_RE = /\b(2fa|two-?factor|otp\s+code|sms\s+kodu|do[gğ]rulama\s+kodu|authenticator|security\s+code|mfa)\b/i;
const PASSWORD_RE = /\b(password|parola|[sş]ifre(\s+gir|\s+giri[sş]i|\s+bekliyor|\s+gerekli)?|manual\s+login|elle\s+giri[sş]|taray[ıi]c[ıi]da\s+giri[sş]|sign\s*in\s+manually|log\s*in\s+manually|session\s+expired|oturum\s+s[üu]resi)\b/i;
const APPROVAL_RE = /\b(oauth\s+consent|izin\s+onay[ıi]|elle\s+onay|manuel\s+onay|onay\s+bekliyor|confirm\s+in\s+browser|approve\s+in\s+browser|grant\s+permission|consent\s+screen|payment\s+confirm|[öo]deme\s+onay[ıi]|3d\s*secure)\b/i;
const ACTION_CUE_RE = /\b(please|complete|solve|enter|confirm|approve|manual|blocked|waiting|cannot\s+bypass|gated|interven|your\s+turn|l[üu]tfen|elle|ç[öo]z|ge[çc]|gir|tamamla|m[üu]dahale|bekliyor|tak[ıi]ld[ıi]|onayla|taray[ıi]c[ıi]|chrome|edge|brave|firefox|opera|vivaldi|browser)\b/i;

function normType(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'captcha' || s === 'bot' || s === 'cloudflare') return 'captcha';
  if (s === '2fa' || s === 'otp' || s === 'mfa') return '2fa';
  if (s === 'password' || s === 'pass' || s === 'sifre' || s === 'şifre' || s === 'parola') return 'password';
  if (s === 'approval' || s === 'approve' || s === 'confirm' || s === 'onay' || s === 'oauth' || s === 'consent' || s === 'payment') return 'approval';
  if (s === 'login' || s === 'auth' || s === 'signin' || s === 'giris' || s === 'giriş') return 'login';
  if (s === 'browser' || s === 'chrome' || s === 'edge' || s === 'brave' || s === 'firefox' || s === 'opera' || s === 'vivaldi' || s === 'arc' || s === 'web') return 'browser';
  return 'action';
}

function detectBrowserFromText(text) {
  const s = String(text || '').toLowerCase();
  if (/\b(msedge|microsoft\s+edge|edge)\b/.test(s)) return 'edge';
  if (/\bbrave\b/.test(s)) return 'brave';
  if (/\bfirefox\b/.test(s)) return 'firefox';
  if (/\bopera(\s*gx)?\b/.test(s)) return 'opera';
  if (/\bvivaldi\b/.test(s)) return 'vivaldi';
  if (/\bzen\s*browser\b/.test(s)) return 'zen';
  if (/\bcomet\b/.test(s)) return 'comet';
  if (/\bchrome\b/.test(s)) return 'chrome';
  return 'browser';
}

function extractUrlFromText(text) {
  const m = /https?:\/\/[^\s"'<>)\]]+/i.exec(String(text || ''));
  return m ? m[0].replace(/[.,;:!?]+$/, '') : '';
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

function buildTabTokens({ url, tabTitle, title, message, type }) {
  const strong = [];
  const medium = [];
  const weak = [];
  const pushClean = (arr, v) => {
    const t = String(v || '').trim().toLowerCase();
    if (t.length >= 2 && !arr.includes(t)) arr.push(t);
  };
  if (tabTitle) pushClean(strong, tabTitle);
  if (url) {
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./i, '').toLowerCase();
      pushClean(strong, host);
      const parts = host.split('.').filter((p) => p.length >= 3 && !['com', 'net', 'org', 'gov', 'edu', 'app', 'dev', 'www', 'tr', 'co'].includes(p));
      for (const p of parts) pushClean(medium, p);
    } catch {}
  }
  const msgDomains = String(message || '').match(/\b[a-z0-9-]{3,}\.(?:com|net|org|io|dev|app|gov|edu|tr|co)\b/gi) || [];
  for (const d of msgDomains) {
    const clean = d.toLowerCase();
    pushClean(medium, clean);
    pushClean(medium, clean.split('.')[0]);
  }
  if (type === 'captcha') {
    for (const k of ['just a moment', 'cloudflare', 'captcha', 'verify', 'human', 'robot', 'doğrulama', 'attention required']) pushClean(weak, k);
  } else if (type === 'login' || type === 'password') {
    for (const k of ['sign in', 'log in', 'login', 'giriş', 'şifre', 'password', 'oturum', 'hesap']) pushClean(weak, k);
  } else if (type === '2fa') {
    for (const k of ['verify', '2fa', 'otp', 'doğrulama', 'code', 'security', 'kod']) pushClean(weak, k);
  } else if (type === 'approval') {
    for (const k of ['authorize', 'consent', 'approve', 'confirm', 'onay', 'izin', 'oauth', '3d secure', 'ödeme']) pushClean(weak, k);
  } else {
    for (const k of ['verify', 'captcha', 'cloudflare', 'login', 'giriş', 'onay', 'doğrulama']) pushClean(weak, k);
  }
  return { strong, medium, weak };
}

function tryActivateCdpTab({ url, tabTitle, title, message, type }) {
  const tokens = buildTabTokens({ url, tabTitle, title, message, type });
  const ports = [9222, 9223, 9224];
  const fetchJson = (port, reqPath) => new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: reqPath, timeout: 300 }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 512 * 1024) req.destroy(); });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
  const scoreTarget = (t) => {
    if (!t || t.type !== 'page' || !t.id) return 0;
    const tUrl = String(t.url || '').toLowerCase();
    const tTitle = String(t.title || '').toLowerCase();
    let score = 0;
    if (url && tUrl === String(url).toLowerCase()) score += 200;
    else if (url && tUrl.startsWith(String(url).toLowerCase().split('?')[0])) score += 150;
    for (const k of tokens.strong) if (tTitle.includes(k) || tUrl.includes(k)) score += 90;
    for (const k of tokens.medium) if (tTitle.includes(k) || tUrl.includes(k)) score += 50;
    for (const k of tokens.weak) if (tTitle.includes(k) || tUrl.includes(k)) score += 20;
    return score;
  };
  return Promise.all(ports.map(async (port) => {
    const list = await fetchJson(port, '/json/list');
    if (!Array.isArray(list)) return null;
    let best = null;
    let bestScore = 0;
    for (const t of list) {
      const s = scoreTarget(t);
      if (s > bestScore) { bestScore = s; best = t; }
    }
    if (best && bestScore >= 20) {
      await fetchJson(port, `/json/activate/${encodeURIComponent(best.id)}`);
      return { port, title: best.title || '', url: best.url || '' };
    }
    return null;
  })).then((res) => res.find(Boolean) || null).catch(() => null);
}

function focusExternalApp(appName, opts = {}) {
  if (process.platform !== 'win32') return false;
  const key = String(appName || '').trim().toLowerCase();
  const isBrowserKey = !key || Object.prototype.hasOwnProperty.call(APP_PROC_MAP, key);
  const names = APP_PROC_MAP[key] || (key && /^[a-z0-9._-]+$/i.test(key) ? [key] : ALL_BROWSER_PROCS);
  const tokens = buildTabTokens(opts);

  const runPsFocus = (extraStrong = '') => {
    const strongList = extraStrong ? [extraStrong.toLowerCase(), ...tokens.strong] : tokens.strong;
    const psArr = (list) => list.map((s) => `'${String(s).replace(/'/g, "''")}'`).join(',');
    const script = [
      'Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue',
      'Add-Type -AssemblyName UIAutomationTypes -ErrorAction SilentlyContinue',
      "Add-Type -Namespace FTermAlert -Name Win -MemberDefinition '",
      '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
      '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
      '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
      '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
      '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder sb, int max);',
      '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
      '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);',
      '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);\'',
      `$targets = @(${psArr(names)})`,
      `$strong = @(${psArr(strongList)})`,
      `$medium = @(${psArr(tokens.medium)})`,
      `$weak = @(${psArr(tokens.weak)})`,
      `$isBrowser = $${isBrowserKey ? 'true' : 'false'}`,
      'function Score-Text([string]$t) {',
      '  if (-not $t) { return 0 }',
      '  $l = $t.ToLowerInvariant(); $sc = 0',
      '  foreach ($k in $strong) { if ($k -and $l.Contains($k)) { $sc += 100 } }',
      '  foreach ($k in $medium) { if ($k -and $l.Contains($k)) { $sc += 55 } }',
      '  foreach ($k in $weak) { if ($k -and $l.Contains($k)) { $sc += 20 } }',
      '  return $sc',
      '}',
      'function Bring-Front([IntPtr]$h, [int]$pidVal) {',
      '  if ([FTermAlert.Win]::IsIconic($h)) { [void][FTermAlert.Win]::ShowWindowAsync($h, 9) }',
      '  if (-not [FTermAlert.Win]::SetForegroundWindow($h)) { [void](New-Object -ComObject WScript.Shell).AppActivate($pidVal) }',
      '}',
      '$pidSet = New-Object System.Collections.Generic.HashSet[int]',
      'foreach ($n in $targets) {',
      '  foreach ($p in (Get-Process -Name $n -ErrorAction SilentlyContinue)) { [void]$pidSet.Add([int]$p.Id) }',
      '}',
      'if ($pidSet.Count -eq 0) { exit 0 }',
      '$wins = New-Object System.Collections.ArrayList',
      '$cb = [FTermAlert.Win+EnumWindowsProc]{ param($h,$l)',
      '  if (-not [FTermAlert.Win]::IsWindowVisible($h)) { return $true }',
      '  $wpid = [uint32]0; [void][FTermAlert.Win]::GetWindowThreadProcessId($h, [ref]$wpid)',
      '  if ($pidSet.Contains([int]$wpid)) {',
      '    $sb = New-Object System.Text.StringBuilder 512',
      '    $len = [FTermAlert.Win]::GetWindowText($h, $sb, 512)',
      '    if ($len -gt 0) { [void]$wins.Add([pscustomobject]@{ H=$h; Pid=[int]$wpid; Title=$sb.ToString() }) }',
      '  }',
      '  return $true',
      '}',
      '[void][FTermAlert.Win]::EnumWindows($cb, [IntPtr]::Zero)',
      'if ($wins.Count -eq 0) { exit 0 }',
      '$bestWin = $wins[0]; $bestTab = $null; $bestScore = 0',
      'foreach ($w in $wins) {',
      '  $ws = Score-Text $w.Title',
      '  if ($ws -gt $bestScore) { $bestScore = $ws; $bestWin = $w; $bestTab = $null }',
      '  if ($isBrowser -and ($strong.Count -gt 0 -or $medium.Count -gt 0 -or $weak.Count -gt 0)) {',
      '    try {',
      '      $root = [System.Windows.Automation.AutomationElement]::FromHandle($w.H)',
      '      if ($root) {',
      '        $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)',
      '        $tabs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)',
      '        for ($i = 0; $i -lt $tabs.Count; $i++) {',
      '          $tab = $tabs.Item($i)',
      '          $ts = Score-Text $tab.Current.Name',
      '          if ($ts -gt $bestScore) { $bestScore = $ts; $bestWin = $w; $bestTab = $tab }',
      '        }',
      '      }',
      '    } catch {}',
      '  }',
      '}',
      'Bring-Front $bestWin.H $bestWin.Pid',
      'if ($bestTab) {',
      '  try {',
      '    $sel = $null',
      '    if ($bestTab.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sel)) { $sel.Select() }',
      '    else {',
      '      $inv = $null',
      '      if ($bestTab.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv)) { $inv.Invoke() }',
      '    }',
      '  } catch {}',
      '}',
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 10000 }, () => {});
  };

  if (isBrowserKey) {
    tryActivateCdpTab(opts).then((cdpHit) => {
      runPsFocus(cdpHit && cdpHit.title ? cdpHit.title : '');
    });
  } else {
    runPsFocus('');
  }
  return true;
}

function installHelperScripts() {
  try {
    fs.mkdirSync(ORBITERM_DIR, { recursive: true });
    const ps1 = [
      'param(',
      '  [string]$Type = "action",',
      '  [string]$App = "browser",',
      '  [string]$Title = "",',
      '  [string]$Msg = "Elle müdahale bekleniyor",',
      '  [string]$Url = "",',
      '  [string]$TabTitle = "",',
      '  [string]$SessionId = "",',
      '  [string]$Chat = ""',
      ')',
      '$ErrorActionPreference = "SilentlyContinue"',
      '$dir = Join-Path $env:USERPROFILE ".orbiterm"',
      '$epFile = Join-Path $dir "alert-endpoint.json"',
      '$dropFile = Join-Path $dir "human-alerts.jsonl"',
      '$payload = @{',
      '  type = $Type; app = $App; title = $Title; message = $Msg;',
      '  url = $Url; tabTitle = $TabTitle; sessionId = $SessionId; chat = $Chat; ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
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
    const rawUrl = typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url.trim()) ? raw.url.trim() : extractUrlFromText(message);
    const url = rawUrl;
    const tabTitle = clip(raw.tabTitle || raw.tab || '', 96);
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
      tabTitle,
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

    // Notification comes ONLY from F-Term's floating banner (+ chime + taskbar flash); no Windows toast overlap.
    try { flashDashboard && flashDashboard(); } catch {}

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
      const sent = writeToChat && writeToChat(alert.sessionId, alert.tabId, 'Çözdüm, devam edebilirsin.', alert.chat);
      if (!sent && focusChat) focusChat(alert.sessionId, alert.tabId);
    }
    return true;
  }

  function focusTarget(id) {
    const alert = active.get(id);
    if (!alert) return false;
    if (alert.app || alert.url || alert.tabTitle) {
      if (alert.app === 'url' && alert.url && openExternal) {
        openExternal(alert.url);
        return true;
      }
      focusExternalApp(alert.app || 'browser', {
        url: alert.url,
        tabTitle: alert.tabTitle,
        title: alert.title,
        message: alert.message,
        type: alert.type,
      });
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
    pollTimer = setInterval(processDropbox, watcher ? 10_000 : 2500);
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
          server.on('error', () => {});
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
    let dismissedAny = false;
    for (const s of liveList) {
      if (!s || !s.sessionId) continue;
      const key = s.convId || s.sessionId;
      present.add(key);
      // If a session with an open alert is already busy/working again, dismiss it automatically.
      if (s.status === 'busy' || s.status === 'working' || s.status === 'running') {
        const nowMs = Date.now();
        for (const [aid, al] of active) {
          const sameSession = al.sessionId === key || al.sessionId === s.sessionId || (s.tab && al.tabId === s.tab) || (al.chat && s.title && al.chat.toLowerCase() === String(s.title).toLowerCase());
          if (sameSession && (al.source === 'auto' || nowMs - (al.createdAt || 0) > 4000)) {
            active.delete(aid);
            dismissedAny = true;
          }
        }
        continue;
      }
      const text = [s.waitingFor || '', s.actionLabel || '', s.lastReply || '', s.summary || ''].filter(Boolean).join(' · ').trim();
      if (!text) continue;
      const prev = autoSeen.get(key);
      autoSeen.set(key, text);
      if (!primed || prev === text) continue;
      if (s.status !== 'waiting' && s.status !== 'idle') continue;
      // Only fire auto alerts for fresh events (avoid firing 2 minutes late on stale replies).
      const ts = Number(s.actionSince || s.statusSince || s.lastAt || s.updatedAt || s.ts || 0);
      if (!s.waitingFor && ts > 0 && Date.now() - ts > 30_000) continue;

      const isCaptcha = CAPTCHA_RE.test(text);
      const isTwoFa = TWOFA_RE.test(text);
      const isPassword = PASSWORD_RE.test(text);
      const isApproval = APPROVAL_RE.test(text);
      if (!isCaptcha && !isTwoFa && !isPassword && !isApproval) continue;
      if (!s.waitingFor && !ACTION_CUE_RE.test(text)) continue;

      const type = isCaptcha
        ? 'captcha'
        : isTwoFa
          ? '2fa'
          : isApproval
            ? 'approval'
            : (/[sş]ifre|password|parola/i.test(text) ? 'password' : 'login');
      const appHint = detectBrowserFromText(text);
      raise({
        type,
        app: appHint,
        url: extractUrlFromText(text),
        message: clip(text, 200),
        sessionId: key,
        tabId: s.tab || null,
        chat: clip(s.title || s.name || path.basename(s.cwd || ''), 50),
        source: 'auto',
      });
    }
    for (const k of autoSeen.keys()) if (!present.has(k)) autoSeen.delete(k);
    if (dismissedAny) syncWindow(false);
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
