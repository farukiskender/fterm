'use strict';

// Offline-only stub: all cloud, profile, leaderboard, notifications, and sync features disabled.
function createCloud() {
  const offline = async () => ({ error: 'offline' });
  return {
    start: () => {},
    stop: () => {},
    kick: () => {},
    json: () => ({ signedIn: false, offline: true }),
    handle: () => false,
    api: offline,
    social: offline,
    appCall: offline,
    notesTicket: async () => null,
    fileData: async () => null,
  };
}

module.exports = { createCloud };
