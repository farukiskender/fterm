'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { powerMonitor } = require('electron');

const PS_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class Win32Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
}
"@ -ErrorAction SilentlyContinue
$hwnd = [Win32Fg]::GetForegroundWindow()
if ($hwnd -eq [IntPtr]::Zero) { '{}' ; exit }
$pidOut = [uint32]0
[void][Win32Fg]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
$sb = New-Object System.Text.StringBuilder 256
[void][Win32Fg]::GetWindowText($hwnd, $sb, 256)
$procName = ''
if ($pidOut -gt 0) {
  try { $procName = (Get-Process -Id $pidOut -ErrorAction Stop).ProcessName } catch {}
}
@{ processName = $procName; windowTitle = $sb.ToString() } | ConvertTo-Json -Compress
`.trim();

function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function emptyDay(date) {
  return {
    date,
    inAppSec: 0,
    terminalOpenSec: 0,
    aiActiveSec: 0,
    outAppSec: 0,
    afkSec: 0,
    workspaces: {},
    apps: {},
    hourly: Array(24).fill(0),
  };
}

const PRODUCTIVE_RE = /^(code|antigravity|windowsterminal|powershell|cmd|youtube studio|cursor|webstorm|idea64|devenv)$/i;
const BREAK_RE = /^(youtube|twitter|instagram|tiktok|reddit|twitch|discord|netflix|spotify|facebook|steam|epicgameslauncher|riotclient|valorant|leagueoflegends|cs2|dota2|minecraft|roblox|fortnite|gta5|overwatch|r5apex|eldenring|cyberpunk2077|witcher3|javaw)$/i;

function calcProductivity(dayData) {
  let productiveSec = Number(dayData.inAppSec) || 0;
  let breakSec = 0;
  for (const [name, sec] of Object.entries(dayData.apps || {})) {
    const base = name.split(' (')[0].trim();
    if (PRODUCTIVE_RE.test(base)) productiveSec += Number(sec) || 0;
    else if (BREAK_RE.test(base)) breakSec += Number(sec) || 0;
  }
  const total = productiveSec + breakSec;
  const productivityPct = total > 0 ? Math.round((productiveSec / total) * 100) : (productiveSec > 0 ? 100 : 0);
  return { productiveSec, breakSec, productivityPct };
}

function createTracker({
  userDataDir,
  getFocusedWorkspace,
  getFocusedChatId,
  getWorkspaceDirs,
  isAppFocused,
  isAiActive,
  getForegroundProcess,
  idleThresholdSec = 60,
  pollMs = 10000,
}) {
  const trackerDir = path.join(userDataDir, 'tracker');
  const logsDir = path.join(trackerDir, 'logs');
  const projectsPath = path.join(trackerDir, 'projects.json');
  const stepSec = Math.max(1, Math.round(pollMs / 1000));
  let currentDate = localDateStr();
  let currentData = loadDay(currentDate);
  let projectsData = loadProjects();
  let dirty = false;
  let projectsDirty = false;
  let psRunning = false;
  let stopped = false;
  let activeSeg = null; // { ts, kind, target, project, durSec }

  function ensureDir() {
    if (!fs.existsSync(trackerDir)) {
      fs.mkdirSync(trackerDir, { recursive: true });
    }
  }

  function dayPath(dateStr) {
    return path.join(trackerDir, `${dateStr}.json`);
  }

  const dayCache = new Map();
  function loadDay(dateStr) {
    if (dateStr !== currentDate && dayCache.has(dateStr)) return dayCache.get(dateStr);
    try {
      const p = dayPath(dateStr);
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        const hourly = Array.isArray(parsed.hourly) && parsed.hourly.length === 24
          ? parsed.hourly.map((n) => Number(n) || 0)
          : Array(24).fill(0);
        const out = {
          date: dateStr,
          inAppSec: Number(parsed.inAppSec) || 0,
          terminalOpenSec: Number(parsed.terminalOpenSec) || 0,
          aiActiveSec: Number(parsed.aiActiveSec) || 0,
          outAppSec: Number(parsed.outAppSec) || 0,
          afkSec: Number(parsed.afkSec) || 0,
          workspaces: parsed.workspaces && typeof parsed.workspaces === 'object' ? parsed.workspaces : {},
          apps: parsed.apps && typeof parsed.apps === 'object' ? parsed.apps : {},
          hourly,
        };
        if (dateStr !== currentDate) dayCache.set(dateStr, out);
        return out;
      }
    } catch {
      // ignore corrupt file
    }
    const empty = emptyDay(dateStr);
    if (dateStr !== currentDate) dayCache.set(dateStr, empty);
    return empty;
  }

  function loadProjects() {
    try {
      if (fs.existsSync(projectsPath)) {
        const parsed = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
        return {
          projects: Array.isArray(parsed.projects) ? parsed.projects : ['CepteFit', 'fterm'],
          chatProject: parsed.chatProject && typeof parsed.chatProject === 'object' ? parsed.chatProject : {},
          projectStats: parsed.projectStats && typeof parsed.projectStats === 'object' ? parsed.projectStats : {},
        };
      }
    } catch {
      // ignore corrupt file
    }
    return { projects: ['CepteFit', 'fterm'], chatProject: {}, projectStats: {} };
  }

  function atomicWriteJson(filePath, obj) {
    ensureDir();
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  let writeChain = Promise.resolve();
  function atomicWriteJsonAsync(filePath, obj) {
    const payload = JSON.stringify(obj, null, 2);
    writeChain = writeChain.then(async () => {
      try {
        await fsp.mkdir(trackerDir, { recursive: true });
        const tmp = `${filePath}.${process.pid}.tmp`;
        await fsp.writeFile(tmp, payload, 'utf8');
        await fsp.rename(tmp, filePath);
      } catch {}
    });
  }

  function saveProjectsFile(sync = false) {
    try {
      if (sync) atomicWriteJson(projectsPath, projectsData);
      else atomicWriteJsonAsync(projectsPath, projectsData);
      projectsDirty = false;
    } catch {
      // ignore write errors
    }
  }

  function flush(sync = false) {
    if (dirty) {
      try {
        if (sync) atomicWriteJson(dayPath(currentDate), currentData);
        else atomicWriteJsonAsync(dayPath(currentDate), currentData);
        dirty = false;
      } catch {
        // ignore write errors
      }
    }
    if (projectsDirty) saveProjectsFile(sync);
  }

  function flushLogSegment(sync = false) {
    if (!activeSeg || activeSeg.durSec <= 0) return;
    const line = JSON.stringify(activeSeg) + '\n';
    const logFile = path.join(logsDir, `${currentDate}.jsonl`);
    activeSeg = null;
    if (sync) {
      try {
        if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
        fs.appendFileSync(logFile, line, 'utf8');
      } catch {}
    } else {
      fsp.mkdir(logsDir, { recursive: true })
        .then(() => fsp.appendFile(logFile, line, 'utf8'))
        .catch(() => {});
    }
  }

  function recordSegment(kind, target, project) {
    if (
      activeSeg &&
      activeSeg.kind === kind &&
      activeSeg.target === target &&
      activeSeg.project === (project || null)
    ) {
      activeSeg.durSec += stepSec;
      return;
    }
    flushLogSegment();
    activeSeg = {
      ts: new Date().toISOString(),
      kind,
      target,
      project: project || null,
      durSec: stepSec,
    };
  }

  function rolloverIfNeeded() {
    const today = localDateStr();
    if (today !== currentDate) {
      flushLogSegment();
      flush();
      currentDate = today;
      currentData = loadDay(currentDate);
      dirty = false;
    }
  }

  function tick() {
    if (stopped) return;
    rolloverIfNeeded();

    let idleSec = 0;
    try {
      idleSec = powerMonitor.getSystemIdleTime();
    } catch {
      idleSec = 0;
    }

    if (idleSec >= idleThresholdSec) {
      currentData.afkSec += stepSec;
      recordSegment('afk', 'idle', null);
      dirty = true;
      return;
    }

    const hr = new Date().getHours();
    const focused = typeof isAppFocused === 'function' ? !!isAppFocused() : false;
    const aiActive = typeof isAiActive === 'function' ? !!isAiActive() : false;
    if (focused) {
      currentData.inAppSec += stepSec;
      if (aiActive) currentData.aiActiveSec += stepSec;
      else currentData.terminalOpenSec += stepSec;
      currentData.hourly[hr] = (currentData.hourly[hr] || 0) + stepSec;
      const wsKey = (typeof getFocusedWorkspace === 'function' ? getFocusedWorkspace() : null) || 'dashboard';
      currentData.workspaces[wsKey] = (currentData.workspaces[wsKey] || 0) + stepSec;
      const chatId = typeof getFocusedChatId === 'function' ? getFocusedChatId() : null;
      const proj = chatId ? projectsData.chatProject[chatId] : null;
      if (proj) {
        if (!projectsData.projectStats[proj]) projectsData.projectStats[proj] = { sec: 0, tokens: 0, models: {} };
        projectsData.projectStats[proj].sec += stepSec;
        projectsDirty = true;
      }
      recordSegment(aiActive ? 'ai_active' : 'terminal_open', wsKey, proj || null);
      dirty = true;
      return;
    }

    if (process.platform !== 'win32') {
      currentData.outAppSec += stepSec;
      if (aiActive) currentData.aiActiveSec += stepSec;
      currentData.hourly[hr] = (currentData.hourly[hr] || 0) + stepSec;
      currentData.apps.other = (currentData.apps.other || 0) + stepSec;
      recordSegment('external_app', 'other', null);
      dirty = true;
      return;
    }

    if (psRunning) return;
    psRunning = true;
    const recordOutApp = (procName) => {
      psRunning = false;
      if (stopped) return;
      rolloverIfNeeded();
      const name = procName || 'unknown';
      const hrNow = new Date().getHours();
      currentData.outAppSec += stepSec;
      if (aiActive) currentData.aiActiveSec += stepSec;
      currentData.hourly[hrNow] = (currentData.hourly[hrNow] || 0) + stepSec;
      currentData.apps[name] = (currentData.apps[name] || 0) + stepSec;
      recordSegment('external_app', name, null);
      dirty = true;
    };
    if (typeof getForegroundProcess === 'function') {
      Promise.resolve(getForegroundProcess())
        .then((name) => recordOutApp(name ? String(name) : 'unknown'))
        .catch(() => recordOutApp('unknown'));
      return;
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
      { timeout: Math.max(2000, pollMs - 500), windowsHide: true },
      (err, stdout) => {
        let procName = 'unknown';
        if (!err && stdout) {
          try {
            const info = JSON.parse(stdout.trim());
            if (info && info.processName) procName = String(info.processName);
          } catch {}
        }
        recordOutApp(procName);
      }
    );
  }

  function day(dateStr) {
    const valid = typeof dateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateStr);
    const target = valid ? dateStr : localDateStr();
    const d = target === currentDate ? { ...currentData } : loadDay(target);
    return { ...d, productivity: calcProductivity(d) };
  }

  let prevCpuSnap = null;
  function getHardware() {
    const cpus = os.cpus() || [];
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
      const t = c.times;
      idle += t.idle;
      total += t.user + t.nice + t.sys + t.idle + t.irq;
    }
    let cpuPct = 0;
    if (prevCpuSnap && total > prevCpuSnap.total) {
      const dTotal = total - prevCpuSnap.total;
      const dIdle = idle - prevCpuSnap.idle;
      cpuPct = Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
    } else if (total > 0) {
      cpuPct = Math.round(((total - idle) / total) * 100);
    }
    prevCpuSnap = { idle, total };
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    return {
      cpuPct,
      ramUsedGb: +(usedMem / 1073741824).toFixed(1),
      ramTotalGb: +(totalMem / 1073741824).toFixed(1),
      ramPct: totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0,
    };
  }

  function summary(days = 7) {
    const count = Math.max(1, Math.min(90, Number(days) || 7));
    const list = [];
    const now = new Date();
    for (let i = 0; i < count; i++) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      list.push(day(localDateStr(d)));
    }
    const today = list[0];
    const totals = list.reduce(
      (acc, item) => {
        acc.inAppSec += item.inAppSec;
        acc.terminalOpenSec += item.terminalOpenSec || 0;
        acc.aiActiveSec += item.aiActiveSec || 0;
        acc.outAppSec += item.outAppSec;
        acc.afkSec += item.afkSec;
        return acc;
      },
      { inAppSec: 0, terminalOpenSec: 0, aiActiveSec: 0, outAppSec: 0, afkSec: 0 }
    );
    totals.activeSec = totals.inAppSec + totals.outAppSec;
    return { today, days: list, totals, hardware: getHardware() };
  }

  function getProjects() {
    return {
      projects: [...projectsData.projects],
      chatProject: { ...projectsData.chatProject },
      projectStats: JSON.parse(JSON.stringify(projectsData.projectStats)),
    };
  }

  function saveProjects(list) {
    const clean = Array.isArray(list)
      ? [...new Set(list.map((s) => String(s || '').trim()).filter(Boolean))]
      : projectsData.projects;
    projectsData.projects = clean;
    saveProjectsFile();
    return getProjects();
  }

  function setChatProject(chatId, projectName) {
    const id = String(chatId || '').trim();
    if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype') return getProjects();
    const proj = String(projectName || '').trim();
    if (proj && proj !== '__proto__' && proj !== 'constructor' && proj !== 'prototype') {
      projectsData.chatProject[id] = proj;
      if (!projectsData.projects.includes(proj)) projectsData.projects.push(proj);
      if (!Object.prototype.hasOwnProperty.call(projectsData.projectStats, proj)) {
        projectsData.projectStats[proj] = { sec: 0, tokens: 0, models: {} };
      }
    } else {
      delete projectsData.chatProject[id];
    }
    saveProjectsFile();
    return getProjects();
  }

  function addProjectTokens(projectName, tokens, model) {
    const proj = String(projectName || '').trim();
    const count = Number(tokens) || 0;
    if (!proj || count <= 0) return;
    if (!projectsData.projectStats[proj]) projectsData.projectStats[proj] = { sec: 0, tokens: 0, models: {} };
    projectsData.projectStats[proj].tokens += count;
    if (model) {
      const m = String(model).trim();
      projectsData.projectStats[proj].models[m] = (projectsData.projectStats[proj].models[m] || 0) + count;
    }
    projectsDirty = true;
  }

  function execAsync(cmd, args, timeout = 3000) {
    return new Promise((resolve) => {
      execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => {
        if (err) resolve(null);
        else resolve(String(stdout || '').trim());
      });
    });
  }

  async function getGitStats() {
    const dirs = typeof getWorkspaceDirs === 'function' ? getWorkspaceDirs() : [];
    const uniqueDirs = [...new Set((dirs || []).filter(Boolean))].slice(0, 10);
    const repos = [];
    let totalCommits = 0;

    await Promise.all(
      uniqueDirs.map(async (dir) => {
        const out = await execAsync('git', ['-C', dir, 'log', '--since=7 days ago', '--oneline']);
        if (out === null) return;
        const lines = out ? out.split(/\r?\n/).filter(Boolean) : [];
        totalCommits += lines.length;
        repos.push({
          name: path.basename(dir) || dir,
          path: dir,
          commits: lines.length,
        });
      })
    );

    repos.sort((a, b) => b.commits - a.commits);
    const githubUser = await execAsync('gh', ['api', 'user', '--jq', '.login'], 2000);
    return { repos, totalCommits, githubUser: githubUser || null };
  }

  function exportData(range = 30) {
    const count = typeof range === 'number' ? range : (range && Number(range.days)) || 30;
    return {
      exportedAt: new Date().toISOString(),
      range: count,
      ...summary(count),
    };
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(pollTimer);
    clearInterval(flushTimer);
    flushLogSegment(true);
    flush(true);
  }

  let paused = false;
  let pollStep = 0;
  const pollTimer = setInterval(() => {
    if (paused) return;
    pollStep += 1;
    const pm = global.__ftermPowerMode || (global.__ftermPowerSave ? 'ps' : 'normal');
    if (pm === 'ups' && pollStep % 6 !== 0) return;
    if (pm === 'ps' && pollStep % 3 !== 0) return;
    tick();
  }, pollMs);
  const flushTimer = setInterval(() => { if (!paused) flush(); }, 30000);
  if (pollTimer.unref) pollTimer.unref();
  if (flushTimer.unref) flushTimer.unref();

  return {
    summary,
    day,
    exportData,
    getProjects,
    saveProjects,
    setChatProject,
    addProjectTokens,
    getGitStats,
    pause: () => { paused = true; },
    resume: () => { paused = false; },
    stop,
  };
}

module.exports = { createTracker };
