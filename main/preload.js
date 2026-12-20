'use strict';
// The only door between the page and the main process: a short whitelist of channels.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set([
  'app:ready', 'app:paths', 'app:setTitle', 'app:forceClose', 'app:capturePage',
  'dialog:openMedia', 'dialog:openLut',
  'media:import', 'media:waveform',
  'project:open', 'project:save',
  'effects:list', 'effects:import', 'effects:openFolder',
  'lut:read',
  'export:start', 'export:frame', 'export:finish', 'export:cancel',
  'file:writeImage',
  'voiceover:save',
  'settings:get', 'settings:set',
  'update:state', 'update:check', 'update:download', 'update:install',
  'control:reply',
]);
const ON = new Set(['control:request', 'app:close-request', 'update:status']);

// The saved settings arrive on the command line (main reads settings.json before it makes the window), so the page can pick its theme
// and font in the very first paint without waiting for an IPC round trip. Only the two known values are passed on.
const THEMES = ['dark', 'light', 'system'], FONTS = ['default', 'minecraft'];
function bootSettings() {
  let o = {};
  try { const a = process.argv.find((x) => x.startsWith('--cleave-settings=')); if (a) o = JSON.parse(a.slice('--cleave-settings='.length)); } catch { /* use defaults */ }
  return { theme: THEMES.includes(o.theme) ? o.theme : 'dark', font: FONTS.includes(o.font) ? o.font : 'default' };
}

contextBridge.exposeInMainWorld('casimo', {
  boot: bootSettings(),
  pathForFile: (file) => webUtils.getPathForFile(file),
  invoke(channel, ...args) {
    if (!INVOKE.has(channel)) return Promise.reject(new Error(`Blocked channel: ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  },
  on(channel, cb) {
    if (!ON.has(channel)) throw new Error(`Blocked channel: ${channel}`);
    const h = (_e, ...a) => cb(...a);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
});
