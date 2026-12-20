// Cleave Pro renderer entry: builds the shared context, runs playback, wires the UI and the control channel.
import { Store, createProject, projectDuration, formatTimecode, clipEnd, clamp } from '../core/project.mjs';
import { EffectRegistry } from './gl/shaders.js';
import { MediaPool, visibleRequests, playbackRequests } from './gl/media.js';
import { Compositor } from './gl/compositor.js';
import { createCommands } from './commands.js';
import { icon } from './ui/icons.js';
import { initTimeline } from './ui/timeline.js';
import { initInspector } from './ui/inspector.js';
import { initPanels } from './ui/panels.js';
import { showExportDialog, confirmDialog, closeModal } from './ui/dialogs.js';
import { initVoiceover } from './ui/voiceover.js';
import { initUpdates } from './ui/updates.js';
import { initSettings } from './ui/settings.js';

const api = (ch, ...a) => window.casimo.invoke(ch, ...a);
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function boot() {
  const store = new Store(createProject({ name: 'Untitled' }));
  const canvas = $('#viewer');
  const pool = new MediaPool();
  const registry = new EffectRegistry();
  const ctx = {
    store, pool, registry, comp: null, api,
    get project() { return store.project; },
    time: 0, playing: false, exporting: false, cancelExport: false, selection: { clipId: null, transitionId: null },
    projectPath: null, previewScale: 0.5, zoom: 80, snap: true, luts: [], effectErrors: [],
    assets: {
      thumbs: new Map(), keys: new Map(), waves: new Map(), offline: new Set(),
      reset() { this.thumbs.clear(); this.keys.clear(); this.waves.clear(); this.offline.clear(); },
      drop(id) { this.thumbs.delete(id); this.keys.delete(id); this.waves.delete(id); this.offline.delete(id); },
    },
  };
  window.__casimo = ctx; // handy for debugging in DevTools

  try { ctx.comp = new Compositor(canvas, { registry, pool, readText: (p) => api('lut:read', p) }); }
  catch (e) {
    document.body.innerHTML = `<div style="padding:40px;color:#ddd;font:14px 'Segoe UI'">Cleave Pro needs WebGL2 and could not start it.<br><br>${esc(e.message)}</div>`;
    throw e;
  }
  const comp = ctx.comp;

  // ---------------------------------------------------------------- tiny event bus
  const bus = new Map();
  ctx.on = (name, fn) => { if (!bus.has(name)) bus.set(name, new Set()); bus.get(name).add(fn); return () => bus.get(name).delete(fn); };
  ctx.emit = (name, data) => { const s = bus.get(name); if (s) for (const fn of [...s]) { try { fn(data); } catch (e) { console.error(`handler for ${name}`, e); } } };

  // ---------------------------------------------------------------- toasts and status
  ctx.toast = (msg, kind = 'info', ms) => {
    const el = document.createElement('div');
    el.className = `toast ${kind}`; el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), ms || (kind === 'error' ? 9000 : 4000));
  };
  ctx.setStatus = (text) => {
    let el = $('#status-toast');
    if (!text) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('div'); el.id = 'status-toast'; el.className = 'toast'; $('#toasts').appendChild(el); }
    el.textContent = text;
  };

  // ---------------------------------------------------------------- selection, title
  ctx.select = (sel = {}) => { ctx.selection = { clipId: sel.clipId || null, transitionId: sel.transitionId || null }; ctx.emit('selection', ctx.selection); };
  function validateSelection() {
    const p = ctx.project, s = ctx.selection;
    if ((s.clipId && !p.clips.some((c) => c.id === s.clipId)) || (s.transitionId && !p.transitions.some((t) => t.id === s.transitionId))) ctx.select({});
  }
  function updateTitle() {
    const p = ctx.project, file = ctx.projectPath ? ctx.projectPath.split(/[\\/]/).pop() : 'not saved yet';
    $('#project-title').innerHTML = `<b>${esc(p.name)}</b> · ${esc(file)}${store.dirty ? ' •' : ''}`;
    api('app:setTitle', `${p.name}${store.dirty ? '*' : ''} - Cleave Pro`).catch(() => {});
    $('[data-act=undo]').disabled = !store.undoStack.length;
    $('[data-act=redo]').disabled = !store.redoStack.length;
  }
  ctx.on('title', updateTitle);

  // ---------------------------------------------------------------- rendering and playback
  let layoutQueued = false;
  function layoutPreview() {
    const wrap = $('#preview-wrap'), box = $('#preview-box'), s = ctx.project.settings;
    const aw = Math.max(40, wrap.clientWidth - 28), ah = Math.max(40, wrap.clientHeight - 28), ar = s.width / s.height;
    let w = aw, h = w / ar;
    if (h > ah) { h = ah; w = h * ar; }
    box.style.width = `${Math.floor(w)}px`; box.style.height = `${Math.floor(h)}px`;
  }
  new ResizeObserver(() => { if (!layoutQueued) { layoutQueued = true; requestAnimationFrame(() => { layoutQueued = false; layoutPreview(); }); } }).observe($('#preview-wrap'));
  // The export owns the compositor size from its first frame to its last; resizing it mid-export would send short frames to the encoder
  ctx.applyPreviewSize = () => { if (ctx.exporting) return; const s = ctx.project.settings; comp.setSize(s.width * ctx.previewScale, s.height * ctx.previewScale); layoutPreview(); };
  ctx.setPreviewScale = (v) => { ctx.previewScale = [1, 0.5, 0.25].includes(v) ? v : 0.5; $('#preview-scale').value = String(ctx.previewScale); ctx.applyPreviewSize(); ctx.requestRender(); };

  const renderTime = () => { const end = projectDuration(ctx.project), fps = ctx.project.settings.fps; return end > 0 ? Math.min(ctx.time, Math.max(0, end - 0.5 / fps)) : ctx.time; };
  let inflight = null, again = false, queued = false;
  async function doRender() {
    if (ctx.playing || ctx.exporting) return;
    const p = ctx.project, t = renderTime();
    await pool.seekTo(visibleRequests(p, t));
    if (ctx.playing || ctx.exporting) return;
    comp.render(p, t);
  }
  ctx.renderNow = () => {
    if (inflight) { again = true; return inflight; }
    inflight = (async () => { try { do { again = false; await doRender(); } while (again); } finally { inflight = null; } })();
    return inflight;
  };
  ctx.requestRender = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; ctx.renderNow().catch((e) => console.error(e)); }); };
  comp.onChange = () => ctx.requestRender();

  ctx.seek = (t) => { ctx.time = clamp(Number(t) || 0, 0, Math.max(0, projectDuration(ctx.project))); ctx.emit('time'); return ctx.playing ? Promise.resolve() : ctx.renderNow(); };

  let raf = 0, lastNow = 0, warmTick = 0;
  function tick(now) {
    if (!ctx.playing) return;
    const p = ctx.project, end = projectDuration(p);
    ctx.time += Math.min(0.25, (now - lastNow) / 1000); lastNow = now;
    if (ctx.time >= end) { ctx.time = end; ctx.pause(); ctx.emit('time'); return; }
    pool.sync(playbackRequests(p, ctx.time));
    if (warmTick++ % 12 === 0) for (const c of p.clips) { if (c.type === 'media' && c.start > ctx.time && c.start - ctx.time < 2) { const m = p.media.find((x) => x.id === c.mediaId); if (m) pool.warm(c, m); } }
    comp.render(p, ctx.time);
    ctx.emit('time');
    raf = requestAnimationFrame(tick);
  }
  ctx.play = () => {
    if (ctx.playing || ctx.exporting) return;
    const end = projectDuration(ctx.project);
    if (!(end > 0)) return;
    if (ctx.time >= end - 1e-3) ctx.time = 0;
    ctx.playing = true; lastNow = performance.now();
    ctx.emit('play');
    raf = requestAnimationFrame(tick);
  };
  ctx.pause = () => {
    if (!ctx.playing) return;
    ctx.playing = false; cancelAnimationFrame(raf); pool.pauseAll();
    ctx.emit('play'); ctx.requestRender();
  };

  // ---------------------------------------------------------------- media assets
  ctx.loadWave = async (m) => {
    if (!m.hasAudio || ctx.assets.waves.has(m.id)) return;
    ctx.assets.waves.set(m.id, null);
    try { ctx.assets.waves.set(m.id, await api('media:waveform', { path: m.path, key: ctx.assets.keys.get(m.id) })); ctx.emit('waves'); }
    catch { ctx.assets.waves.delete(m.id); }
  };
  ctx.refreshMedia = async () => {
    const p = ctx.project;
    if (!p.media.length) return;
    ctx.setStatus('Checking media…');
    try {
      const infos = await api('media:import', p.media.map((m) => m.path));
      p.media.forEach((m, i) => {
        const info = infos[i];
        if (!info || info.error) { ctx.assets.offline.add(m.id); return; }
        ctx.assets.offline.delete(m.id);
        m.playPath = info.playPath; if (!m.duration && info.duration) m.duration = info.duration;
        ctx.assets.thumbs.set(m.id, info.thumb); ctx.assets.keys.set(m.id, info.key);
        ctx.loadWave(m);
      });
      const missing = p.media.filter((m) => ctx.assets.offline.has(m.id));
      if (missing.length) ctx.toast(`${missing.length} media file${missing.length > 1 ? 's are' : ' is'} missing:\n${missing.map((m) => m.path).join('\n')}`, 'error');
    } finally { ctx.setStatus(''); }
    ctx.emit('media');
  };

  ctx.afterProjectReplaced = () => { ctx.applyPreviewSize(); ctx.emit('project', { kind: 'load' }); ctx.emit('time'); updateTitle(); ctx.requestRender(); };

  // ---------------------------------------------------------------- effects
  ctx.reloadEffects = async () => {
    const l = await api('effects:list');
    const reg = new EffectRegistry();
    for (const e of l.builtin) reg.addPack(e.text, { file: e.file, origin: 'builtin' });
    for (const e of l.user) reg.addPack(e.text, { file: e.file, origin: 'user' });
    ctx.registry = reg; comp.registry = reg; ctx.luts = l.luts;
    const errors = comp.compileAll();
    ctx.effectErrors = errors;
    if (errors.length) ctx.toast(errors.map((e) => `${e.id}: ${e.error}`).join('\n'), 'error', 14000);
    ctx.emit('effects'); ctx.requestRender();
    return errors;
  };

  // ---------------------------------------------------------------- commands
  initVoiceover(ctx); // before the commands: they reach the recorder through ctx.voiceover
  initUpdates(ctx);
  initSettings(ctx);
  const commands = createCommands(ctx);
  ctx.commands = commands;
  ctx.exec = async (method, params) => {
    try { return await commands.run(method, params); }
    catch (e) { ctx.toast(String((e && e.message) || e), 'error'); console.error(e); return undefined; }
  };

  store.on((info) => {
    if (info.kind === 'clean') { updateTitle(); return; }
    validateSelection();
    ctx.emit('project', info);
    updateTitle();
    if (ctx.playing) { /* the playback loop picks the change up */ } else ctx.requestRender();
    $('#tc-total').textContent = formatTimecode(projectDuration(ctx.project), ctx.project.settings.fps);
  });

  // ---------------------------------------------------------------- top bar, transport, shortcuts
  document.querySelectorAll('[data-icon]').forEach((el) => el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon, el.classList.contains('big') ? 18 : 15)));
  const fps = () => ctx.project.settings.fps;
  const editPoints = () => { const s = new Set([0]); for (const c of ctx.project.clips) { s.add(Math.round(c.start * 1000) / 1000); s.add(Math.round(clipEnd(c) * 1000) / 1000); } return [...s].sort((a, b) => a - b); };
  const guardDirty = async () => !store.dirty || confirmDialog('You have unsaved changes. Discard them?', 'Discard', true);

  const ACTIONS = {
    new: async () => { if (await guardDirty()) ctx.exec('newProject', {}); },
    open: async () => { if (await guardDirty()) ctx.exec('openProject', {}); },
    save: () => ctx.exec('saveProject', { saveAs: !ctx.projectPath }),
    saveAs: () => ctx.exec('saveProject', { saveAs: true }),
    import: () => ctx.exec('importMedia', {}),
    undo: () => commands.run('undo'),
    redo: () => commands.run('redo'),
    export: () => showExportDialog(ctx),
    settings: () => { if (ctx.voiceover.dialogOpen) ctx.toast('Finish the voiceover first.', 'error'); else ctx.settings.open(); },
    toStart: () => ctx.seek(0),
    toEnd: () => ctx.seek(projectDuration(ctx.project)),
    stepBack: () => ctx.seek(Math.round(ctx.time * fps()) / fps() - 1 / fps()),
    stepFwd: () => ctx.seek(Math.round(ctx.time * fps()) / fps() + 1 / fps()),
    play: () => (ctx.playing ? ctx.pause() : ctx.play()),
    split: () => ctx.exec('splitClip', {}),
    delete: () => (ctx.selection.transitionId ? ctx.exec('removeTransition', { transitionId: ctx.selection.transitionId }) : ctx.exec('deleteClip', {})),
    rippleDelete: () => ctx.exec('deleteClip', { ripple: true }),
    addTrackV: () => ctx.exec('addTrack', { kind: 'video' }),
    addTrackA: () => ctx.exec('addTrack', { kind: 'audio' }),
    voiceover: () => { if (ctx.exporting) ctx.toast('An export is running. Record the voiceover after it finishes.', 'error'); else ctx.voiceover.prepare().catch(() => { /* the dialog says why */ }); },
    snap: () => { ctx.snap = !ctx.snap; $('#btn-snap').classList.toggle('on', ctx.snap); },
    fit: () => ctx.emit('fit'),
    prevCut: () => { const t = editPoints().filter((x) => x < ctx.time - 1e-3).pop(); ctx.seek(t ?? 0); },
    nextCut: () => { const t = editPoints().find((x) => x > ctx.time + 1e-3); ctx.seek(t ?? projectDuration(ctx.project)); },
  };
  ctx.openExportDialog = () => showExportDialog(ctx); // for the openExportDialog / closeDialog commands
  ctx.closeDialog = closeModal;
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (b && ACTIONS[b.dataset.act] && b.closest('#topbar, #transport, #tl-toolbar')) ACTIONS[b.dataset.act]();
  });
  $('#preview-scale').addEventListener('change', (e) => ctx.setPreviewScale(+e.target.value));
  ctx.on('play', () => { $('#btn-play').innerHTML = icon(ctx.playing ? 'pause' : 'play', 18); });
  ctx.on('time', () => { $('#tc-current').textContent = formatTimecode(ctx.time, fps()); });
  ctx.on('project', () => { $('#tc-total').textContent = formatTimecode(projectDuration(ctx.project), fps()); $('#tc-current').textContent = formatTimecode(ctx.time, fps()); });

  document.addEventListener('keydown', (e) => {
    if (!$('#modal').hidden) { if (e.key === 'Escape') $('#modal [data-no], #modal #ex-cancel')?.click(); return; }
    const tag = (e.target.tagName || '').toUpperCase();
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (mod) {
      const map = { s: e.shiftKey ? 'saveAs' : 'save', o: 'open', n: 'new', i: 'import', e: 'export', z: e.shiftKey ? 'redo' : 'undo', y: 'redo' };
      if (map[k] && !(typing && (k === 'z' || k === 'y'))) { e.preventDefault(); ACTIONS[map[k]](); }
      else if (k === 'd' && !typing) { e.preventDefault(); ctx.exec('duplicateClip', {}); }
      return;
    }
    if (typing || e.altKey) return;
    const jump = e.shiftKey ? 1 : 1 / fps();
    switch (e.key) {
      case ' ': e.preventDefault(); ACTIONS.play(); break;
      case 'ArrowLeft': e.preventDefault(); ctx.seek(Math.round(ctx.time * fps()) / fps() - jump); break;
      case 'ArrowRight': e.preventDefault(); ctx.seek(Math.round(ctx.time * fps()) / fps() + jump); break;
      case 'ArrowUp': e.preventDefault(); ACTIONS.prevCut(); break;
      case 'ArrowDown': e.preventDefault(); ACTIONS.nextCut(); break;
      case 'Home': ACTIONS.toStart(); break;
      case 'End': ACTIONS.toEnd(); break;
      case 'Delete': case 'Backspace': e.preventDefault(); if (e.shiftKey) ACTIONS.rippleDelete(); else ACTIONS.delete(); break;
      case 'Escape': ctx.select({}); break;
      case '\\': ACTIONS.fit(); break;
      case '=': case '+': ctx.emit('zoom', 1.25); break;
      case '-': ctx.emit('zoom', 0.8); break;
      default: if (k === 's' || k === 'c') { e.preventDefault(); ACTIONS.split(); }
    }
  });

  // Dropping files from the desktop imports them.
  window.addEventListener('dragover', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    const paths = [...e.dataTransfer.files].map((f) => window.casimo.pathForFile(f)).filter(Boolean);
    if (paths.length) ctx.exec('importMedia', { paths });
  });

  // Control channel: the same commands, driven from outside (MCP server, tests).
  window.casimo.on('control:request', async ({ id, method, params }) => {
    try { await api('control:reply', { id, ok: true, result: await commands.run(method, params) }); }
    catch (e) { await api('control:reply', { id, ok: false, error: String((e && e.message) || e) }); }
  });
  window.casimo.on('app:close-request', async () => {
    if (ctx.exporting) { ctx.toast('An export is running. Cancel it before closing.', 'error'); return; }
    if (ctx.voiceover.recording) { ctx.toast('A voiceover is being recorded. Stop it or discard it before closing.', 'error'); return; }
    ctx.voiceover.cancel(); // an open dialog with the microphone on, but no take yet
    if (store.dirty && !(await confirmDialog('You have unsaved changes. Close without saving?', 'Close anyway', true))) return;
    api('app:forceClose');
  });

  // ---------------------------------------------------------------- go
  initPanels(ctx);
  initTimeline(ctx);
  initInspector(ctx);
  ctx.applyPreviewSize();
  $('#btn-snap').classList.toggle('on', ctx.snap);
  $('#preview-scale').value = String(ctx.previewScale);
  $('#btn-play').innerHTML = icon('play', 18);
  updateTitle();
  await ctx.reloadEffects();
  ctx.emit('project', { kind: 'load' });
  ctx.renderNow();
  await api('app:ready');
}

boot().catch((e) => { console.error(e); const t = document.getElementById('toasts'); if (t) t.insertAdjacentHTML('beforeend', `<div class="toast error">Startup failed: ${esc(e.message || e)}</div>`); });
