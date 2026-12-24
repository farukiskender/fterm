'use strict';
// Breaks minimize/restore/show/hide window loops before they freeze Windows.
const SPAN_MS = 2000;
const CAP = 6;
const HOLD_MS = 5000;

function createLoopBreaker({ now = Date.now, span = SPAN_MS, cap = CAP, hold = HOLD_MS } = {}) {
  const seen = new WeakMap();
  function note(key) {
    if (!key || typeof key !== 'object') return false;
    let s = seen.get(key);
    if (!s) seen.set(key, (s = { times: [], until: 0 }));
    const t = now();
    s.times = s.times.filter((x) => t - x < span);
    s.times.push(t);
    if (s.times.length <= cap) return false;
    const starts = t >= s.until;
    s.until = t + hold;
    return starts;
  }
  function held(key) {
    const s = key && typeof key === 'object' ? seen.get(key) : null;
    return !!s && now() < s.until;
  }
  return { note, held };
}

module.exports = { createLoopBreaker, SPAN_MS, CAP, HOLD_MS };
