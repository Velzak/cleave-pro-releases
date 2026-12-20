'use strict';
// Update checks for the installed app: asks GitHub (the public releases repo named in package.json "build.publish") whether a newer version exists,
// tells the page, and downloads/installs it only when the person says so. Nothing is downloaded without a click.
//
// The page never talks to the network: it only sees the small state object below, over the update:* channels.
// Tests and local experiments can point the check at their own folder or server with CLEAVE_UPDATE_URL (a plain "generic" feed: latest.yml + installer).
const { app } = require('electron');

const FIRST_CHECK_MS = 15 * 1000;          // not at launch: the editor should be usable first
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000; // and again every four hours while it stays open

const plain = (notes) => {
  if (!notes) return '';
  const text = Array.isArray(notes) ? notes.map((n) => `${n.version ? `${n.version}: ` : ''}${n.note || ''}`).join('\n\n') : String(notes);
  return text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
};

// deps: { getWindow, log, beforeInstall } where beforeInstall() lets the main process stop asking "close anyway?" so the app can quit.
function setupUpdater({ getWindow, log, beforeInstall }) {
  const feed = process.env.CLEAVE_UPDATE_URL || '';
  const enabled = app.isPackaged || !!feed;
  const state = { enabled, state: 'idle', current: app.getVersion(), version: null, notes: '', percent: 0, message: '', manual: false, checkedAt: null };
  const push = () => { const w = getWindow(); if (w && !w.isDestroyed()) w.webContents.send('update:status', { ...state }); };
  const set = (patch) => { Object.assign(state, patch); push(); };

  if (!enabled) {
    state.message = 'Updates are only checked in the installed app.';
    return { state: () => ({ ...state }), check: async () => ({ ...state }), download: async () => ({ ...state }), install: () => false };
  }

  const { autoUpdater } = require('electron-updater'); // loaded only when needed
  const oneLine = (m) => String((m && m.message) || m).split('\n')[0].slice(0, 240); // electron-updater can dump a whole HTTP response: keep the log short
  autoUpdater.logger = { info: (m) => log('updater', oneLine(m)), warn: (m) => log('updater warn', oneLine(m)), error: (m) => log('updater error', oneLine(m)), debug: () => {} };
  autoUpdater.autoDownload = false;          // ask first
  autoUpdater.autoInstallOnAppQuit = true;   // once downloaded, closing the editor finishes the update
  autoUpdater.allowDowngrade = false;
  autoUpdater.allowPrerelease = false;
  if (feed) { autoUpdater.forceDevUpdateConfig = true; autoUpdater.setFeedURL({ provider: 'generic', url: feed }); }

  autoUpdater.on('checking-for-update', () => set({ state: 'checking', message: '' }));
  autoUpdater.on('update-available', (info) => set({ state: 'available', version: info.version, notes: plain(info.releaseNotes), percent: 0, message: '', checkedAt: Date.now() }));
  autoUpdater.on('update-not-available', () => set({ state: 'none', version: null, notes: '', message: '', checkedAt: Date.now() }));
  autoUpdater.on('download-progress', (p) => set({ state: 'downloading', percent: Math.max(0, Math.min(100, Math.round(p.percent || 0))) }));
  autoUpdater.on('update-downloaded', (info) => set({ state: 'ready', version: info.version, percent: 100, message: '' }));
  autoUpdater.on('error', (e) => {
    log('updater error', oneLine(e));
    // A failed background check is not worth interrupting anyone: it only shows when the person asked for the check or for the download.
    if (state.state === 'downloading') set({ state: 'available', percent: 0, message: 'The download failed. Check your internet connection and try again.' });
    else set({ state: 'error', message: state.manual ? 'Could not check for updates. Check your internet connection and try again.' : '' });
  });

  async function check(manual = false) {
    if (state.state === 'checking' || state.state === 'downloading' || state.state === 'ready') return { ...state };
    state.manual = !!manual;
    try { await autoUpdater.checkForUpdates(); } catch (e) { /* the 'error' event above has already recorded it */ }
    return { ...state };
  }
  async function download() {
    if (state.state !== 'available') return { ...state };
    set({ state: 'downloading', percent: 0, message: '' });
    try { await autoUpdater.downloadUpdate(); } catch (e) { /* 'error' event handles the message */ }
    return { ...state };
  }
  function install() {
    if (state.state !== 'ready') return false;
    beforeInstall();
    setImmediate(() => autoUpdater.quitAndInstall(true, true)); // silent installer, then start the new version
    return true;
  }

  setTimeout(() => check(false), FIRST_CHECK_MS).unref();
  setInterval(() => check(false), CHECK_EVERY_MS).unref();
  return { state: () => ({ ...state }), check, download, install };
}

module.exports = { setupUpdater };
