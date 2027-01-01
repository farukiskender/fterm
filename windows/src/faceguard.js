'use strict';

// F-Term Lock (Face Recognition + PIN Privacy Guard)
// Stores 128-D FaceNet descriptors and salted scrypt PIN hash encrypted via Electron safeStorage
// in ~/.orbiterm/face-lock.json. Raw camera images are NEVER stored or transmitted.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ORBITERM_DIR = path.join(os.homedir(), '.orbiterm');
const VAULT_FILE = path.join(ORBITERM_DIR, 'face-lock.json');

const DEFAULT_CFG = {
  enabled: false,
  faceEnabled: false,
  pinEnabled: false,
  periodicEnabled: true,
  intervalSec: 60,
  lockWhenAbsent: false,
  threshold: 0.54,
};

function sanitizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const interval = [30, 60, 120, 300].includes(Number(src.intervalSec)) ? Number(src.intervalSec) : DEFAULT_CFG.intervalSec;
  const thr = Number(src.threshold);
  return {
    enabled: !!src.enabled,
    faceEnabled: !!src.faceEnabled,
    pinEnabled: !!src.pinEnabled,
    periodicEnabled: src.periodicEnabled !== false,
    intervalSec: interval,
    lockWhenAbsent: !!src.lockWhenAbsent,
    threshold: Number.isFinite(thr) && thr >= 0.35 && thr <= 0.72 ? thr : DEFAULT_CFG.threshold,
  };
}

function createFaceGuard({ ipcMain, settings, safeStorage, powerMonitor, getDashView, onLockChange }) {
  let locked = false;
  let lockReason = '';
  let failCount = 0;
  let cooldownUntil = 0;

  function loadConfig() {
    return sanitizeConfig(settings.get('faceLock'));
  }

  function saveConfig(next) {
    const clean = sanitizeConfig(next);
    settings.set('faceLock', clean);
    return clean;
  }

  function readVault() {
    try {
      if (!fs.existsSync(VAULT_FILE)) return { descriptors: [], pin: null };
      const raw = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8'));
      if (!raw || typeof raw !== 'object') return { descriptors: [], pin: null };
      if (raw.enc && safeStorage && safeStorage.isEncryptionAvailable()) {
        const plain = safeStorage.decryptString(Buffer.from(raw.enc, 'base64'));
        const parsed = JSON.parse(plain);
        return {
          descriptors: Array.isArray(parsed.descriptors) ? parsed.descriptors : [],
          pin: parsed.pin && typeof parsed.pin === 'object' ? parsed.pin : null,
        };
      }
      if (raw.plain && typeof raw.plain === 'object') {
        return {
          descriptors: Array.isArray(raw.plain.descriptors) ? raw.plain.descriptors : [],
          pin: raw.plain.pin && typeof raw.plain.pin === 'object' ? raw.plain.pin : null,
        };
      }
    } catch {}
    return { descriptors: [], pin: null };
  }

  function writeVault(data) {
    fs.mkdirSync(ORBITERM_DIR, { recursive: true });
    const payload = {
      descriptors: Array.isArray(data.descriptors) ? data.descriptors : [],
      pin: data.pin || null,
    };
    let out;
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      const enc = safeStorage.encryptString(JSON.stringify(payload)).toString('base64');
      out = { v: 1, enc };
    } else {
      out = { v: 1, plain: payload };
    }
    fs.writeFileSync(VAULT_FILE, JSON.stringify(out), { encoding: 'utf8', mode: 0o600 });
  }

  function stateOf() {
    const cfg = loadConfig();
    const v = readVault();
    const hasFace = v.descriptors.length > 0;
    const hasPin = !!(v.pin && v.pin.salt && v.pin.hash);
    const activeFace = cfg.enabled && cfg.faceEnabled && hasFace;
    const activePin = cfg.enabled && cfg.pinEnabled && hasPin;
    return {
      ...cfg,
      hasFace,
      faceCount: v.descriptors.length,
      hasPin,
      canLock: activeFace || activePin,
      locked,
      reason: lockReason,
    };
  }

  function pushState() {
    const st = stateOf();
    const dv = getDashView && getDashView();
    if (dv && !dv.webContents.isDestroyed()) {
      try { dv.webContents.send('face:state', st); } catch {}
    }
    return st;
  }

  function setLocked(nextLocked, reason = '') {
    const st = stateOf();
    const want = !!nextLocked && st.canLock;
    const changed = locked !== want || (want && reason && reason !== lockReason);
    locked = want;
    lockReason = want ? String(reason || 'F-Term kilitli') : '';
    if (!want) {
      failCount = 0;
      cooldownUntil = 0;
    }
    if (changed && onLockChange) {
      try { onLockChange(locked, lockReason); } catch {}
    }
    return pushState();
  }

  // Start locked on app launch if Face Lock is enabled and at least one method is configured
  function armAtLaunch() {
    const st = stateOf();
    if (st.canLock) setLocked(true, 'Başlangıç doğrulaması');
  }

  const onSystemUnlock = () => {
    const st = stateOf();
    if (st.canLock && !locked) setLocked(true, 'Oturum uyandı · doğrulama gerekli');
  };
  if (powerMonitor) powerMonitor.on('unlock-screen', onSystemUnlock);

  const isDashSender = (e) => {
    const dv = getDashView && getDashView();
    return !!dv && !dv.webContents.isDestroyed() && e.sender === dv.webContents;
  };

  ipcMain.handle('face:getState', (e) => {
    if (!isDashSender(e)) return null;
    return stateOf();
  });

  ipcMain.handle('face:getDescriptors', (e) => {
    if (!isDashSender(e)) return [];
    const v = readVault();
    return v.descriptors;
  });

  ipcMain.handle('face:setConfig', (e, partial) => {
    if (!isDashSender(e)) return { ok: false };
    if (locked) return { ok: false, error: 'Kilitliyken ayar değiştirilemez.' };
    const cur = loadConfig();
    const next = saveConfig({ ...cur, ...(partial && typeof partial === 'object' ? partial : {}) });
    if (!next.enabled && locked) setLocked(false, '');
    return { ok: true, state: pushState() };
  });

  ipcMain.handle('face:saveDescriptors', (e, list) => {
    if (!isDashSender(e)) return { ok: false };
    if (locked) return { ok: false, error: 'Önce kilidi açın.' };
    if (!Array.isArray(list) || !list.length || list.length > 6) {
      return { ok: false, error: 'Geçersiz yüz verisi.' };
    }
    const clean = [];
    for (const vec of list) {
      if (!Array.isArray(vec) || vec.length !== 128) return { ok: false, error: '128-boyutlu yüz vektörü bekleniyor.' };
      const nums = vec.map((n) => Number(n));
      if (nums.some((n) => !Number.isFinite(n))) return { ok: false, error: 'Bozuk yüz verisi.' };
      clean.push(nums);
    }
    const v = readVault();
    v.descriptors = clean;
    writeVault(v);
    const cur = loadConfig();
    saveConfig({ ...cur, enabled: true, faceEnabled: true });
    return { ok: true, state: pushState() };
  });

  ipcMain.handle('face:clearFace', (e) => {
    if (!isDashSender(e)) return { ok: false };
    if (locked) return { ok: false, error: 'Önce kilidi açın.' };
    const v = readVault();
    v.descriptors = [];
    writeVault(v);
    const cur = loadConfig();
    saveConfig({ ...cur, faceEnabled: false });
    return { ok: true, state: pushState() };
  });

  ipcMain.handle('face:setPin', (e, rawPin) => {
    if (!isDashSender(e)) return { ok: false };
    if (locked) return { ok: false, error: 'Önce kilidi açın.' };
    const pin = String(rawPin || '').trim();
    if (!/^\d{4,6}$/.test(pin)) return { ok: false, error: 'PIN 4 ile 6 rakam arasında olmalı.' };
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(pin, salt, 32).toString('hex');
    const v = readVault();
    v.pin = { salt, hash };
    writeVault(v);
    const cur = loadConfig();
    saveConfig({ ...cur, enabled: true, pinEnabled: true });
    return { ok: true, state: pushState() };
  });

  ipcMain.handle('face:clearPin', (e) => {
    if (!isDashSender(e)) return { ok: false };
    if (locked) return { ok: false, error: 'Önce kilidi açın.' };
    const v = readVault();
    v.pin = null;
    writeVault(v);
    const cur = loadConfig();
    saveConfig({ ...cur, pinEnabled: false });
    return { ok: true, state: pushState() };
  });

  ipcMain.handle('face:verifyPin', (e, rawPin) => {
    if (!isDashSender(e)) return { ok: false };
    const now = Date.now();
    if (now < cooldownUntil) {
      const wait = Math.ceil((cooldownUntil - now) / 1000);
      return { ok: false, error: `Çok fazla deneme. ${wait} sn bekleyin.` };
    }
    const pin = String(rawPin || '').trim();
    const v = readVault();
    if (!v.pin || !v.pin.salt || !v.pin.hash) return { ok: false, error: 'PIN ayarlı değil.' };
    const derived = crypto.scryptSync(pin, v.pin.salt, 32);
    const stored = Buffer.from(v.pin.hash, 'hex');
    const match = derived.length === stored.length && crypto.timingSafeEqual(derived, stored);
    if (!match) {
      failCount += 1;
      if (failCount >= 5) {
        cooldownUntil = Date.now() + 15_000;
        failCount = 0;
        return { ok: false, error: '5 hatalı PIN. 15 sn bekleyin.' };
      }
      return { ok: false, error: `Hatalı PIN (${failCount}/5).` };
    }
    setLocked(false, '');
    return { ok: true, state: stateOf() };
  });

  ipcMain.handle('face:verifyFace', (e, candidates) => {
    if (!isDashSender(e)) return { ok: false };
    const cfg = loadConfig();
    if (!cfg.faceEnabled) return { ok: false, error: 'Yüz tanıma kapalı.' };
    const v = readVault();
    if (!Array.isArray(v.descriptors) || !v.descriptors.length) return { ok: false, error: 'Kayıtlı yüz yok.' };
    if (!Array.isArray(candidates) || !candidates.length) return { ok: false, error: 'Yüz algılanamadı.' };
    const threshold = Number(cfg.threshold) || 0.54;
    let best = Infinity;
    for (const cand of candidates) {
      if (!Array.isArray(cand) || cand.length !== 128) continue;
      for (const saved of v.descriptors) {
        if (!Array.isArray(saved) || saved.length !== 128) continue;
        let sum = 0;
        for (let i = 0; i < 128; i++) {
          const d = Number(cand[i]) - Number(saved[i]);
          sum += d * d;
        }
        const dist = Math.sqrt(sum);
        if (dist < best) best = dist;
      }
    }
    if (best <= threshold) {
      setLocked(false, '');
      return { ok: true, dist: best, state: stateOf() };
    }
    return { ok: false, dist: best, error: 'Yüz eşleşmedi. Erişim reddedildi.' };
  });

  ipcMain.handle('face:setLocked', (e, nextLocked, reason) => {
    if (!isDashSender(e)) return { ok: false };
    // Renderer may only lock; unlocking must go through verifyPin or verifyFace in main process.
    if (!nextLocked && locked) return { ok: false, error: 'Doğrulama gerekli.', state: stateOf() };
    return { ok: true, state: setLocked(!!nextLocked, reason || '') };
  });

  return {
    isLocked: () => locked,
    state: stateOf,
    setLocked,
    armAtLaunch,
    stop() {
      if (powerMonitor) powerMonitor.removeListener('unlock-screen', onSystemUnlock);
    },
  };
}

module.exports = { createFaceGuard };
