'use strict';

// Offline-only stub: all cloud, profile, leaderboard, notifications, and sync features disabled.
function createCloud() {
  const offline = async () => ({ error: 'offline' });
  return {
    start: () => {},
    stop: () => {},
    kick: () => {},
    json: () => ({ signedIn: false, offline: true, version: require('../package.json').version }),
    handle: () => ({ error: 'offline' }),
    api: offline,
    social: offline,
    appCall: offline,
    notesTicket: offline,
    fileData: offline,
  };
}

module.exports = { createCloud };
