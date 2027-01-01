(() => {
  'use strict';

  const navBtn = document.getElementById('nav-tracker');
  const view = document.getElementById('tracker-view');
  if (!navBtn || !view) return;

  const PRODUCTIVE_RE = /^(code|antigravity|windowsterminal|powershell|cmd|youtube studio|cursor|webstorm|idea64|devenv)$/i;
  const BREAK_RE = /^(youtube|twitter|instagram|tiktok|reddit|twitch|discord|netflix|spotify|facebook|steam|epicgameslauncher|riotclient|valorant|leagueoflegends|cs2|dota2|minecraft|roblox|fortnite|gta5|overwatch|r5apex|eldenring|cyberpunk2077|witcher3|javaw)$/i;

  let pollTimer = null;
  let selectedDate = null;
  let lastSummary = null;
  let lastDayData = null;
  let lastProjects = { projects: [], chatProject: {}, projectStats: {} };
  let lastGit = { repos: [], totalCommits: 0, githubUser: null };

  function fmtDur(sec) {
    const total = Math.max(0, Math.round(sec || 0));
    if (total === 0) return '0dk';
    if (total < 60) return `${total}sn`;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    if (h > 0) return `${h}s ${m}dk`;
    return `${m}dk`;
  }

  function fmtDurShort(sec) {
    const total = Math.max(0, Math.round(sec || 0));
    if (total === 0) return '0dk';
    if (total < 60) return `${total}sn`;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    if (h > 0) return `${h}s${m > 0 ? String(m).padStart(2, '0') : ''}`;
    return `${m}dk`;
  }

  function fmtNum(n) {
    const v = Number(n) || 0;
    if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return String(v);
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function hwLevel(pct) {
    if (pct >= 85) return 'hot';
    if (pct >= 65) return 'warn';
    return '';
  }

  function appCategory(name) {
    const base = String(name || '').split(' (')[0].trim();
    if (/^youtube studio$/i.test(base)) return { badge: 'STUDIO', cls: 'studio', bar: '' };
    if (PRODUCTIVE_RE.test(base)) return { badge: 'ÜRETİM', cls: 'dev', bar: 'dev' };
    if (BREAK_RE.test(base)) return { badge: 'MOLA', cls: 'brk', bar: 'brk' };
    return { badge: '', cls: '', bar: '' };
  }

  function syncPosition() {
    view.style.top = '';
    view.style.bottom = '';
  }

  function renderHourly(hourly, isToday) {
    const arr = Array.isArray(hourly) && hourly.length === 24 ? hourly : Array(24).fill(0);
    const max = Math.max(60, ...arr);
    const nowHour = isToday ? new Date().getHours() : -1;
    let peakHour = -1;
    let peakSec = 0;
    arr.forEach((sec, hr) => {
      if (sec > peakSec) {
        peakSec = sec;
        peakHour = hr;
      }
    });

    const bars = arr
      .map((sec, hr) => {
        const pct = sec > 0 ? Math.max(4, Math.round((sec / max) * 100)) : 0;
        const hLabel = String(hr).padStart(2, '0');
        const showLabel = hr % 4 === 0 || hr === 23 ? hLabel : '';
        const isNow = hr === nowHour;
        return `<div class="trk-hbar-col${isNow ? ' now' : ''}" title="${hLabel}:00 — ${fmtDur(sec)}">
          <div class="trk-hbar-track"><div class="trk-hbar${sec <= 0 ? ' empty' : ''}${isNow ? ' now' : ''}" style="height:${pct}%"></div></div>
          <span class="trk-hbar-lbl">${showLabel}</span>
        </div>`;
      })
      .join('');

    return {
      meta: peakHour >= 0 ? `Zirve ${String(peakHour).padStart(2, '0')}:00 · ${fmtDur(peakSec)}` : 'Kayıt bekleniyor',
      html: `<div class="trk-chart-wrap"><div class="trk-chart-grid">${bars}</div></div>`,
    };
  }

  function renderWeekStrip(daysList, activeDate, todayDate) {
    const list = Array.isArray(daysList) ? [...daysList].reverse() : [];
    if (!list.length) return '<div class="trk-empty">Veri yok</div>';
    const maxSec = Math.max(60, ...list.map((d) => (d.inAppSec || 0) + (d.outAppSec || 0)));
    return `<div class="trk-week">${list
      .map((d) => {
        const active = (d.inAppSec || 0) + (d.outAppSec || 0);
        const pct = active > 0 ? Math.max(6, Math.round((active / maxSec) * 100)) : 4;
        const sel = d.date === activeDate ? ' selected' : '';
        const lbl = d.date === todayDate ? 'Bugün' : String(d.date || '').slice(5).replace('-', '.');
        return `<button type="button" class="trk-day-col${sel}" data-date="${esc(d.date)}" title="${esc(d.date)} · ${fmtDur(active)}">
          <div class="trk-day-bar-box"><div class="trk-day-bar" style="height:${pct}%"></div></div>
          <span class="trk-day-dur">${fmtDurShort(active)}</span>
          <span class="trk-day-lbl">${esc(lbl)}</span>
        </button>`;
      })
      .join('')}</div>`;
  }

  function renderProjectsTable() {
    const projs = lastProjects.projects || [];
    const stats = lastProjects.projectStats || {};
    if (!projs.length) return '<div class="trk-empty">Henüz proje eklenmedi</div>';
    const maxSec = Math.max(60, ...projs.map((p) => (stats[p] && stats[p].sec) || 0));
    return projs
      .map((p) => {
        const st = stats[p] || { sec: 0, tokens: 0, models: {} };
        const topModel = Object.entries(st.models || {}).sort((a, b) => b[1] - a[1])[0]?.[0] || '—';
        const pct = st.sec > 0 ? Math.max(3, Math.round((st.sec / maxSec) * 100)) : 0;
        return `<div class="trk-proj-row">
          <div class="trk-row-fill" style="width:${pct}%"></div>
          <span class="trk-proj-name" title="${esc(p)}">${esc(p)}</span>
          <span class="trk-proj-model" title="${esc(topModel)}">${esc(topModel)}</span>
          <span class="trk-proj-time">${fmtDur(st.sec)}</span>
          <span class="trk-proj-tok">${fmtNum(st.tokens)}</span>
          <button type="button" class="trk-del-proj" data-del-proj="${esc(p)}" title="${esc(p)} sil" aria-label="${esc(p)} sil">×</button>
        </div>`;
      })
      .join('');
  }

  function renderAppsList(appsObj) {
    const entries = Object.entries(appsObj || {}).sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (!entries.length) return '<div class="trk-empty">Uygulama kaydı yok</div>';
    const max = Math.max(60, entries[0][1] || 0);
    return entries
      .map(([name, sec]) => {
        const cat = appCategory(name);
        const pct = sec > 0 ? Math.max(4, Math.round((sec / max) * 100)) : 0;
        const badge = cat.badge ? `<span class="trk-chip ${cat.cls}">${cat.badge}</span>` : '';
        return `<div class="trk-item" title="${esc(name)} — ${fmtDur(sec)}">
          <div class="trk-item-top">
            <span class="trk-item-name"><span>${esc(name)}</span>${badge}</span>
            <span class="trk-item-val">${fmtDur(sec)}</span>
          </div>
          <div class="trk-item-bar"><i class="${cat.bar}" style="width:${pct}%"></i></div>
        </div>`;
      })
      .join('');
  }

  function renderRankedList(obj, emptyText, limit = 5, unitFormatter = fmtDur) {
    const entries = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]).slice(0, limit);
    if (!entries.length) return `<div class="trk-empty">${esc(emptyText)}</div>`;
    const max = Math.max(1, entries[0][1] || 0);
    return entries
      .map(([name, val]) => {
        const pct = val > 0 ? Math.max(4, Math.round((val / max) * 100)) : 0;
        return `<div class="trk-item" title="${esc(name)} — ${esc(unitFormatter(val))}">
          <div class="trk-item-top">
            <span class="trk-item-name"><span>${esc(name)}</span></span>
            <span class="trk-item-val">${esc(unitFormatter(val))}</span>
          </div>
          <div class="trk-item-bar"><i style="width:${pct}%"></i></div>
        </div>`;
      })
      .join('');
  }

  function renderGitRepos() {
    const repos = (lastGit.repos || []).slice(0, 5);
    if (!repos.length) return '<div class="trk-empty">Son 7 günde commit yok</div>';
    const max = Math.max(1, repos[0].commits || 0);
    return repos
      .map((r) => {
        const pct = r.commits > 0 ? Math.max(6, Math.round((r.commits / max) * 100)) : 0;
        return `<div class="trk-item" title="${esc(r.path || r.name)} — ${r.commits} commit">
          <div class="trk-item-top">
            <span class="trk-item-name"><span>${esc(r.name)}</span></span>
            <span class="trk-item-val">${r.commits} commit</span>
          </div>
          <div class="trk-item-bar"><i style="width:${pct}%"></i></div>
        </div>`;
      })
      .join('');
  }

  function renderView(dayData, daysList) {
    const d = dayData || { date: '', inAppSec: 0, outAppSec: 0, afkSec: 0, workspaces: {}, apps: {}, hourly: Array(24).fill(0) };
    lastDayData = d;
    const todayDate = (lastSummary && lastSummary.today && lastSummary.today.date) || d.date;
    const isToday = d.date === todayDate;

    const prevInput = view.querySelector('#trk-new-proj');
    const draftName = prevInput ? prevInput.value : '';
    const wasFocused = !!(prevInput && document.activeElement === prevInput);
    const selStart = wasFocused ? prevInput.selectionStart : null;
    const selEnd = wasFocused ? prevInput.selectionEnd : null;

    const inApp = d.inAppSec || 0;
    const terminalOpen = d.terminalOpenSec || 0;
    const aiActive = d.aiActiveSec || 0;
    const outApp = d.outAppSec || 0;
    const afk = d.afkSec || 0;
    const active = inApp + outApp;
    const inPct = active > 0 ? Math.round((inApp / active) * 100) : 0;
    const outPct = active > 0 ? Math.max(0, 100 - inPct) : 0;

    const prod = d.productivity || { productiveSec: inApp, breakSec: 0, productivityPct: inApp > 0 ? 100 : 0 };
    const prodTotal = (prod.productiveSec || 0) + (prod.breakSec || 0);
    const prodBarPct = prodTotal > 0 ? Math.round((prod.productiveSec / prodTotal) * 100) : (prod.productivityPct || 0);
    const prodValCls = prod.productivityPct >= 75 ? 'good' : prod.productivityPct >= 45 ? 'warn' : 'bad';

    const totals = (lastSummary && lastSummary.totals) || { activeSec: active, inAppSec: inApp, outAppSec: outApp };
    const hw = (lastSummary && lastSummary.hardware) || { cpuPct: 0, ramUsedGb: 0, ramTotalGb: 0, ramPct: 0 };

    const projs = lastProjects.projects || [];
    const stats = lastProjects.projectStats || {};
    const totalTokens = Object.values(stats).reduce((s, p) => s + (p.tokens || 0), 0);
    const totalProjSec = Object.values(stats).reduce((s, p) => s + (p.sec || 0), 0);

    const hourly = renderHourly(d.hourly, isToday);
    const appCount = Object.keys(d.apps || {}).length;
    const wsCount = Object.keys(d.workspaces || {}).length;
    const savedScrolls = [...view.querySelectorAll('.trk-scroll-list')].map((el) => el.scrollTop);
    const userBadge = lastGit.githubUser ? `<span class="trk-badge">@${esc(lastGit.githubUser)}</span>` : '';

    view.innerHTML = `
      <div class="trk-head">
        <div class="trk-head-left">
          <span class="trk-tag">TIME.TRACKER</span>
          <span class="trk-date-badge">
            <span>${esc(d.date || '—')}</span>
            ${isToday
              ? '<span class="trk-date-pill">TODAY</span>'
              : '<button type="button" class="trk-date-pill past" id="trk-go-today" title="Back to today">TODAY</button>'}
          </span>
        </div>
        <div class="trk-head-right">
          <div class="trk-hw-pill" title="System Hardware Usage">
            <span class="trk-hw-item">
              <span class="trk-hw-lbl">CPU</span>
              <span class="trk-hw-bar"><i class="${hwLevel(hw.cpuPct)}" style="width:${Math.min(100, hw.cpuPct)}%"></i></span>
              <span class="trk-hw-val">${hw.cpuPct}%</span>
            </span>
            <span class="trk-hw-sep"></span>
            <span class="trk-hw-item">
              <span class="trk-hw-lbl">RAM</span>
              <span class="trk-hw-bar"><i class="${hwLevel(hw.ramPct)}" style="width:${Math.min(100, hw.ramPct)}%"></i></span>
              <span class="trk-hw-val">${hw.ramPct}%</span>
              <span class="trk-hw-sub">${hw.ramUsedGb}/${hw.ramTotalGb} GB</span>
            </span>
          </div>
          <div class="trk-actions">
            <button type="button" class="trk-btn primary" id="trk-export">Export JSON</button>
          </div>
        </div>
      </div>

      <div class="trk-kpis">
        <div class="trk-kpi">
          <div class="trk-kpi-lbl"><span>Active Time</span><span>${isToday ? 'today' : esc(d.date)}</span></div>
          <div class="trk-kpi-val cyan">${fmtDur(active)}</div>
          <div class="trk-kpi-meter"><i class="in" style="width:${inPct}%"></i><i class="out" style="width:${outPct}%"></i></div>
          <div class="trk-kpi-sub">In: ${fmtDur(inApp)} (Terminal: ${fmtDur(terminalOpen)} · AI Active: ${fmtDur(aiActive)}) · Out: ${fmtDur(outApp)} · AFK: ${fmtDur(afk)}</div>
        </div>
        <div class="trk-kpi">
          <div class="trk-kpi-lbl"><span>Productivity</span><span>focus</span></div>
          <div class="trk-kpi-val ${prodValCls}">${prod.productivityPct}%</div>
          <div class="trk-kpi-meter"><i class="prod" style="width:${prodBarPct}%"></i><i class="brk" style="width:${Math.max(0, 100 - prodBarPct)}%"></i></div>
          <div class="trk-kpi-sub">Work: ${fmtDur(prod.productiveSec)} · Break: ${fmtDur(prod.breakSec)}</div>
        </div>
        <div class="trk-kpi">
          <div class="trk-kpi-lbl"><span>7-Day Total</span><span>weekly</span></div>
          <div class="trk-kpi-val">${fmtDur(totals.activeSec)}</div>
          <div class="trk-kpi-meter"><i class="in" style="width:${totals.activeSec > 0 ? Math.round((totals.inAppSec / totals.activeSec) * 100) : 0}%"></i></div>
          <div class="trk-kpi-sub">In: ${fmtDur(totals.inAppSec)} · Out: ${fmtDur(totals.outAppSec)}</div>
        </div>
        <div class="trk-kpi">
          <div class="trk-kpi-lbl"><span>Project Tokens</span><span>${projs.length} projects</span></div>
          <div class="trk-kpi-val">${fmtNum(totalTokens)}</div>
          <div class="trk-kpi-meter"><i class="in" style="width:${totalTokens > 0 ? 100 : 0}%"></i></div>
          <div class="trk-kpi-sub">Assigned: ${fmtDur(totalProjSec)}</div>
        </div>
        <div class="trk-kpi">
          <div class="trk-kpi-lbl"><span>Git Commits (7d)</span><span>${(lastGit.repos || []).length} repos</span></div>
          <div class="trk-kpi-val cyan">${lastGit.totalCommits || 0}</div>
          <div class="trk-kpi-meter"><i class="prod" style="width:${(lastGit.totalCommits || 0) > 0 ? 100 : 0}%"></i></div>
          <div class="trk-kpi-sub">${lastGit.githubUser ? `@${esc(lastGit.githubUser)}` : 'Local git summary'}</div>
        </div>
      </div>

      <div class="trk-mid">
        <div class="trk-card">
          <div class="trk-card-head">
            <span class="trk-card-tag">24h Activity (00–23)</span>
            <span class="trk-card-meta">${esc(hourly.meta)}</span>
          </div>
          <div class="trk-card-body">${hourly.html}</div>
        </div>
        <div class="trk-card">
          <div class="trk-card-head">
            <span class="trk-card-tag">Last 7 Days</span>
            <span class="trk-card-meta">click a day to inspect</span>
          </div>
          <div class="trk-card-body">${renderWeekStrip(daysList, d.date, todayDate)}</div>
        </div>
      </div>

      <div class="trk-bottom">
        <div class="trk-card">
          <div class="trk-card-head">
            <span class="trk-card-tag">Projects</span>
            <span class="trk-card-meta">${projs.length} projects</span>
          </div>
          <div class="trk-card-body">
            <div class="trk-proj-add">
              <input type="text" id="trk-new-proj" placeholder="Add new project..." spellcheck="false" autocomplete="off" />
              <button type="button" class="trk-btn primary" id="trk-add-proj">Add</button>
            </div>
            <div class="trk-table-head">
              <span>Project</span><span>Model</span><span>Time</span><span>Tokens</span><span></span>
            </div>
            <div class="trk-scroll-list">${renderProjectsTable()}</div>
          </div>
        </div>

        <div class="trk-card">
          <div class="trk-card-head">
            <span class="trk-card-tag">Applications</span>
            <span class="trk-card-meta">${appCount} processes</span>
          </div>
          <div class="trk-card-body">
            <div class="trk-scroll-list">${renderAppsList(d.apps)}</div>
          </div>
        </div>

        <div class="trk-col-stack">
          <div class="trk-card">
            <div class="trk-card-head">
              <span class="trk-card-tag">Git &amp; GitHub (7d)</span>
              <span class="trk-card-meta">${userBadge || `${lastGit.totalCommits || 0} commits`}</span>
            </div>
            <div class="trk-card-body">
              <div class="trk-scroll-list">${renderGitRepos()}</div>
            </div>
          </div>

          <div class="trk-card">
            <div class="trk-card-head">
              <span class="trk-card-tag">Workspaces</span>
              <span class="trk-card-meta">${wsCount} spaces</span>
            </div>
            <div class="trk-card-body">
              <div class="trk-scroll-list">${renderRankedList(d.workspaces, 'No workspace records', 6, fmtDur)}</div>
            </div>
          </div>
        </div>
      </div>
    `;

    view.querySelectorAll('.trk-scroll-list').forEach((el, idx) => {
      if (savedScrolls[idx]) el.scrollTop = savedScrolls[idx];
    });
    view.querySelector('#trk-close')?.addEventListener('click', () => {
      if (window.GitView?.view) window.GitView.view('dash');
      else setVisible(false);
    });
    view.querySelector('#trk-export')?.addEventListener('click', exportJson);
    view.querySelector('#trk-go-today')?.addEventListener('click', () => {
      selectedDate = null;
      if (lastSummary) renderView(lastSummary.today, lastSummary.days);
      else refresh();
    });
    view.querySelectorAll('[data-date]').forEach((el) => {
      el.addEventListener('click', () => selectDay(el.getAttribute('data-date')));
    });

    const addProjInput = view.querySelector('#trk-new-proj');
    if (addProjInput && draftName) addProjInput.value = draftName;
    if (addProjInput && wasFocused) {
      addProjInput.focus();
      if (selStart !== null && selEnd !== null) addProjInput.setSelectionRange(selStart, selEnd);
    }

    const handleAddProject = async () => {
      const inp = view.querySelector('#trk-new-proj');
      const name = ((inp && inp.value) || '').trim();
      if (!name || !window.tracker) return;
      const next = [...new Set([...(lastProjects.projects || []), name])];
      if (inp) inp.value = '';
      lastProjects = await window.tracker.saveProjects(next);
      renderView(d, daysList);
      view.querySelector('#trk-new-proj')?.focus();
    };

    view.querySelector('#trk-add-proj')?.addEventListener('click', handleAddProject);
    addProjInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleAddProject();
      }
    });

    view.querySelectorAll('[data-del-proj]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = btn.getAttribute('data-del-proj');
        if (!name || !window.tracker) return;
        const next = (lastProjects.projects || []).filter((p) => p !== name);
        lastProjects = await window.tracker.saveProjects(next);
        renderView(d, daysList);
      });
    });
  }

  async function selectDay(dateStr) {
    if (!window.tracker || !dateStr) return;
    const todayDate = lastSummary && lastSummary.today && lastSummary.today.date;
    selectedDate = dateStr === todayDate ? null : dateStr;
    const d = await window.tracker.day(dateStr);
    renderView(d, lastSummary ? lastSummary.days : []);
  }

  async function refresh() {
    if (!window.tracker || view.hidden) return;
    try {
      const [sumRes, projRes, gitRes] = await Promise.allSettled([
        window.tracker.summary(7),
        window.tracker.projects(),
        window.tracker.gitStats(),
      ]);
      if (sumRes.status === 'fulfilled' && sumRes.value) lastSummary = sumRes.value;
      if (projRes.status === 'fulfilled' && projRes.value) lastProjects = projRes.value;
      if (gitRes.status === 'fulfilled' && gitRes.value) lastGit = gitRes.value;
      if (!lastSummary) return;

      let target = lastSummary.today;
      if (selectedDate) {
        target = (lastSummary.days || []).find((d) => d.date === selectedDate)
          || (lastDayData && lastDayData.date === selectedDate ? lastDayData : lastSummary.today);
      }
      renderView(target, lastSummary.days);
    } catch {
      // ignore
    }
  }

  async function exportJson() {
    if (!window.tracker) return;
    const data = await window.tracker.export(30);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `is-takip-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  let trkCovering = false;
  function setVisible(show) {
    const next = !!show;
    if (next !== trkCovering) {
      trkCovering = next;
      window.__setMapCovered?.(next);
    }
    view.hidden = !next;
    navBtn.classList.toggle('active', next);
    if (next) {
      syncPosition();
      refresh();
      if (!pollTimer) pollTimer = setInterval(() => { if (!document.hidden) refresh(); }, 10000);
    } else if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  if (window.tracker && typeof window.tracker.onProjectsChanged === 'function') {
    window.tracker.onProjectsChanged((data) => {
      if (data) lastProjects = data;
      if (!view.hidden && lastSummary) {
        const target = selectedDate
          ? (lastSummary.days || []).find((d) => d.date === selectedDate) || lastDayData || lastSummary.today
          : lastSummary.today;
        renderView(target, lastSummary.days);
      }
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !view.hidden) refresh();
  });

  window.addEventListener('resize', () => {
    if (!view.hidden) syncPosition();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || view.hidden) return;
    if (document.querySelector('.askbox, .pn-ctx, #cloudui.on, #picker.on, #shortcuts.on, #cheatsheet, #arcmodal, .pl-menu, .limits-popover:not([hidden]), .lim-pop, .acct-menu, #danger-panel')) return;
    const inp = view.querySelector('#trk-new-proj');
    if (inp && document.activeElement === inp) {
      inp.blur();
      return;
    }
    e.preventDefault();
    if (window.GitView?.view) window.GitView.view('dash');
    else setVisible(false);
  });

  window.TrackerView = { setVisible, isOpen: () => !view.hidden };
})();
