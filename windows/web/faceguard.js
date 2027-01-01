'use strict';

// F-Term Lock (Face Recognition + PIN) — Renderer Controller
// Lazy-loads face/face-api.js and its 3 tiny models ONLY when Face Recognition is enabled or enrolling.
// Zero RAM/CPU/camera usage while F-Term Lock is disabled.

window.FaceGuard = (() => {
  const api = window.faceGuard;
  if (!api) return null;

  let state = null;
  let apiReadyPromise = null;
  let periodicTimer = null;
  let checking = false;
  let absentStreak = 0;
  let lockEl = null;
  let enrollEl = null;
  let activeStream = null;
  const listeners = new Set();

  const stopStream = () => {
    if (!activeStream) return;
    try { activeStream.getTracks().forEach((t) => t.stop()); } catch {}
    activeStream = null;
  };

  function emitState() {
    for (const fn of listeners) {
      try { fn(state); } catch {}
    }
  }

  // Lazy-load face-api.js UMD bundle + 3 lightweight local models (~7.7MB total)
  function ensureFaceApi() {
    if (apiReadyPromise) return apiReadyPromise;
    apiReadyPromise = (async () => {
      if (!window.faceapi) {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = 'face/face-api.js';
          s.onload = () => resolve();
          s.onerror = () => reject(new Error('face-api.js yüklenemedi'));
          document.head.appendChild(s);
        });
      }
      const fa = window.faceapi;
      if (!fa) throw new Error('faceapi nesnesi bulunamadı');
      const modelBase = new URL('face/models', window.location.href).href;
      await Promise.all([
        fa.nets.tinyFaceDetector.loadFromUri(modelBase),
        fa.nets.faceLandmark68TinyNet.loadFromUri(modelBase),
        fa.nets.faceRecognitionNet.loadFromUri(modelBase),
      ]);
      return fa;
    })().catch((err) => {
      apiReadyPromise = null;
      throw err;
    });
    return apiReadyPromise;
  }

  async function openCamera(videoEl) {
    stopStream();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 480 }, height: { ideal: 360 }, facingMode: 'user' },
      audio: false,
    });
    activeStream = stream;
    videoEl.srcObject = stream;
    videoEl.muted = true;
    videoEl.playsInline = true;
    await videoEl.play();
    // Wait briefly so webcam auto-exposure settles from black first frame
    await new Promise((r) => setTimeout(r, 420));
    return stream;
  }

  function euclidean(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      const d = a[i] - b[i];
      sum += d * d;
    }
    return Math.sqrt(sum);
  }

  async function detectDescriptors(videoEl, maxAttempts = 3) {
    const fa = await ensureFaceApi();
    const opts = new fa.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.45 });
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const dets = await fa.detectAllFaces(videoEl, opts).withFaceLandmarks(true).withFaceDescriptors();
      if (dets && dets.length > 0) return dets.map((d) => Array.from(d.descriptor));
      if (attempt < maxAttempts - 1) await new Promise((r) => setTimeout(r, 260));
    }
    return [];
  }

  function matchAnyOwner(foundDescriptors, savedDescriptors, threshold) {
    let best = Infinity;
    for (const f of foundDescriptors) {
      for (const s of savedDescriptors) {
        const dist = euclidean(f, s);
        if (dist < best) best = dist;
      }
    }
    return { matched: best <= threshold, bestDist: best };
  }

  // ---------- Full-Screen Lock Overlay ----------
  function ensureLockEl() {
    if (lockEl) return lockEl;
    lockEl = document.createElement('div');
    lockEl.id = 'fg-lock';
    lockEl.hidden = true;
    lockEl.innerHTML =
      '<div class="fg-card">' +
        '<div class="fg-shield"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><circle cx="12" cy="10" r="2.2"/><path d="M8.5 16c.8-1.8 2.1-2.6 3.5-2.6s2.7.8 3.5 2.6"/></svg></div>' +
        '<div class="fg-title">F-Term Kilitli</div>' +
        '<div class="fg-reason" id="fg-reason"></div>' +
        '<div class="fg-cam-wrap" id="fg-lock-camwrap" hidden><video id="fg-lock-video" autoplay muted playsinline></video><div class="fg-cam-ring"></div></div>' +
        '<div class="fg-status" id="fg-lock-st"></div>' +
        '<button type="button" class="fg-btn" id="fg-scan-btn" hidden>Yüzü Tekrar Tara</button>' +
        '<div class="fg-pin-box" id="fg-pin-box" hidden>' +
          '<input type="password" inputmode="numeric" maxlength="6" class="fg-pin-in" id="fg-pin-in" placeholder="••••" autocomplete="off">' +
          '<button type="button" class="fg-btn" id="fg-pin-ok">Aç</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(lockEl);

    const scanBtn = lockEl.querySelector('#fg-scan-btn');
    const pinIn = lockEl.querySelector('#fg-pin-in');
    const pinOk = lockEl.querySelector('#fg-pin-ok');
    const stEl = lockEl.querySelector('#fg-lock-st');

    const tryPin = async () => {
      const val = pinIn.value.trim();
      if (!val) return;
      pinOk.disabled = true;
      const r = await api.verifyPin(val).catch(() => ({ ok: false, error: 'Doğrulama hatası' }));
      pinOk.disabled = false;
      if (r && r.ok) {
        pinIn.value = '';
        stEl.textContent = '';
        stEl.classList.remove('err');
      } else {
        stEl.textContent = (r && r.error) || 'Hatalı PIN';
        stEl.classList.add('err');
        pinIn.select();
      }
    };
    scanBtn.onclick = () => scanToUnlock();
    pinOk.onclick = tryPin;
    pinIn.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); tryPin(); }
    };

    // Trap keyboard shortcuts while locked
    window.addEventListener('keydown', (e) => {
      if (!state || !state.locked) return;
      if (e.target === pinIn) {
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);

    return lockEl;
  }

  async function scanToUnlock() {
    if (!state || !state.locked || !state.faceEnabled || !state.hasFace || checking) return;
    checking = true;
    const el = ensureLockEl();
    const camWrap = el.querySelector('#fg-lock-camwrap');
    const video = el.querySelector('#fg-lock-video');
    const stEl = el.querySelector('#fg-lock-st');
    const scanBtn = el.querySelector('#fg-scan-btn');
    scanBtn.disabled = true;
    stEl.classList.remove('err');
    stEl.textContent = 'Kamera açılıyor, yüz taranıyor…';
    camWrap.hidden = false;
    try {
      const saved = await api.getDescriptors();
      if (!saved || !saved.length) throw new Error('Kayıtlı yüz bulunamadı');
      await openCamera(video);
      const found = await detectDescriptors(video, 5);
      stopStream();
      camWrap.hidden = true;
      if (!found.length) {
        stEl.textContent = 'Yüz algılanamadı. Işığı kontrol edip tekrar deneyin.';
        stEl.classList.add('err');
        return;
      }
      const res = typeof api.verifyFace === 'function'
        ? await api.verifyFace(found)
        : (matchAnyOwner(found, saved, state.threshold || 0.54).matched ? { ok: true } : { ok: false });
      if (res && res.ok) {
        stEl.textContent = 'Yüz doğrulandı.';
        absentStreak = 0;
      } else {
        stEl.textContent = (res && res.error) || 'Yüz eşleşmedi. Erişim reddedildi.';
        stEl.classList.add('err');
      }
    } catch (err) {
      stopStream();
      camWrap.hidden = true;
      stEl.textContent = (err && err.message) || 'Kamera açılamadı';
      stEl.classList.add('err');
    } finally {
      checking = false;
      scanBtn.disabled = false;
    }
  }

  function paintLockOverlay(justLocked) {
    if (!state) return;
    const el = ensureLockEl();
    if (!state.locked) {
      el.hidden = true;
      stopStream();
      return;
    }
    el.hidden = false;
    el.querySelector('#fg-reason').textContent = state.reason || 'F-Term kilitli';
    const hasFace = !!(state.faceEnabled && state.hasFace);
    const hasPin = !!(state.pinEnabled && state.hasPin);
    el.querySelector('#fg-scan-btn').hidden = !hasFace;
    el.querySelector('#fg-pin-box').hidden = !hasPin;
    if (justLocked) {
      const stEl = el.querySelector('#fg-lock-st');
      stEl.textContent = '';
      stEl.classList.remove('err');
      if (hasFace) setTimeout(() => scanToUnlock(), 180);
      else if (hasPin) setTimeout(() => el.querySelector('#fg-pin-in')?.focus(), 100);
    }
  }

  // ---------- Periodic Background Check ----------
  async function runPeriodicCheck() {
    if (!state || !state.enabled || !state.faceEnabled || !state.periodicEnabled || !state.hasFace || state.locked) return;
    if (checking || enrollEl && !enrollEl.hidden) return;
    if (document.hidden || window.__powerSave?.mode === 'ups') return;
    checking = true;
    const video = document.createElement('video');
    video.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:320px;height:240px;opacity:0;pointer-events:none';
    document.body.appendChild(video);
    try {
      const saved = await api.getDescriptors();
      if (!saved || !saved.length) return;
      await openCamera(video);
      const found = await detectDescriptors(video, 3);
      stopStream();
      if (!found.length) {
        absentStreak += 1;
        if (state.lockWhenAbsent && absentStreak >= 2) {
          absentStreak = 0;
          await api.setLocked(true, 'Cihaz başında kimse algılanmadı');
        }
        return;
      }
      absentStreak = 0;
      const { matched } = matchAnyOwner(found, saved, state.threshold || 0.54);
      if (!matched) {
        await api.setLocked(true, 'Tanınmayan yüz tespit edildi · ekran sansürlendi');
      }
    } catch {
      stopStream();
    } finally {
      video.remove();
      checking = false;
    }
  }

  function schedulePeriodic() {
    clearInterval(periodicTimer);
    periodicTimer = null;
    if (!state || !state.enabled || !state.faceEnabled || !state.periodicEnabled || !state.hasFace) return;
    const ms = Math.max(30, Number(state.intervalSec) || 60) * 1000;
    periodicTimer = setInterval(() => runPeriodicCheck(), ms);
  }

  // ---------- Face Enrollment Modal (3 angles) ----------
  async function openEnrollModal() {
    if (checking) return;
    if (!enrollEl) {
      enrollEl = document.createElement('div');
      enrollEl.id = 'fg-enroll';
      enrollEl.hidden = true;
      enrollEl.innerHTML =
        '<div class="fg-card">' +
          '<div class="fg-title">Yüz Tanıma Kaydı</div>' +
          '<div class="fg-reason" id="fg-en-hint">Kameraya düz bakın ve 3 örnek kaydedin (düz, hafif sol, hafif sağ).</div>' +
          '<div class="fg-cam-wrap"><video id="fg-en-video" autoplay muted playsinline></video><div class="fg-cam-ring"></div></div>' +
          '<div class="fg-steps"><i class="fg-step-dot"></i><i class="fg-step-dot"></i><i class="fg-step-dot"></i></div>' +
          '<div class="fg-status" id="fg-en-st">Modeller hazırlanıyor…</div>' +
          '<div class="fg-row-acts">' +
            '<button type="button" class="fg-btn" id="fg-en-cap" disabled>Örnek Çek (1/3)</button>' +
            '<button type="button" class="fg-btn ghost" id="fg-en-cancel">Vazgeç</button>' +
          '</div>' +
        '</div>';
      document.body.appendChild(enrollEl);
    }

    const video = enrollEl.querySelector('#fg-en-video');
    const stEl = enrollEl.querySelector('#fg-en-st');
    const hintEl = enrollEl.querySelector('#fg-en-hint');
    const capBtn = enrollEl.querySelector('#fg-en-cap');
    const cancelBtn = enrollEl.querySelector('#fg-en-cancel');
    const dots = [...enrollEl.querySelectorAll('.fg-step-dot')];
    const HINTS = [
      '1/3 · Kameraya düz bakın',
      '2/3 · Başınızı hafifçe sola çevirin',
      '3/3 · Başınızı hafifçe sağa çevirin',
    ];
    const samples = [];
    dots.forEach((d) => d.classList.remove('done'));
    hintEl.textContent = HINTS[0];
    stEl.classList.remove('err');
    stEl.textContent = 'Modeller ve kamera hazırlanıyor…';
    capBtn.disabled = true;
    capBtn.textContent = 'Örnek Çek (1/3)';
    enrollEl.hidden = false;

    const closeEnroll = () => {
      stopStream();
      enrollEl.hidden = true;
    };
    cancelBtn.onclick = closeEnroll;

    try {
      await ensureFaceApi();
      await openCamera(video);
      stEl.textContent = 'Hazır · Örnek çekmek için butona basın.';
      capBtn.disabled = false;
    } catch (err) {
      stopStream();
      stEl.textContent = (err && err.message) || 'Kamera başlatılamadı';
      stEl.classList.add('err');
      return;
    }

    capBtn.onclick = async () => {
      capBtn.disabled = true;
      stEl.classList.remove('err');
      stEl.textContent = 'Yüz okunuyor…';
      try {
        const found = await detectDescriptors(video, 4);
        if (!found.length) {
          stEl.textContent = 'Yüz bulunamadı, kameraya doğru bakın.';
          stEl.classList.add('err');
          capBtn.disabled = false;
          return;
        }
        if (found.length > 1) {
          stEl.textContent = 'Karede tek kişi olmalı.';
          stEl.classList.add('err');
          capBtn.disabled = false;
          return;
        }
        samples.push(found[0]);
        dots[samples.length - 1]?.classList.add('done');
        if (samples.length < 3) {
          hintEl.textContent = HINTS[samples.length];
          capBtn.textContent = `Örnek Çek (${samples.length + 1}/3)`;
          stEl.textContent = `Örnek ${samples.length}/3 alındı.`;
          capBtn.disabled = false;
          return;
        }
        stEl.textContent = 'Şifrelenip kaydediliyor…';
        const res = await api.saveDescriptors(samples);
        closeEnroll();
        if (res && res.state) applyState(res.state);
      } catch (err) {
        stEl.textContent = (err && err.message) || 'Okuma hatası';
        stEl.classList.add('err');
        capBtn.disabled = false;
      }
    };
  }

  function applyState(next) {
    if (!next) return;
    const wasLocked = !!(state && state.locked);
    state = next;
    paintLockOverlay(!wasLocked && !!state.locked);
    schedulePeriodic();
    emitState();
  }

  api.onState((st) => applyState(st));
  api.getState().then((st) => applyState(st)).catch(() => {});

  return {
    getState: () => state,
    refresh: () => api.getState().then((st) => (applyState(st), st)),
    setConfig: (partial) => api.setConfig(partial).then((r) => (r && r.state && applyState(r.state), r)),
    setPin: (pin) => api.setPin(pin).then((r) => (r && r.state && applyState(r.state), r)),
    clearPin: () => api.clearPin().then((r) => (r && r.state && applyState(r.state), r)),
    clearFace: () => api.clearFace().then((r) => (r && r.state && applyState(r.state), r)),
    lockNow: () => api.setLocked(true, 'Manuel kilit').then((r) => (r && r.state && applyState(r.state), r)),
    openEnrollModal,
    onChange: (fn) => {
      listeners.add(fn);
      if (state) fn(state);
      return () => listeners.delete(fn);
    },
  };
})();
