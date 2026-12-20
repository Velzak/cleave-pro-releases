'use strict';
// Cleave Pro main process: window, app:// protocol, file/media/export IPC, and the local control channel.
// (The app was called Casimo Pro until 2026-12-02. The app:// host name "casimo", the window.casimo bridge and the .casimo project extension are
// kept for compatibility: nothing the user sees depends on them, and projects saved as .casimo still open.)
const { app, BrowserWindow, ipcMain, dialog, protocol, shell, Menu, session, nativeTheme } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = fs.promises;
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const ff = require('./ffmpeg');
const { startControl } = require('./control');
const { setupUpdater } = require('./updater');
const { createSettings, BACKGROUND } = require('./settings');

const APP_ROOT = path.join(__dirname, '..');
const VERSION = require('../package.json').version;

app.setPath('userData', process.env.CLEAVE_USER_DATA || process.env.CASIMO_USER_DATA || path.join(app.getPath('appData'), 'Cleave Pro'));
const USER = app.getPath('userData');
const settings = createSettings(path.join(USER, 'settings.json')); // theme and font; loaded in whenReady, before the window exists
const DIRS = { cache: path.join(USER, 'cache'), effects: path.join(USER, 'effects'), luts: path.join(USER, 'luts'), captures: path.join(USER, 'captures'), tmp: path.join(USER, 'tmp') };

// A throwaway profile (tests) keeps everything inside it, including the default Videos folder that voiceovers fall back to.
if (process.env.CLEAVE_USER_DATA || process.env.CASIMO_USER_DATA) app.setPath('videos', path.join(USER, 'videos'));
// Tests have no microphone: Chromium's fake capture devices give a test tone (and a test picture). The permission handler below still decides who may use them:
// the switch use-fake-ui-for-media-stream is deliberately NOT set, because it skips that handler and would let a test grant a camera.
if (process.env.CLEAVE_FAKE_MIC) app.commandLine.appendSwitch('use-fake-device-for-media-stream');

app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.map((x) => (x instanceof Error ? x.stack : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`;
  try { fs.appendFileSync(path.join(USER, 'main.log'), line); } catch { /* log dir not ready */ }
  if (process.env.CLEAVE_VERBOSE || process.env.CASIMO_VERBOSE) process.stderr.write(line);
}
process.on('uncaughtException', (e) => log('uncaughtException', e));
process.on('unhandledRejection', (e) => log('unhandledRejection', e instanceof Error ? e : String(e)));

// ------------------------------------------------------------ file access allowlist
const norm = (p) => path.resolve(p).toLowerCase();
const allowed = new Set();
const allow = (p) => { if (p) allowed.add(norm(p)); };
const inside = (dir, file) => norm(file).startsWith(norm(dir) + path.sep);
const isAllowed = (file) => allowed.has(norm(file)) || [DIRS.cache, DIRS.effects, DIRS.luts, DIRS.captures].some((d) => inside(d, file));
function allowProjectMedia(json) {
  try { for (const m of JSON.parse(json).media || []) { allow(m.path); allow(m.playPath); } } catch { /* renderer will report a bad file */ }
}

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif', '.gif': 'image/gif',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json', '.glsl': 'text/plain', '.cube': 'text/plain', '.ttf': 'font/ttf', '.woff2': 'font/woff2',
};

function serveFile(file, request) {
  let st;
  try { st = fs.statSync(file); } catch { return new Response('Not found', { status: 404 }); }
  if (!st.isFile()) return new Response('Not found', { status: 404 });
  const size = st.size;
  const headers = { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
  const range = request.headers.get('range');
  if (range && size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === '' && m[2] === '')) return new Response('Bad range', { status: 416, headers: { 'content-range': `bytes */${size}` } });
    let start, end;
    if (m[1] === '') { start = Math.max(0, size - Number(m[2])); end = size - 1; } else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
    if (start > end || start >= size) return new Response('Bad range', { status: 416, headers: { 'content-range': `bytes */${size}` } });
    const body = Readable.toWeb(fs.createReadStream(file, { start, end }));
    return new Response(body, { status: 206, headers: { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) } });
  }
  return new Response(size ? Readable.toWeb(fs.createReadStream(file)) : '', { status: 200, headers: { ...headers, 'content-length': String(size) } });
}

function registerProtocol() {
  protocol.handle('app', (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== 'casimo') return new Response('Not found', { status: 404 });
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'app') {
        const rel = parts.slice(1).map(decodeURIComponent).join('/');
        if (!['renderer', 'core', 'effects'].includes(rel.split('/')[0])) return new Response('Not found', { status: 404 });
        const abs = path.resolve(APP_ROOT, rel);
        if (!abs.startsWith(APP_ROOT + path.sep)) return new Response('Forbidden', { status: 403 });
        return serveFile(abs, request);
      }
      if (parts[0] === 'f' && parts[1]) {
        const abs = path.resolve(decodeURIComponent(parts[1]));
        if (!isAllowed(abs)) return new Response('Forbidden', { status: 403 });
        return serveFile(abs, request);
      }
      return new Response('Not found', { status: 404 });
    } catch (e) { log('protocol', e); return new Response('Error', { status: 500 }); }
  });
}

// ------------------------------------------------------------ window and renderer bridge
let win = null, control = null, updater = null, forceClose = false, rendererReady = false, uiRec = null;
let readyResolve, readyP;
const newReady = () => { readyP = new Promise((r) => { readyResolve = r; }); };
newReady();
const pending = new Map();
let nextId = 1;

function callRenderer(method, params, timeoutMs) {
  return readyP.then(() => new Promise((resolve, reject) => {
    if (!win || win.isDestroyed()) return reject(new Error('The editor window is not open'));
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${method}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    win.webContents.send('control:request', { id, method, params });
  }));
}

async function controlHandler(method, params) {
  if (method === 'main.ping') return { app: 'cleave-pro', version: VERSION, userData: USER, ready: rendererReady };
  if (method === 'main.reload') { // reload the editor page (picks up code changes); unsaved work is discarded
    rendererReady = false; newReady();
    win.webContents.reloadIgnoringCache();
    await readyP;
    return { ok: true };
  }
  if (method === 'captureUi') {
    await readyP;
    // Optional width/height (pixels): render the same layout with more pixels, so UI recordings stay sharp at 4K.
    // The window and the page zoom grow together, so the layout does not change; both are put back afterwards.
    const W = Math.round(Number(params.width) || 0), H = Math.round(Number(params.height) || 0);
    let img, restore = null;
    if (W > 0 && H > 0) {
      const [cw, ch] = win.getContentSize(), zoom = win.webContents.getZoomFactor();
      win.setContentSize(W, H);
      win.webContents.setZoomFactor(zoom * (W / cw));
      restore = () => { win.webContents.setZoomFactor(zoom); win.setContentSize(cw, ch); };
      await new Promise((r) => setTimeout(r, Number(params.settleMs) || 500)); // let the page lay out and the preview redraw
    }
    try { img = await win.webContents.capturePage(); } finally { if (restore) restore(); }
    const size = img.getSize();
    const file = params.path ? path.resolve(params.path) : path.join(DIRS.captures, `ui-${Date.now()}.png`);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, img.toPNG());
    return { path: file, width: size.width, height: size.height };
  }
  // Recording mode: uiBegin enlarges the window once (same layout, more pixels), uiFrame captures it as often as asked, uiEnd puts it back.
  // Together they record the real interface at 4K while other commands (seek, setClip, ...) change the project between frames.
  if (method === 'uiBegin') {
    await readyP;
    if (uiRec) return { ok: true, already: true, width: uiRec.W, height: uiRec.H };
    const W = Math.round(Number(params.width) || 3840), H = Math.round(Number(params.height) || 2160);
    const [cw, ch] = win.getContentSize(), zoom = win.webContents.getZoomFactor();
    win.setContentSize(W, H);
    win.webContents.setZoomFactor(zoom * (W / cw));
    uiRec = { cw, ch, zoom, W, H };
    await new Promise((r) => setTimeout(r, Number(params.settleMs) || 800));
    return { ok: true, width: W, height: H };
  }
  if (method === 'uiFrame') {
    if (!uiRec) throw new Error('Not recording: call uiBegin first');
    if (Number(params.settleMs) > 0) await new Promise((r) => setTimeout(r, Number(params.settleMs)));
    const img = await win.webContents.capturePage();
    const file = path.resolve(params.path);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, params.jpeg ? img.toJPEG(Math.round(Number(params.jpeg)) || 95) : img.toPNG());
    const size = img.getSize();
    return { path: file, width: size.width, height: size.height };
  }
  if (method === 'uiEnd') {
    if (!uiRec) return { ok: true, recording: false };
    const r = uiRec; uiRec = null;
    win.webContents.setZoomFactor(r.zoom); win.setContentSize(r.cw, r.ch);
    return { ok: true, recording: false };
  }
  const long = ['exportVideo', 'importMedia', 'openProject', 'recordVoiceover'].includes(method);
  return callRenderer(method, params, Number(params.timeoutMs) || (long ? 60 * 60 * 1000 : 120 * 1000));
}

// Theme: the window is painted in the right colour before the page draws, and Chromium's own parts (scrollbars, drop-downs)
// follow the same choice. 'system' means Windows decides, and keeps deciding while the app runs.
const windowBackground = () => (BACKGROUND[settings.get().theme] || (nativeTheme.shouldUseDarkColors ? BACKGROUND.dark : BACKGROUND.light));
function applyTheme() {
  nativeTheme.themeSource = settings.get().theme;
  if (win && !win.isDestroyed()) win.setBackgroundColor(windowBackground());
}
nativeTheme.on('updated', () => { if (win && !win.isDestroyed()) win.setBackgroundColor(windowBackground()); });

function createWindow() {
  win = new BrowserWindow({
    width: 1680, height: 960, minWidth: 1100, minHeight: 700, show: false, backgroundColor: windowBackground(), title: 'Cleave Pro', icon: path.join(APP_ROOT, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), additionalArguments: [`--cleave-settings=${JSON.stringify(settings.get())}`], contextIsolation: true, nodeIntegration: false, sandbox: true, autoplayPolicy: 'no-user-gesture-required', spellcheck: false, backgroundThrottling: false },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('before-input-event', (_e, input) => { if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools(); });
  win.webContents.on('console-message', (d) => { if (d.level >= 2) log('renderer', d.level, d.message, `${d.sourceId}:${d.lineNumber}`); }); // level 2 = warning, 3 = error
  win.webContents.on('render-process-gone', (_e, d) => log('render-process-gone', d));
  win.on('close', (e) => {
    if (forceClose || !rendererReady || win.webContents.isCrashed()) return;
    e.preventDefault();
    win.webContents.send('app:close-request');
  });
  win.on('closed', () => { win = null; uiRec = null; });
  win.loadURL('app://casimo/app/renderer/index.html');
  if (process.env.CLEAVE_DEVTOOLS || process.env.CASIMO_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
}

// ------------------------------------------------------------ microphone permission
// The only thing the editor ever asks the system for is the microphone, to record a voiceover. Only our own pages may have it, audio only:
// never a camera or the screen, and nothing else (notifications, geolocation, ...) is granted.
const ours = (url) => /^app:\/\/casimo(\/|$)/.test(String(url || ''));
function setupPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const types = (details && details.mediaTypes) || [];
    callback(permission === 'media' && ours(details && details.requestingUrl) && types.length > 0 && types.every((t) => t === 'audio'));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin, details) => permission === 'media' && ours(origin) && !!details && details.mediaType === 'audio');
}

// ------------------------------------------------------------ IPC
const trusted =(e) => !!(e.senderFrame && /^app:\/\/casimo\//.test(e.senderFrame.url));
function handle(channel, fn) {
  ipcMain.handle(channel, async (e, ...args) => {
    if (!trusted(e)) throw new Error('Untrusted sender');
    try { return await fn(...args); } catch (err) { log(channel, err); throw err; }
  });
}

async function readPack(dir, exts) {
  let names = [];
  try { names = (await fsp.readdir(dir)).filter((n) => exts.includes(path.extname(n).toLowerCase())).sort(); } catch { /* folder not created yet */ }
  const out = [];
  for (const n of names) {
    const file = path.join(dir, n);
    const st = await fsp.stat(file);
    if (st.size > 512 * 1024) continue;
    out.push({ file, text: await fsp.readFile(file, 'utf8') });
  }
  return out;
}
async function listEffects() {
  const luts = [];
  try { for (const n of (await fsp.readdir(DIRS.luts)).sort()) if (/\.cube$/i.test(n)) luts.push({ name: n, path: path.join(DIRS.luts, n) }); } catch { /* none yet */ }
  return { builtin: await readPack(path.join(APP_ROOT, 'effects'), ['.glsl']), user: await readPack(DIRS.effects, ['.glsl', '.frag']), luts };
}

const MEDIA_EXT = ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'wmv', 'flv', 'mts', 'm2ts', 'mxf', 'ts', 'mpg', 'mpeg', '3gp', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma', 'aif', 'aiff', 'ac3', 'png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'tif', 'tiff', 'avif', 'tga'];

function setupIpc() {
  handle('app:ready', () => { rendererReady = true; readyResolve(); return { version: VERSION }; });
  handle('app:paths', () => ({ userData: USER, ...DIRS, appRoot: APP_ROOT }));
  // Interface settings. The page sends only { theme, font }; settings.js checks every value and the file only ever holds known ones.
  handle('settings:get', () => settings.get());
  handle('settings:set', (patch) => { const s = settings.save(patch); applyTheme(); return s; });
  handle('app:setTitle', (t) => { if (win) win.setTitle(String(t)); });
  handle('app:forceClose', () => { forceClose = true; if (win) win.close(); });
  // Updates: the page only sees a state object. The page decides when it is safe to restart (nothing unsaved, no export or recording running).
  handle('update:state', () => updater.state());
  handle('update:check', () => updater.check(true));
  handle('update:download', () => updater.download());
  handle('update:install', () => updater.install());
  handle('app:capturePage', (p = {}) => controlHandler('captureUi', p));

  handle('dialog:openMedia', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import media', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Media', extensions: MEDIA_EXT }, { name: 'All files', extensions: ['*'] }] });
    return r.canceled ? [] : r.filePaths;
  });
  handle('dialog:openLut', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a .cube LUT', properties: ['openFile'], filters: [{ name: '3D LUT', extensions: ['cube'] }] });
    return r.canceled ? null : r.filePaths[0];
  });

  handle('media:import', async (paths) => {
    const out = [];
    for (const p of paths || []) {
      try {
        const info = await ff.describeMedia(String(p), DIRS.cache);
        if (!info.error) { allow(info.path); allow(info.playPath); allow(info.thumb); }
        out.push(info);
      } catch (e) { out.push({ path: String(p), error: String(e.message || e) }); }
    }
    return out;
  });
  handle('media:waveform', async ({ path: p, key }) => ff.waveform(p, DIRS.cache, key));

  // A voiceover: the editor page records the microphone and hands over the bytes. They become a WAV in a Voiceovers folder next to the saved
  // project (or in Videos\Cleave Pro\Voiceovers before the first save), named by the time it was recorded. The folder is chosen here, never by the page.
  handle('voiceover:save', async ({ bytes, mime, projectPath } = {}) => {
    if (!bytes || !bytes.byteLength) throw new Error('The recording is empty: nothing came in from the microphone');
    if (bytes.byteLength > 1024 * 1024 * 1024) throw new Error('The recording is larger than 1 GB');
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ext = /ogg/i.test(String(mime)) ? '.ogg' : /mp4/i.test(String(mime)) ? '.mp4' : '.webm';
    let folder = path.join(app.getPath('videos'), 'Cleave Pro', 'Voiceovers');
    if (projectPath && /\.(cleave|casimo)$/i.test(String(projectPath)) && fs.existsSync(projectPath)) folder = path.join(path.dirname(path.resolve(projectPath)), 'Voiceovers');
    const d = new Date(), p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`;
    let out = path.join(folder, `Voiceover ${stamp}.wav`);
    for (let n = 2; fs.existsSync(out); n++) out = path.join(folder, `Voiceover ${stamp} (${n}).wav`);
    await fsp.mkdir(DIRS.tmp, { recursive: true });
    const raw = path.join(DIRS.tmp, `vo-${crypto.randomBytes(4).toString('hex')}${ext}`);
    try {
      await fsp.writeFile(raw, buf);
      await ff.toWav(raw, out);
      await fsp.rm(raw, { force: true });
    } catch (e) { // never lose a take: keep the raw recording where the user can find it
      const keep = out.replace(/\.wav$/, ` (not converted)${ext}`);
      try { await fsp.mkdir(folder, { recursive: true }); await fsp.rename(raw, keep); } catch { /* the temp copy stays in the tmp folder */ }
      throw new Error(`The recording could not be converted to WAV (${String(e.message || e).slice(0, 200)}). The raw take was kept in ${folder}`);
    }
    allow(out);
    return { path: out, peakDb: await ff.peakDb(out).catch(() => null) };
  });

  handle('project:open', async ({ path: p } = {}) => {
    let file = p;
    if (!file) {
      const r = await dialog.showOpenDialog(win, { title: 'Open project', properties: ['openFile'], filters: [{ name: 'Cleave Pro project', extensions: ['cleave', 'casimo'] }] });   // .casimo: projects saved before the rename
      if (r.canceled) return { canceled: true };
      file = r.filePaths[0];
    }
    const json = await fsp.readFile(file, 'utf8');
    allowProjectMedia(json);
    return { path: file, json };
  });
  handle('project:save', async ({ path: p, json, saveAs, name } = {}) => {
    let file = p;
    if (!file || saveAs) {
      const r = await dialog.showSaveDialog(win, { title: 'Save project', defaultPath: path.join(file ? path.dirname(file) : app.getPath('documents'), `${name || 'Untitled'}.cleave`), filters: [{ name: 'Cleave Pro project', extensions: ['cleave'] }] });
      if (r.canceled) return { canceled: true };
      file = r.filePath;
    }
    if (!/\.(cleave|casimo)$/i.test(file)) file += '.cleave';   // a project opened as .casimo keeps saving to its own file
    JSON.parse(json); // refuse to write something that is not JSON
    const tmp = file + '.tmp';
    await fsp.writeFile(tmp, json);
    await fsp.rename(tmp, file);
    allowProjectMedia(json);
    return { path: file };
  });

  handle('effects:list', listEffects);
  handle('effects:import', async (paths) => {
    let files = paths;
    if (!files || !files.length) {
      const r = await dialog.showOpenDialog(win, { title: 'Import effects or LUTs', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Effects (.glsl) and LUTs (.cube)', extensions: ['glsl', 'frag', 'cube'] }] });
      if (r.canceled) return { imported: [], ...(await listEffects()) };
      files = r.filePaths;
    }
    const imported = [];
    await fsp.mkdir(DIRS.effects, { recursive: true }); await fsp.mkdir(DIRS.luts, { recursive: true });
    for (const f of files) {
      const ext = path.extname(f).toLowerCase();
      if (!['.glsl', '.frag', '.cube'].includes(ext)) throw new Error(`${path.basename(f)}: only .glsl, .frag and .cube files can be imported`);
      const st = await fsp.stat(f);
      if (st.size > (ext === '.cube' ? 64 : 0.5) * 1024 * 1024) throw new Error(`${path.basename(f)} is too large`);
      const dest = path.join(ext === '.cube' ? DIRS.luts : DIRS.effects, path.basename(f));
      await fsp.copyFile(f, dest);
      imported.push(path.basename(f));
    }
    return { imported, ...(await listEffects()) };
  });
  handle('effects:openFolder', async () => { await fsp.mkdir(DIRS.effects, { recursive: true }); await shell.openPath(DIRS.effects); });
  handle('lut:read', async (p) => {
    if (!/\.cube$/i.test(String(p))) throw new Error('Only .cube files can be read as LUTs');
    const st = await fsp.stat(p);
    if (st.size > 64 * 1024 * 1024) throw new Error('LUT file is too large');
    return fsp.readFile(p, 'utf8');
  });

  let job = null;
  handle('export:start', async (o) => {
    if (job) throw new Error('An export is already running');
    const codec = ff.CODECS[o.codec || 'h264'];
    if (!codec) throw new Error(`Unknown codec ${o.codec}`);
    let out = o.out;
    if (!out) {
      const r = await dialog.showSaveDialog(win, { title: 'Export video', defaultPath: path.join(app.getPath('videos'), `${o.name || 'Untitled'}${codec.ext}`), filters: [{ name: 'Video', extensions: [codec.ext.slice(1)] }] });
      if (r.canceled) return { canceled: true };
      out = r.filePath;
    }
    out = path.resolve(out);
    await fsp.mkdir(path.dirname(out), { recursive: true });
    await fsp.mkdir(DIRS.tmp, { recursive: true });
    let audioPath = null;
    if (o.audio && o.audio.segments && o.audio.segments.length) {
      audioPath = path.join(DIRS.tmp, 'audio-' + crypto.randomBytes(4).toString('hex') + '.wav');
      await ff.mixAudio(o.audio.segments, o.audio.duration, audioPath, DIRS.tmp);
    }
    const x = new ff.Exporter({ out, width: o.width, height: o.height, fps: o.fps, codec: o.codec || 'h264', crf: o.crf, audioPath });
    job = { x, audioPath, out };
    return { out, hasAudio: !!audioPath };
  });
  handle('export:frame', async (buf) => {
    if (!job) throw new Error('No export is running');
    await job.x.write(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
  });
  const endJob = async () => { const j = job; job = null; if (j && j.audioPath) await fsp.rm(j.audioPath, { force: true }); return j; };
  handle('export:finish', async () => {
    if (!job) throw new Error('No export is running');
    const j = job;
    try { return await j.x.finish(); } finally { await endJob(); }
  });
  handle('export:cancel', async () => { if (job) { const j = job; await j.x.cancel(); await endJob(); } });

  handle('file:writeImage', async ({ path: p, dataUrl }) => {
    const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(dataUrl));
    if (!m) throw new Error('Expected a PNG or JPEG data URL');
    const file = path.resolve(p);
    if (!/\.(png|jpe?g)$/i.test(file)) throw new Error('Image path must end in .png or .jpg');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, Buffer.from(m[2], 'base64'));
    return { path: file };
  });

  handle('control:reply', ({ id, ok, result, error }) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id); clearTimeout(p.timer);
    if (ok) p.resolve(result); else p.reject(new Error(error || 'Command failed'));
  });
}

// ------------------------------------------------------------ start
if (!app.requestSingleInstanceLock()) { app.quit(); } else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });
    registerProtocol();
    setupPermissions();
    Menu.setApplicationMenu(null);
    settings.load(); applyTheme();
    setupIpc();
    control = await startControl({ handler: controlHandler, dir: USER, version: VERSION });
    log('started', { port: control.port, userData: USER });
    updater = setupUpdater({ getWindow: () => win, log, beforeInstall: () => { forceClose = true; } });
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { if (control) control.close(); });
}
