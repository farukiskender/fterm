'use strict';
// The pages were written for WKWebView on the Mac: they call the app through window.webkit.messageHandlers.<name>
// .postMessage(body), a promise where the Mac's handler replies, and they get a few values the Mac sets before they
// load (the terminals' font, the messages panel's role and friend). This gives them the same over Electron's IPC, so
// they run unchanged, and inserts the theme's colours before they draw (and again when the theme changes).
const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

const boot = ipcRenderer.sendSync('atl:boot') || {};

// Viktoria's window (main.js's atl:boot says so) gets her own line and nothing else: no other handler, no terminal
// channels, no Ring.
const full = !boot.mascot;
const handlers = {};
// `mcp`: Settings > Claude, the local MCP server (mcp.js); `notesai`: Settings > Privacy > AI tools and my notes
// (notesai.js); `keys`: Settings › Shortcuts (shortcuts.js); `claudeAccounts`: Settings › Claude's accounts and the top bar's
// limits popover (claudeaccounts.js). main.js answers them for the dashboard's page only.
for (const name of full
  ? ['radar', 'cloud', 'git', 'theme', 'overlay', 'messages', 'savers', 'chats', 'archive', 'trash', 'spend', 'files', 'notes', 'noteWindow', 'feed', 'mcp', 'notesai', 'keys', 'claudeAccounts']
  : ['mascot']) {
  handlers[name] = { postMessage: (body) => ipcRenderer.invoke('atl:post', name, body) };
}
// Settings › Claude shows the app's own words when a request is refused ("A chat is running with this account. End it
// first."), as the Mac's reply does, without Electron's "Error invoking remote method 'atl:post': Error: " before them.
if (handlers.claudeAccounts) {
  handlers.claudeAccounts = {
    postMessage: (body) =>
      ipcRenderer.invoke('atl:post', 'claudeAccounts', body).catch((e) => {
        throw new Error(String((e && e.message) || e).replace(/^Error invoking remote method '[^']*': (?:Error: )?/, ''));
      }),
  };
}
contextBridge.exposeInMainWorld('webkit', { messageHandlers: handlers });
// The pages name the computer and the command key by it ("this PC", Ctrl+).
contextBridge.exposeInMainWorld('__platform', process.platform);
// This app shares notes (notessync.js): social.js shows the shared notes' invites, as on the Mac (the corner notice, the bell,
// the notes board). Every page with the full set of handlers, as the notices and chat panels have their own social.js.
if (full) contextBridge.exposeInMainWorld('__notesSharing', true);
// The terminal look is set by a function run in the page's own world: exposeInMainWorld would hand the page a frozen
// object, and fonts.js assigns window.__terminalLook.font when the family changes.
if (boot.look) contextBridge.executeInMainWorld({ func: (look) => { window.__terminalLook = { ...look }; }, args: [boot.look] });
// A terminal window's text size (main.js's termFontSize), before it draws its first line.
if (boot.termFont) contextBridge.exposeInMainWorld('__termFont', boot.termFont);
// Its font family when one is picked in Settings (termfont.js); empty, the page's own stack.
if (boot.termFamily) contextBridge.exposeInMainWorld('__termFamily', boot.termFamily);
// Her page learns where her downloaded pak is only when it is there (mascotasset.js serves it to her window alone).
if (boot.mascot && boot.pak) contextBridge.exposeInMainWorld('__viktoriaPak', 'viktoria://pak');
if (boot.role) contextBridge.exposeInMainWorld('__MESSAGES_ROLE__', boot.role);
if (boot.friend) contextBridge.exposeInMainWorld('__MESSAGES_FRIEND__', boot.friend);
// Only the dashboard's page: its notes open in windows of their own and its community feed is drawn by a window of its own.
if (boot.dashboard) {
  contextBridge.exposeInMainWorld('__noteWindows', true);
  contextBridge.exposeInMainWorld('__nativeFeed', true);
}
// Staging's demo for screenshots (main.js's DEMO): web/app.js shows four made-up projects and nothing real.
if (boot.demo) contextBridge.exposeInMainWorld('__DEMO__', true);
if (boot.noteWindow) contextBridge.exposeInMainWorld('__NOTE_WINDOW__', boot.noteWindow);
// The chat window's size as it was left, without the ring for its glow (main.js's chatWindowSize), or null the first time.
if (boot.role === 'chat') contextBridge.exposeInMainWorld('__CHAT_SIZE__', boot.chatSize || null);
// A terminal window: the keys the app takes there and the Esc swap (shortcuts.js); changes come on term:keys.
if (boot.keys) contextBridge.exposeInMainWorld('__keys', boot.keys);
if (boot.chatId) contextBridge.exposeInMainWorld('__chatId', boot.chatId);
if (boot.alertWin) {
  contextBridge.exposeInMainWorld('humanAlert', {
    onList: (cb) => ipcRenderer.on('alert:list', (_e, payload) => cb(payload)),
    action: (msg) => ipcRenderer.send('alert:action', msg),
  });
}

// A terminal window's line to its shell (pages/terminal.js): only its own channels.
const TERM = /^term:/;
if (full) {
  contextBridge.exposeInMainWorld('atl', {
    send: (channel, data) => TERM.test(channel) && ipcRenderer.send(channel, data),
    on: (channel, fn) => TERM.test(channel) && ipcRenderer.on(channel, (_e, data) => fn(data)),
    // A question with an answer (which of a line's pieces are files).
    ask: (channel, data) => (TERM.test(channel) ? ipcRenderer.invoke(channel, data) : Promise.reject(new Error('not a terminal channel'))),
    // Where a file dropped on the terminal is on disk, for its path to be pasted (the Mac's performDragOperation):
    // Electron's webUtils, as a File's own path is gone. Empty for anything that isn't a file on disk.
    pathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file) || '';
      } catch {
        return '';
      }
    },
  });
  contextBridge.exposeInMainWorld('tracker', {
    summary: (days = 7) => ipcRenderer.invoke('tracker:summary', days),
    day: (dateStr) => ipcRenderer.invoke('tracker:day', dateStr),
    export: (range) => ipcRenderer.invoke('tracker:export', range),
    projects: () => ipcRenderer.invoke('tracker:projects'),
    saveProjects: (list) => ipcRenderer.invoke('tracker:saveProjects', list),
    setChatProject: (chatId, projectName) => ipcRenderer.invoke('tracker:setChatProject', chatId, projectName),
    gitStats: () => ipcRenderer.invoke('tracker:gitStats'),
    onProjectsChanged: (fn) => typeof fn === 'function' && ipcRenderer.on('tracker:projectsChanged', (_e, data) => fn(data)),
  });

  if (boot.dashboard) {
    contextBridge.exposeInMainWorld('db', {
      listConnections: () => ipcRenderer.invoke('db:listConnections'),
      saveConnection: (conn) => ipcRenderer.invoke('db:saveConnection', conn),
      deleteConnection: (id) => ipcRenderer.invoke('db:deleteConnection', id),
      connect: (id) => ipcRenderer.invoke('db:connect', id),
      disconnect: (id, reason) => ipcRenderer.invoke('db:disconnect', id, reason),
      disconnectAll: (reason) => ipcRenderer.invoke('db:disconnectAll', reason),
      getSessionStates: () => ipcRenderer.invoke('db:getSessionStates'),
      onStatusChanged: (fn) => {
        if (typeof fn !== 'function') return () => {};
        const handler = (_e, data) => fn(data);
        ipcRenderer.on('db:statusChanged', handler);
        return () => ipcRenderer.removeListener('db:statusChanged', handler);
      },
      testConnection: (conn) => ipcRenderer.invoke('db:testConnection', conn),
      listTables: (conn) => ipcRenderer.invoke('db:listTables', conn),
      getColumns: (conn, tableName, schema) => ipcRenderer.invoke('db:getColumns', conn, tableName, schema),
      getSchemaGraph: (conn) => ipcRenderer.invoke('db:getSchemaGraph', conn),
      runQuery: (conn, sql) => ipcRenderer.invoke('db:runQuery', conn, sql),
      dropTable: (conn, tableName, schema, tableType) => ipcRenderer.invoke('db:dropTable', conn, tableName, schema, tableType),
      exportBackup: (conn, filePath) => ipcRenderer.invoke('db:exportBackup', conn, filePath),
      restoreBackup: (conn, filePath) => ipcRenderer.invoke('db:restoreBackup', conn, filePath),
      pickFile: (filters) => ipcRenderer.invoke('db:pickFile', filters),
      saveFile: (defaultName, filters) => ipcRenderer.invoke('db:saveFile', defaultName, filters),
    });

    contextBridge.exposeInMainWorld('uiPin', {
      setMode: (enabled, rect) => ipcRenderer.invoke('ui:setPinMode', enabled, rect),
      setPaused: (paused) => ipcRenderer.invoke('ui:pinPause', paused),
      onUnpinned: (fn) => typeof fn === 'function' && ipcRenderer.on('ui:unpinned', () => fn()),
    });

    contextBridge.exposeInMainWorld('agentPrefs', {
      get: () => ipcRenderer.invoke('ui:getAgentPrefs'),
      set: (prefs) => ipcRenderer.invoke('ui:setAgentPrefs', prefs),
    });

    contextBridge.exposeInMainWorld('humanAlerts', {
      getPrefs: () => ipcRenderer.invoke('alerts:getPrefs'),
      setPrefs: (prefs) => ipcRenderer.invoke('alerts:setPrefs', prefs),
      test: () => ipcRenderer.invoke('alerts:test'),
    });

    contextBridge.exposeInMainWorld('faceGuard', {
      getState: () => ipcRenderer.invoke('face:getState'),
      getDescriptors: () => ipcRenderer.invoke('face:getDescriptors'),
      setConfig: (partial) => ipcRenderer.invoke('face:setConfig', partial),
      saveDescriptors: (list) => ipcRenderer.invoke('face:saveDescriptors', list),
      clearFace: () => ipcRenderer.invoke('face:clearFace'),
      setPin: (pin) => ipcRenderer.invoke('face:setPin', pin),
      clearPin: () => ipcRenderer.invoke('face:clearPin'),
      verifyPin: (pin) => ipcRenderer.invoke('face:verifyPin', pin),
      verifyFace: (candidates) => ipcRenderer.invoke('face:verifyFace', candidates),
      setLocked: (locked, reason) => ipcRenderer.invoke('face:setLocked', locked, reason),
      onState: (cb) => ipcRenderer.on('face:state', (_e, st) => cb(st)),
    });

    contextBridge.exposeInMainWorld('ext', {
      list: () => ipcRenderer.invoke('ext:list'),
      search: (query) => ipcRenderer.invoke('ext:search', query),
      install: (item) => ipcRenderer.invoke('ext:install', item),
      uninstall: (id) => ipcRenderer.invoke('ext:uninstall', id),
      toggleBuiltin: (key, enabled) => ipcRenderer.invoke('ext:toggleBuiltin', key, enabled),
    });

    contextBridge.exposeInMainWorld('vsc', {
      pickFolder: () => ipcRenderer.invoke('vsc:pickFolder'),
      listDir: (dirPath) => ipcRenderer.invoke('vsc:listDir', dirPath),
      createFile: (dirPath, name) => ipcRenderer.invoke('vsc:createFile', dirPath, name),
      createFolder: (dirPath, name) => ipcRenderer.invoke('vsc:createFolder', dirPath, name),
      openFile: (filePath, line, cwd) => ipcRenderer.invoke('vsc:openFile', filePath, line, cwd),
      openTerminal: (cwd) => ipcRenderer.invoke('vsc:openTerminal', cwd),
      search: (rootDir, query) => ipcRenderer.invoke('vsc:search', rootDir, query),
    });

    contextBridge.exposeInMainWorld('remote', {
      listProfiles: () => ipcRenderer.invoke('remote:listProfiles'),
      saveProfile: (profile) => ipcRenderer.invoke('remote:saveProfile', profile),
      deleteProfile: (id) => ipcRenderer.invoke('remote:deleteProfile', id),
      testProfile: (profile) => ipcRenderer.invoke('remote:testProfile', profile),
      pickKeyFile: () => ipcRenderer.invoke('remote:pickKeyFile'),
      pickLocalFolder: () => ipcRenderer.invoke('remote:pickLocalFolder'),
      connect: (profileId) => ipcRenderer.invoke('remote:connect', profileId),
      disconnect: (profileId) => ipcRenderer.invoke('remote:disconnect', profileId),
      getSessions: () => ipcRenderer.invoke('remote:getSessions'),
      listRemote: (profileId, remoteDir) => ipcRenderer.invoke('remote:listRemote', profileId, remoteDir),
      statRemote: (profileId, remotePath) => ipcRenderer.invoke('remote:statRemote', profileId, remotePath),
      mkdirRemote: (profileId, remoteDir, name) => ipcRenderer.invoke('remote:mkdirRemote', profileId, remoteDir, name),
      renameRemote: (profileId, oldPath, newPath) => ipcRenderer.invoke('remote:renameRemote', profileId, oldPath, newPath),
      deleteRemote: (profileId, remotePath, isDir) => ipcRenderer.invoke('remote:deleteRemote', profileId, remotePath, isDir),
      chmodRemote: (profileId, remotePath, mode) => ipcRenderer.invoke('remote:chmodRemote', profileId, remotePath, mode),
      listLocal: (localDir) => ipcRenderer.invoke('remote:listLocal', localDir),
      mkdirLocal: (localDir, name) => ipcRenderer.invoke('remote:mkdirLocal', localDir, name),
      renameLocal: (oldPath, newPath) => ipcRenderer.invoke('remote:renameLocal', oldPath, newPath),
      deleteLocal: (localPath, isDir) => ipcRenderer.invoke('remote:deleteLocal', localPath, isDir),
      upload: (profileId, localPath, remoteDir) => ipcRenderer.invoke('remote:upload', profileId, localPath, remoteDir),
      download: (profileId, remotePath, localDir) => ipcRenderer.invoke('remote:download', profileId, remotePath, localDir),
      cancelTransfer: (transferId) => ipcRenderer.invoke('remote:cancelTransfer', transferId),
      openForEdit: (profileId, remotePath) => ipcRenderer.invoke('remote:openForEdit', profileId, remotePath),
      syncEdited: (tmpPath) => ipcRenderer.invoke('remote:syncEdited', tmpPath),
      closeEdit: (tmpPath) => ipcRenderer.invoke('remote:closeEdit', tmpPath),
      openSshTerminal: (profileId, remoteCwd) => ipcRenderer.invoke('remote:openSshTerminal', profileId, remoteCwd),
      onStatus: (cb) => ipcRenderer.on('remote:status', (_e, p) => cb(p)),
      onProgress: (cb) => ipcRenderer.on('remote:progress', (_e, p) => cb(p)),
      onEditSynced: (cb) => ipcRenderer.on('remote:editSynced', (_e, p) => cb(p)),
    });
  }
}

// The Ring: the middle mouse button, anywhere in the app's windows, with Ctrl as it came, or alone (a touchpad's
// three-finger tap can be one: Windows' touchpad settings), or not at all (Settings › Shortcuts, shortcuts.js; its keys,
// Ctrl+K as it came, are the menu's). Neither the page nor the terminal under the pointer gets that press: no orbit
// zoom, no autoscroll, no click sent to the program. Cancelling the pointer press keeps its mouse events from coming.
let wheelPress = false;
let ringMouse = ['ctrl', 'plain', 'off'].includes(boot.ringMouse) ? boot.ringMouse : 'ctrl';
ipcRenderer.on('atl:ringMouse', (_e, mode) => {
  if (['ctrl', 'plain', 'off'].includes(mode)) ringMouse = mode;
});
const swallow = (e) => {
  e.preventDefault();
  e.stopImmediatePropagation();
};
if (full) {
  window.addEventListener('pointerdown', (e) => {
    wheelPress = e.button === 1 && (ringMouse === 'plain' || (ringMouse === 'ctrl' && e.ctrlKey));
    if (!wheelPress) return;
    swallow(e);
    ipcRenderer.send('atl:wheel');
  }, true);
  for (const type of ['mousedown', 'pointerup', 'mouseup', 'auxclick']) {
    window.addEventListener(type, (e) => {
      if (e.button === 1 && wheelPress) swallow(e);
    }, true);
  }
}

// WKWebView draws the Mac's thin overlay scrollbars; Chromium on Windows draws wide light ones, which glare in a dark
// page wherever it left them alone (Source Control's lists). Thin ones in the theme's colours instead: an area that
// hides its own keeps it hidden (its rule is more specific), and the terminal keeps xterm.js's.
webFrame.insertCSS(':where(:not(.xterm *)){scrollbar-width:thin;scrollbar-color:var(--dim2) transparent}', { cssOrigin: 'author' });

// The theme: before the page draws, and again when it changes.
let themeKey = boot.css ? webFrame.insertCSS(boot.css, { cssOrigin: 'author' }) : null;
ipcRenderer.on('atl:theme', (_e, css) => {
  if (themeKey) webFrame.removeInsertedCSS(themeKey);
  themeKey = webFrame.insertCSS(css, { cssOrigin: 'author' });
  window.dispatchEvent(new Event('themechange'));
});
