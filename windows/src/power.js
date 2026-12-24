'use strict';

// Power save, the Mac app's PowerSaver.swift: the dashboard's map draws fewer and smaller frames, in front too, and its
// cinematic camera doesn't start on its own (QUALITY in orbit/index.js). Off unless asked for, on battery too: the
// switch on the map turns it on or off, and it comes on by itself below 20% on battery or while Windows' Energy Saver
// (Battery saver before Windows 11 24H2, the Mac's Low Power Mode) is on, unless Settings · POWER says no. Turned off by
// hand while it was on by itself, it stays off until the battery is no longer low (the PC charges).
//
// main.js says when the PC goes on battery or back on the adapter (powerMonitor), and runaways.js's PowerShell reads
// the battery's charge and the saver with every reading (`read`): Electron tells neither.

const os = require('node:os');

// Below this charge (%), on battery, power save comes on by itself.
const THRESHOLD = 20;

// What Windows calls its saver: Energy Saver since Windows 11 24H2 (build 26100), Battery saver before.
const SAVER = Number(os.release().split('.')[2]) >= 26100 ? 'Energy Saver' : 'Battery Saver';

// - settings: main.js's { get, set } (the switch and Settings' row are kept there, under the Mac's names)
// - onBattery(): is the PC running on its battery now
// - onChange(): anything the page shows changed (the battery's charge too)
function createPowerSaver({ settings, onBattery = () => false, onChange = () => {} }) {
  // 3-mode power state: 'normal' | 'ps' (Power Save) | 'ups' (Ultra Power Save)
  const validMode = (v) => (v === 'normal' || v === 'ps' || v === 'ups' ? v : null);
  let chosen = validMode(settings.get('powerMode')) || (settings.get('powerSave') === true ? 'ps' : 'normal');
  let auto = settings.get('powerSaveAuto') !== false;
  let automatic = 'normal';
  let dismissed = false;
  let charge = null;
  let saver = false;
  let battery = null;
  let lowPower = false;
  let sent = '';

  const RANK = { normal: 0, ps: 1, ups: 2 };
  const mode = () => (RANK[chosen] >= RANK[automatic] ? chosen : automatic);
  const on = () => mode() !== 'normal';
  const isUltra = () => mode() === 'ups';

  function choose(value) {
    const next = validMode(value) || (value === true ? 'ps' : 'normal');
    chosen = next;
    settings.set('powerMode', chosen);
    settings.set('powerSave', chosen !== 'normal');
    if (next === 'normal' && automatic !== 'normal') {
      automatic = 'normal';
      dismissed = true;
    }
    changed();
  }

  function setAuto(value) {
    auto = !!value;
    settings.set('powerSaveAuto', auto);
    update();
  }

  function read(r) {
    charge = Number.isInteger(r && r.charge) && r.charge >= 0 && r.charge <= 100 ? r.charge : null;
    saver = !!(r && r.saver);
    update();
  }

  function update() {
    const bat = onBattery();
    battery = bat ? charge : null;
    lowPower = saver;
    const critical = battery !== null && battery < THRESHOLD;
    const want = critical ? 'ups' : (bat || lowPower ? 'ps' : 'normal');
    if (want === 'normal') dismissed = false;
    automatic = auto && !dismissed ? want : 'normal';
    changed();
  }

  function changed() {
    const now = json();
    if (now === sent) return;
    sent = now;
    try {
      onChange();
    } catch (e) {
      console.error('power: onChange', e);
    }
  }

  function json() {
    const m = mode();
    return JSON.stringify({ auto, automatic: automatic !== 'normal', automaticMode: automatic, battery, chosen, lowPower, mode: m, on: m !== 'normal', ultra: m === 'ups', saver: SAVER, threshold: THRESHOLD });
  }

  return { mode, on, isUltra, choose, setAuto, read, update, json };
}

module.exports = { createPowerSaver };
