'use strict';

// Bridge between the overlay UI (picker, shortcuts, worktree sheets) and main.js's overlay handler.
(() => {
  const post = (body) => window.webkit.messageHandlers.overlay.postMessage(body);

  window.API = {
    ready: () => post({ type: 'ready' }),
    done: () => post({ type: 'done' }),
    newTerminal: (dir, name, told, account) => post({ type: 'newTerminal', dir, name, told, account }),
    places: () => post({ type: 'places' }),
    listDir: (path) => post({ type: 'listDir', path }),
    gitInfo: (path) => post({ type: 'gitInfo', path }),
    claudeAccounts: (dir) => post({ type: 'claudeAccounts', dir }),
    getSlots: (around) => post({ type: 'getSlots', ...(around ? { set: around } : {}) }),
    saveSlots: (slots, around) => post({ type: 'saveSlots', slots, ...(around ? { set: around } : {}) }),
    worktreeOpen: (open, ai, moving, account) => post({ type: 'worktreeOpen', open, ai, moving, account }),
    worktreeInfo: (dir) => post({ type: 'worktreeInfo', dir }),
    worktreeCreate: (dir, name, ai) => post({ type: 'worktreeCreate', dir, name, ai }),
    revealFolder: (path) => post({ type: 'revealFolder', path }),
    shipInfo: (top, kind) => post({ type: 'shipInfo', top, kind }),
    shipCreatePR: (top, title, body, into) => post({ type: 'shipCreatePR', top, title, body, into }),
    shipMerge: (top, message) => post({ type: 'shipMerge', top, message }),
    shipMergePR: (top, number, sha, method) => post({ type: 'shipMergePR', top, number, sha, method }),
    shipPushBase: (top) => post({ type: 'shipPushBase', top }),
    shipDelete: (top, deleteBranch, force, ids, sha) => post({ type: 'shipDelete', top, deleteBranch: !!deleteBranch, force: !!force, ids: ids || [], sha: sha || '' }),
    shipAsk: (prompt, sid) => post({ type: 'shipAsk', prompt, sid }),
    shipCopy: (text) => post({ type: 'shipCopy', text }),
    shipOpenURL: (top, url) => post({ type: 'shipOpenURL', top, url }),
    shipShowChanges: (top) => post({ type: 'shipShowChanges', top }),
    shipShowChat: (sid) => post({ type: 'shipShowChat', sid }),
  };
})();
