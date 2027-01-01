'use strict';

(() => {
  const stack = document.getElementById('stack');
  const api = window.humanAlert;
  let items = [];
  let audioCtx = null;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function playAlertChime() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const now = audioCtx.currentTime;
      // Distinct 3-note sonar attention chime (clearly different from normal single chat ping)
      const notes = [
        { freq: 880, start: 0.0, dur: 0.11, gain: 0.13 },
        { freq: 1174.66, start: 0.13, dur: 0.12, gain: 0.14 },
        { freq: 880, start: 0.28, dur: 0.16, gain: 0.11 },
      ];
      for (const n of notes) {
        const osc = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(n.freq, now + n.start);
        g.gain.setValueAtTime(0.0001, now + n.start);
        g.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
        osc.connect(g);
        g.connect(audioCtx.destination);
        osc.start(now + n.start);
        osc.stop(now + n.start + n.dur + 0.02);
      }
    } catch {}
  }

  function ageText(ts) {
    const sec = Math.max(0, Math.floor((Date.now() - (ts || Date.now())) / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    return `${min}d ${sec % 60}s`;
  }

  function appLabel(app, hasTab) {
    const k = String(app || '').toLowerCase();
    const names = {
      chrome: 'Chrome',
      edge: 'Edge',
      msedge: 'Edge',
      brave: 'Brave',
      firefox: 'Firefox',
      opera: 'Opera',
      operagx: 'Opera',
      vivaldi: 'Vivaldi',
      arc: 'Arc',
      zen: 'Zen',
      chromium: 'Chromium',
      comet: 'Comet',
      browser: 'Tarayıcı',
    };
    const label = names[k];
    if (label) return hasTab ? `${label} Sekmesini Öne Getir` : `${label} Sekmesine Git`;
    return app ? `${app} Öne Getir` : 'Sekmeyi Öne Getir';
  }

  function render() {
    stack.innerHTML = items.map((a) => {
      const hasTab = !!(a.url || a.tabTitle);
      const hasFocusBtn = !!(a.app || hasTab);
      const meta = [a.chat, a.tabTitle || '', a.app ? a.app.toUpperCase() : ''].filter(Boolean).join(' · ');
      return (
        `<div class="ha-card" data-id="${esc(a.id)}" data-type="${esc(a.type)}">` +
          `<div class="ha-head">` +
            `<span class="ha-dot"></span>` +
            `<span class="ha-badge">${esc(a.badge || 'MÜDAHALE')}</span>` +
            `<span class="ha-meta">${esc(meta || 'Dış Müdahale')}</span>` +
            `<span class="ha-age" data-ts="${a.createdAt}">${esc(ageText(a.createdAt))}</span>` +
            `<button type="button" class="ha-x" data-act="dismiss" title="Kapat">×</button>` +
          `</div>` +
          `<div class="ha-title">${esc(a.title)}</div>` +
          `<div class="ha-msg">${esc(a.message)}</div>` +
          `<div class="ha-acts">` +
            (hasFocusBtn ? `<button type="button" class="ha-btn focus" data-act="focus">${esc(appLabel(a.app, hasTab))}</button>` : '') +
            `<button type="button" class="ha-btn done" data-act="resume">Çözdüm · Devam Et</button>` +
          `</div>` +
        `</div>`
      );
    }).join('');
    requestAnimationFrame(() => {
      const h = Math.ceil(stack.getBoundingClientRect().height) + 4;
      if (h > 40 && api && api.action) api.action({ type: 'resize', height: h });
    });
  }

  stack.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn || !api || !api.action) return;
    const card = btn.closest('.ha-card');
    const id = card && card.dataset.id;
    if (!id) return;
    const act = btn.dataset.act;
    if (act === 'dismiss') api.action({ type: 'dismiss', id });
    else if (act === 'resume') api.action({ type: 'resolve', id, resume: true });
    else if (act === 'focus') api.action({ type: 'focus', id });
  });

  let ageTimer = null;
  function syncAgeTimer() {
    if (items.length && !ageTimer) {
      ageTimer = setInterval(() => {
        for (const el of stack.querySelectorAll('.ha-age[data-ts]')) {
          el.textContent = ageText(Number(el.dataset.ts));
        }
      }, 1000);
    } else if (!items.length && ageTimer) {
      clearInterval(ageTimer);
      ageTimer = null;
    }
  }

  if (api && api.onList) {
    api.onList((payload) => {
      items = Array.isArray(payload && payload.items) ? payload.items : [];
      render();
      syncAgeTimer();
      if (payload && payload.chime) playAlertChime();
    });
  }
})();
