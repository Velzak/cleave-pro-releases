// The command registry. The UI, the keyboard shortcuts and the MCP/control channel all go through here,
// so anything you can do with the mouse, Claude can do too. Params are plain objects; results are plain JSON.
import {
  createProject, normalizeProject, summarizeProject, addMedia, removeMedia, getMedia, getTrack, getClip, addTrack, setTrack,
  addClip, addTextClip, moveClip, trimClip, splitClip, deleteClip, duplicateClip, setClip, addEffect, setEffect, removeEffect, moveEffect,
  setKeyframe, removeKeyframe, clearKeyframes, addTransition, setTransition, removeTransition, pruneTransitions,
  trackClips, clipEnd, clipDuration, projectDuration, findFreeStart, near, clamp, formatTimecode,
} from '../core/project.mjs';
import { describeDef } from './gl/shaders.js';
import { visibleRequests } from './gl/media.js';

const r3 = (x) => Math.round(x * 1000) / 1000;
const even = (n) => { n = Math.max(2, Math.round(n)); return n % 2 ? n + 1 : n; };
const PROP_KEYS = ['x', 'y', 'scale', 'rotation', 'opacity'];
// The only commands that may run while an export is in progress: read-only queries and cancelling it
const DURING_EXPORT = new Set(['getProject', 'getState', 'listMedia', 'listEffects', 'getSettings', 'cancelExport']);
// While a voiceover is being recorded the playhead and the project must stay put, so only these may run
const DURING_VOICEOVER = new Set(['getProject', 'getState', 'listMedia', 'listEffects', 'getSettings', 'stopVoiceover', 'cancelVoiceover']);

export function createCommands(ctx) {
  const P = () => ctx.store.project;
  const edit = (label, fn, o) => ctx.store.apply(label, fn, o);
  const C = {};

  const clipBrief = (c) => ({ id: c.id, trackId: c.trackId, name: c.name, type: c.type, start: r3(c.start), end: r3(clipEnd(c)), in: r3(c.in), out: r3(c.out), speed: c.speed });
  const mediaBrief = (m) => ({ id: m.id, name: m.name, kind: m.kind, path: m.path, duration: r3(m.duration), width: m.width, height: m.height, fps: m.fps, hasAudio: m.hasAudio, proxied: !!m.playPath, offline: ctx.assets.offline.has(m.id) });
  const clipOrThrow = (id) => { id = id || ctx.selection.clipId; if (!id) throw new Error('No clip given and no clip is selected'); return getClip(P(), id); };
  const defaultTrack = (kind) => { const ts = P().tracks.filter((t) => t.kind === kind); if (!ts.length) throw new Error(`No ${kind} track`); return kind === 'video' ? ts[ts.length - 1] : ts[0]; };
  const trackEnd = (id) => trackClips(P(), id).reduce((m, c) => Math.max(m, clipEnd(c)), 0);

  function effectDef(id, kind) {
    const def = ctx.registry.get(id);
    if (!def) {
      const near2 = ctx.registry.list(kind).filter((d) => d.id.includes(String(id).toLowerCase()) || d.name.toLowerCase().includes(String(id).toLowerCase())).map((d) => d.id).slice(0, 6);
      throw new Error(`Unknown ${kind || 'effect'} "${id}".${near2.length ? ' Did you mean: ' + near2.join(', ') + '?' : ' Use listEffects to see what is available.'}`);
    }
    if (kind && def.kind !== kind) throw new Error(`"${id}" is a ${def.kind}, not a ${kind}${kind === 'effect' ? '. Use addTransition for transitions' : '. Use addEffect for effects'}`);
    return def;
  }
  function cleanParams(def, params) {
    const out = {};
    for (const [k, v] of Object.entries(params || {})) {
      if (k === 'lutFile' && def.usesLut) { out[k] = String(v || ''); continue; }
      const p = def.params.find((x) => x.name === k);
      if (!p) throw new Error(`"${def.id}" has no parameter "${k}". Parameters: ${def.params.map((x) => x.name).join(', ') || '(none)'}`);
      if (v && typeof v === 'object' && Array.isArray(v.keys)) { out[k] = v; continue; }
      if (p.type === 'float' || p.type === 'int') { const n = Number(v); if (!Number.isFinite(n)) throw new Error(`Parameter ${k} must be a number`); out[k] = n; }
      else if (p.type === 'bool') out[k] = !!v;
      else if (p.type === 'color') { if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(v))) throw new Error(`Parameter ${k} must be a colour like #ff8800`); out[k] = String(v); }
    }
    return out;
  }

  // ------------------------------------------------------------ project
  C.getProject = () => ({ ...summarizeProject(P()), path: ctx.projectPath, dirty: ctx.store.dirty, time: r3(ctx.time), playing: ctx.playing, selection: ctx.selection });
  C.getState = () => ({ time: r3(ctx.time), playing: ctx.playing, duration: r3(projectDuration(P())), selection: ctx.selection, previewScale: ctx.previewScale, projectPath: ctx.projectPath, dirty: ctx.store.dirty, exporting: !!ctx.exporting, voiceover: ctx.voiceover.state, canvas: { width: ctx.comp.w, height: ctx.comp.h } });

  C.newProject = (a) => {
    ctx.pause(); ctx.pool.dispose();
    ctx.store.load(createProject(a));
    ctx.projectPath = null; ctx.time = 0; ctx.assets.reset(); ctx.select({});
    ctx.afterProjectReplaced();
    return C.getProject();
  };
  C.openProject = async ({ path } = {}) => {
    const r = await ctx.api('project:open', { path });
    if (r.canceled) return { canceled: true };
    const proj = normalizeProject(JSON.parse(r.json));
    ctx.pause(); ctx.pool.dispose();
    ctx.store.load(proj);
    ctx.projectPath = r.path; ctx.time = 0; ctx.assets.reset(); ctx.select({});
    await ctx.refreshMedia();
    ctx.afterProjectReplaced();
    return C.getProject();
  };
  C.saveProject = async ({ path, saveAs } = {}) => {
    const r = await ctx.api('project:save', { path: path || ctx.projectPath, json: JSON.stringify(P(), null, 1), saveAs: !!saveAs && !path, name: P().name });
    if (r.canceled) return { canceled: true };
    ctx.projectPath = r.path;
    const base = r.path.split(/[\\/]/).pop().replace(/\.(cleave|casimo)$/i, '');
    if (P().name === 'Untitled') P().name = base;
    ctx.store.markClean(); ctx.emit('title');
    return { path: r.path };
  };
  C.setProjectSettings = (a) => {
    edit('Project settings', (p) => {
      if (a.name !== undefined) p.name = String(a.name);
      if (a.width) p.settings.width = even(a.width);
      if (a.height) p.settings.height = even(a.height);
      if (a.fps) p.settings.fps = clamp(Number(a.fps) || 30, 1, 120);
    });
    ctx.afterProjectReplaced();
    return { settings: P().settings, name: P().name };
  };
  C.undo = () => { const ok = ctx.store.undo(); return { ok }; };
  C.redo = () => { const ok = ctx.store.redo(); return { ok }; };

  // ------------------------------------------------------------ media
  C.importMedia = async ({ paths } = {}) => {
    let list = paths;
    if (!list || !list.length) list = await ctx.api('dialog:openMedia');
    if (!list.length) return { added: [], errors: [], canceled: true };
    ctx.setStatus(`Importing ${list.length} file${list.length > 1 ? 's' : ''}…`);
    try {
      const infos = await ctx.api('media:import', list);
      const added = [], errors = [];
      edit('Import media', (p) => {
        for (const i of infos) {
          if (i.error) { errors.push({ path: i.path, error: i.error }); continue; }
          const m = addMedia(p, i);
          ctx.assets.thumbs.set(m.id, i.thumb); ctx.assets.keys.set(m.id, i.key); ctx.assets.offline.delete(m.id);
          added.push(m);
        }
      });
      added.forEach((m) => ctx.loadWave(m));
      ctx.emit('media');
      if (errors.length) ctx.toast(errors.map((e) => `${e.path.split(/[\\/]/).pop()}: ${e.error}`).join('\n'), 'error');
      return { added: added.map(mediaBrief), errors };
    } finally { ctx.setStatus(''); }
  };
  C.listMedia = () => P().media.map(mediaBrief);
  C.removeMedia = ({ mediaId }) => {
    getMedia(P(), mediaId);
    edit('Remove media', (p) => removeMedia(p, mediaId));
    ctx.pool.forget(mediaId); ctx.assets.drop(mediaId); ctx.emit('media');
    return { ok: true };
  };

  // ------------------------------------------------------------ voiceover
  // The microphone is only ever opened by these (or the Voiceover button), always inside the visible recording dialog, and nothing is recorded
  // before startVoiceover / the Record button. A take becomes a WAV next to the saved project and a clip on the first audio track that is free at that spot.
  C.startVoiceover = async ({ countdown = 3, playAlong = true, deviceId } = {}) => {
    const V = ctx.voiceover;
    await V.prepare(deviceId);
    await V.begin({ countdown, playAlong });
    return { recording: true, start: r3(V.start), playing: ctx.playing };
  };
  C.stopVoiceover = async () => {
    const take = await ctx.voiceover.finish();
    const imp = await C.importMedia({ paths: [take.path] });
    if (!imp.added.length) throw new Error(`The take was saved as ${take.path} but could not be imported: ${imp.errors.map((e) => e.error).join('; ') || 'unknown error'}`);
    const m = getMedia(P(), imp.added[0].id), at = Math.max(0, take.start);
    const clip = edit('Add voiceover', (p) => {
      const free = p.tracks.filter((t) => t.kind === 'audio' && !t.locked && !t.muted).find((t) => Math.abs(findFreeStart(p, t.id, at, m.duration) - at) < 1e-6);
      const track = free || addTrack(p, 'audio', p.tracks.some((t) => t.name === 'Voiceover') ? undefined : 'Voiceover');
      return addClip(p, { mediaId: m.id, trackId: track.id, start: at, onOverlap: 'nudge' });
    });
    ctx.select({ clipId: clip.id });
    const trackName = P().tracks.find((t) => t.id === clip.trackId).name;
    const silent = take.peakDb !== null && take.peakDb !== undefined && take.peakDb < -50;
    if (silent) ctx.toast('The voiceover is silent. Check that the right microphone is selected and not muted in Windows.', 'error', 12000);
    else ctx.toast(`Voiceover added to ${trackName} at ${formatTimecode(at, P().settings.fps)}`, 'ok');
    return { ...clipBrief(clip), track: trackName, file: take.path, seconds: take.seconds, peakDb: take.peakDb ?? null, ...(silent ? { warning: 'The recording is silent: the microphone may be muted or the wrong one is selected' } : {}) };
  };
  C.cancelVoiceover = () => { ctx.voiceover.cancel(); return { ok: true }; };
  // Record for a fixed time and add the take: for a caller that cannot press Stop (the person speaks while it runs).
  C.recordVoiceover = async ({ seconds, countdown = 0, playAlong = true, deviceId } = {}) => {
    seconds = Number(seconds);
    if (!(seconds >= 0.5 && seconds <= 3600)) throw new Error('seconds must be between 0.5 and 3600');
    await C.startVoiceover({ countdown, playAlong, deviceId });
    await new Promise((r) => setTimeout(r, seconds * 1000));
    if (ctx.voiceover.state !== 'recording') return { canceled: true }; // it was discarded from the dialog meanwhile
    return C.stopVoiceover();
  };

  // ------------------------------------------------------------ interface settings (theme and font)
  // The values go to the main process as given: it is the one that checks them and refuses anything but the known choices.
  C.getSettings = () => ctx.settings.describe();
  C.setSettings = async (a = {}) => ctx.settings.set(a);
  C.openSettings = () => { if (!ctx.settings.open()) throw new Error('Another dialog is open: close it first'); return { ok: true }; };

  // ------------------------------------------------------------ updates (read-only: downloading and installing stay a click in the dialog)
  C.getUpdateState = async () => ctx.api('update:state');
  C.checkForUpdates = async () => ctx.api('update:check');
  C.openUpdates = () => { ctx.update.open(); return { ok: true }; }; // the same dialog the version label opens

  // ------------------------------------------------------------ tracks
  C.addTrack =({ kind, name }) => { const t = edit('Add track', (p) => addTrack(p, kind, name)); return { id: t.id, name: t.name, kind: t.kind }; };
  C.setTrack = ({ trackId, ...patch }) => { edit('Edit track', (p) => setTrack(p, trackId, patch)); return { ok: true }; };

  // ------------------------------------------------------------ clips
  C.addClip = (a) => {
    const m = getMedia(P(), a.mediaId);
    const track = a.trackId ? getTrack(P(), a.trackId) : defaultTrack(m.kind === 'audio' ? 'audio' : 'video');
    const start = a.start ?? trackEnd(track.id);
    const c = edit('Add clip', (p) => addClip(p, { mediaId: m.id, trackId: track.id, start, in: a.in, out: a.out, duration: a.duration, onOverlap: a.onOverlap }));
    ctx.select({ clipId: c.id });
    return clipBrief(c);
  };
  C.addText = (a) => {
    const style = { ...(a.style || {}) };
    for (const k of ['font', 'size', 'color', 'bold', 'italic', 'align', 'strokeWidth', 'strokeColor', 'shadow', 'bg', 'bgColor']) if (a[k] !== undefined) style[k] = a[k];
    if (a.text !== undefined) style.text = String(a.text);
    const start = a.start ?? ctx.time, duration = a.duration ?? 3;
    const c = edit('Add text', (p) => {
      let trackId = a.trackId;
      if (!trackId) {
        const vids = p.tracks.filter((t) => t.kind === 'video');
        const free = vids.find((t) => Math.abs(findFreeStart(p, t.id, start, duration) - Math.max(0, start)) < 1e-6);
        trackId = free ? free.id : addTrack(p, 'video').id;
      }
      return addTextClip(p, { trackId, start, duration, text: style, onOverlap: a.onOverlap });
    });
    ctx.select({ clipId: c.id });
    return clipBrief(c);
  };
  C.moveClip = ({ clipId, start, trackId, onOverlap, _coalesce }) => clipBrief(edit('Move clip', (p) => moveClip(p, clipId, { start, trackId, onOverlap }), { coalesce: _coalesce }));
  C.trimClip = ({ clipId, start, end, _coalesce }) => clipBrief(edit('Trim clip', (p) => trimClip(p, clipId, { start, end }), { coalesce: _coalesce }));
  C.splitClip = (a = {}) => {
    const t = a.t ?? ctx.time;
    const ids = a.clipId ? [a.clipId] : ctx.selection.clipId ? [ctx.selection.clipId]
      : P().clips.filter((c) => c.start + 0.04 < t && t < clipEnd(c) - 0.04 && !P().tracks.find((x) => x.id === c.trackId).locked).map((c) => c.id);
    if (!ids.length) throw new Error('Nothing to split: move the playhead over a clip (or select one)');
    const made = edit('Split clip', (p) => ids.map((id) => splitClip(p, id, t)));
    if (made.length === 1) ctx.select({ clipId: made[0].id });
    return made.map(clipBrief);
  };
  C.deleteClip = ({ clipId, ripple } = {}) => {
    const c = clipOrThrow(clipId);
    const { id, trackId, start } = c, dur = clipDuration(c);
    edit('Delete clip', (p) => {
      deleteClip(p, id);
      if (ripple) { for (const o of p.clips) if (o.trackId === trackId && o.start >= start + dur - 1e-6) o.start = Math.max(0, o.start - dur); pruneTransitions(p); }
    });
    if (ctx.selection.clipId === id) ctx.select({});
    return { ok: true };
  };
  C.duplicateClip = ({ clipId } = {}) => { const c = clipOrThrow(clipId); const d = edit('Duplicate clip', (p) => duplicateClip(p, c.id)); ctx.select({ clipId: d.id }); return clipBrief(d); };
  C.setClip = (a) => {
    const { clipId, _coalesce, ...rest } = a;
    const c = clipOrThrow(clipId);
    const patch = { ...rest };
    for (const k of PROP_KEYS) if (k in patch) { patch.props = { ...(patch.props || {}), [k]: patch[k] }; delete patch[k]; }
    edit('Edit clip', (p) => setClip(p, c.id, patch), { coalesce: _coalesce });
    return clipBrief(getClip(P(), c.id));
  };
  C.selectClip = ({ clipId, transitionId } = {}) => { ctx.select({ clipId: clipId || null, transitionId: transitionId || null }); return ctx.selection; };

  // ------------------------------------------------------------ effects
  C.listEffects = ({ kind, query } = {}) => {
    const q = query ? String(query).toLowerCase() : null;
    return ctx.registry.list(kind).filter((d) => !q || d.id.includes(q) || d.name.toLowerCase().includes(q) || d.category.toLowerCase().includes(q)).map(describeDef);
  };
  C.addEffect = ({ clipId, effectId, params, index }) => {
    const c = clipOrThrow(clipId);
    const def = effectDef(effectId, 'effect');
    const clean = cleanParams(def, params);
    const fx = edit('Add effect', (p) => addEffect(p, c.id, def.id, clean, index));
    ctx.select({ clipId: c.id });
    return { fxId: fx.id, effect: describeDef(def) };
  };
  C.setEffect = ({ clipId, fxId, effectId, enabled, params, _coalesce }) => {
    const c = clipOrThrow(clipId);
    const fx = c.effects.find((e) => (fxId ? e.id === fxId : e.effectId === effectId));
    if (!fx) throw new Error('Effect not found on that clip (give fxId, or effectId if the clip has only one of them)');
    const clean = params ? cleanParams(effectDef(fx.effectId, 'effect'), params) : undefined;
    edit('Edit effect', (p) => setEffect(p, c.id, fx.id, { enabled, params: clean }), { coalesce: _coalesce });
    return { ok: true, fxId: fx.id };
  };
  C.removeEffect = ({ clipId, fxId }) => { const c = clipOrThrow(clipId); edit('Remove effect', (p) => removeEffect(p, c.id, fxId)); return { ok: true }; };
  C.moveEffect = ({ clipId, fxId, index }) => { const c = clipOrThrow(clipId); edit('Reorder effect', (p) => moveEffect(p, c.id, fxId, index)); return { ok: true }; };
  C.importEffects = async ({ paths } = {}) => {
    const r = await ctx.api('effects:import', paths);
    const errors = await ctx.reloadEffects();
    if (r.imported.length) ctx.toast(`Imported ${r.imported.join(', ')}`, 'ok');
    return { imported: r.imported, errors };
  };
  C.reloadEffects = async () => ({ errors: await ctx.reloadEffects() });
  C.compileEffects = () => ctx.comp.compileAll();

  C.setKeyframe = (a) => {
    const c = clipOrThrow(a.clipId);
    const t = a.t !== undefined ? Number(a.t) : a.at !== undefined ? Number(a.at) - c.start : ctx.time - c.start;
    edit('Keyframe', (p) => setKeyframe(p, c.id, a.prop ? { prop: a.prop } : { fx: a.fxId, param: a.param }, t, Number(a.value)), { coalesce: a._coalesce });
    return { ok: true, t: r3(t) };
  };
  C.removeKeyframe = (a) => {
    const c = clipOrThrow(a.clipId);
    const t = a.t !== undefined ? Number(a.t) : a.at !== undefined ? Number(a.at) - c.start : ctx.time - c.start;
    edit('Remove keyframe', (p) => removeKeyframe(p, c.id, a.prop ? { prop: a.prop } : { fx: a.fxId, param: a.param }, t));
    return { ok: true };
  };
  C.clearKeyframes = (a) => {
    const c = clipOrThrow(a.clipId);
    // Collapses the animated value to a constant: its value at clip-local `t`, timeline `at`, or the playhead.
    const t = a.t !== undefined ? Number(a.t) : a.at !== undefined ? Number(a.at) - c.start : ctx.time - c.start;
    edit('Clear keyframes', (p) => clearKeyframes(p, c.id, a.prop ? { prop: a.prop } : { fx: a.fxId, param: a.param }, t));
    return { ok: true };
  };

  // ------------------------------------------------------------ transitions
  C.addTransition = (a) => {
    let from = a.fromClipId, to = a.toClipId;
    if (!from && a.clipId) {
      const c = getClip(P(), a.clipId);
      const next = trackClips(P(), c.trackId).find((o) => o.id !== c.id && near(o.start, clipEnd(c)));
      if (!next) throw new Error('No clip starts where this one ends. Transitions need two clips placed back to back on the same track.');
      from = c.id; to = next.id;
    }
    const def = effectDef(a.effectId || 'crossfade', 'transition');
    const clean = cleanParams(def, a.params);
    const tr = edit('Add transition', (p) => addTransition(p, { fromClipId: from, toClipId: to, effectId: def.id, duration: a.duration ?? 1, params: clean }));
    ctx.select({ transitionId: tr.id });
    return { id: tr.id, effectId: tr.effectId, duration: r3(tr.duration), from: tr.fromClipId, to: tr.toClipId };
  };
  C.setTransition = ({ transitionId, effectId, duration, params, _coalesce }) => {
    const cur = P().transitions.find((t) => t.id === transitionId);
    if (!cur) throw new Error(`No transition ${transitionId}`);
    const def = effectDef(effectId || cur.effectId, 'transition');
    const clean = params ? cleanParams(def, params) : undefined;
    edit('Edit transition', (p) => setTransition(p, transitionId, { effectId, duration, params: clean }), { coalesce: _coalesce });
    return { ok: true };
  };
  C.removeTransition = ({ transitionId }) => { edit('Remove transition', (p) => removeTransition(p, transitionId)); if (ctx.selection.transitionId === transitionId) ctx.select({}); return { ok: true }; };

  // ------------------------------------------------------------ playback and output
  C.seek = async ({ t }) => { await ctx.seek(Number(t)); return { time: r3(ctx.time) }; };
  C.play = () => { ctx.play(); return { playing: true }; };
  C.pause = () => { ctx.pause(); return { playing: false, time: r3(ctx.time) }; };
  // The same export dialog the Export button opens. With it open, exportVideo (given a path) shows its live progress in the dialog.
  C.openExportDialog = () => { ctx.openExportDialog(); return { ok: true }; };
  C.closeDialog = () => { ctx.closeDialog(); return { ok: true }; };
  C.setPreviewScale = ({ scale }) => { ctx.setPreviewScale(Number(scale)); return { scale: ctx.previewScale }; };
  // Frame the editor like a person would: the left panel (media | effects | transitions | text) and the timeline view (zoom in pixels per second, scroll = time at the left edge, or fit the whole project).
  C.setView = ({ tab, zoom, scroll, fit } = {}) => {
    if (tab !== undefined) {
      if (!['media', 'effects', 'transitions', 'text'].includes(tab)) throw new Error('tab must be media, effects, transitions or text');
      ctx.emit('view-tab', tab);
    }
    if (fit) ctx.emit('fit');
    else if (zoom !== undefined || scroll !== undefined) ctx.emit('view-timeline', { zoom, scroll });
    return { zoom: ctx.zoom };
  };

  // motionBlur: sub-frames per output frame (0/1 = off, 2..64). shutter: degrees of the frame the shutter stays open (default 180).
  const blurOf = (a, fps) => {
    const samples = Math.round(Number(a.motionBlur) || 0);
    if (samples < 2) return null;
    if (samples > 64) throw new Error('motionBlur is the number of sub-frames per frame, 2 to 64 (8 is a good default)');
    const shutter = a.shutter === undefined ? 180 : Number(a.shutter);
    if (!(shutter > 0 && shutter <= 360)) throw new Error('shutter is in degrees, above 0 and up to 360 (180 is the film standard)');
    if (!ctx.comp.accFormat) throw new Error('Motion blur needs a GPU that can render to floating-point textures, and this one cannot');
    return { samples, shutter, fps };
  };

  C.screenshot = async ({ t, path, fullRes, motionBlur, shutter } = {}) => {
    ctx.pause();
    const prev = ctx.previewScale;
    const mb = blurOf({ motionBlur, shutter }, P().settings.fps);
    if (fullRes) ctx.setPreviewScale(1);
    try {
      await ctx.comp.whenLutsReady(P());
      if (t !== undefined) await ctx.seek(Number(t)); else await ctx.renderNow();
      await ctx.renderNow();
      let blended = 0;
      if (mb) blended = ctx.comp.renderBlurred(P(), ctx.time, mb); // draws into the canvas; nothing renders again before it is read below
      const dataUrl = ctx.comp.canvas.toDataURL('image/png');
      const paths = await ctx.api('app:paths');
      const file = path || `${paths.captures}\\frame-${Date.now()}.png`;
      const r = await ctx.api('file:writeImage', { path: file, dataUrl });
      return { path: r.path, width: ctx.comp.w, height: ctx.comp.h, time: r3(ctx.time), ...(mb ? { motionBlurSubframes: blended } : {}) };
    } finally { if (fullRes) ctx.setPreviewScale(prev); }
  };

  function audioSegments(p, start, end) {
    const segs = [];
    for (const c of p.clips) {
      if (c.type !== 'media' || c.muteAudio || !(c.volume > 0)) continue;
      const track = p.tracks.find((x) => x.id === c.trackId);
      const m = p.media.find((x) => x.id === c.mediaId);
      if (!m || !m.hasAudio || (track && track.muted) || ctx.assets.offline.has(m.id)) continue;
      let cs = c.start, ce = clipEnd(c), tin = c.in, fadeIn = c.fadeIn, fadeOut = c.fadeOut;
      if (ce <= start || cs >= end) continue;
      if (cs < start) { const d = start - cs; tin += d * c.speed; fadeIn = Math.max(0, fadeIn - d); cs = start; }
      if (ce > end) { ce = end; fadeOut = 0; }
      segs.push({ path: m.path, start: cs - start, in: tin, dur: ce - cs, speed: c.speed, volume: c.volume, fadeIn, fadeOut });
    }
    return segs;
  }

  C.cancelExport = () => { ctx.cancelExport = true; return { ok: true }; };
  C.exportVideo = async (a = {}) => {
    if (ctx.exporting) throw new Error('An export is already running');
    const p = P(), total = projectDuration(p);
    if (!(total > 0)) throw new Error('The timeline is empty: add some clips first');
    const start = Math.max(0, a.start ?? 0), end = Math.min(a.end ?? total, total);
    if (!(end > start)) throw new Error('Export range is empty');
    const fps = p.settings.fps, frames = Math.max(1, Math.round((end - start) * fps));
    const scale = clamp(Number(a.scale ?? 1), 0.1, 1);
    const mb = blurOf(a, fps);
    const W = even(p.settings.width * scale), H = even(p.settings.height * scale);
    ctx.exporting = true; ctx.cancelExport = false; // locks editing from here on: export:start mixes the audio first, which takes a few seconds. A cancel that arrives meanwhile is honoured by the first frame's check
    let r;
    try { r = await ctx.api('export:start', { out: a.path, width: W, height: H, fps, codec: a.codec, crf: a.crf, name: p.name, audio: { segments: audioSegments(p, start, end), duration: frames / fps } }); }
    catch (e) { ctx.exporting = false; throw e; }
    if (r.canceled) { ctx.exporting = false; return { canceled: true }; }
    ctx.pause();
    ctx.comp.setSize(W, H);
    const t0 = performance.now();
    let buf = null, blurred = 0;
    try {
      await ctx.comp.whenLutsReady(p); // a LUT that is still loading would be exported as identity
      for (let i = 0; i < frames; i++) {
        if (ctx.cancelExport) throw new Error('Export cancelled');
        const t = start + i / fps;
        if (ctx.comp.w !== W || ctx.comp.h !== H) throw new Error(`The render size changed to ${ctx.comp.w}x${ctx.comp.h} during the export (it should stay ${W}x${H}); stopped at frame ${i + 1} so the file is not left with a corrupt tail`);
        await ctx.pool.seekTo(visibleRequests(p, t), 10000);
        if (mb) { if (ctx.comp.renderBlurred(p, t, mb) > 1) blurred++; } else ctx.comp.render(p, t);
        buf = ctx.comp.readPixels(buf);
        await ctx.api('export:frame', buf);
        if (i % 4 === 0 || i === frames - 1) ctx.emit('export-progress', { frame: i + 1, frames, seconds: (performance.now() - t0) / 1000 });
      }
      const res = await ctx.api('export:finish');
      return { ...res, frames, fps, width: W, height: H, duration: r3(frames / fps), hasAudio: r.hasAudio, seconds: r3((performance.now() - t0) / 1000), ...(mb ? { motionBlur: { samples: mb.samples, shutter: mb.shutter, framesBlurred: blurred } } : {}) };
    } catch (e) {
      await ctx.api('export:cancel').catch(() => {});
      throw e;
    } finally {
      ctx.exporting = false;
      ctx.applyPreviewSize();
      ctx.requestRender();
    }
  };

  return {
    names: () => Object.keys(C),
    has: (m) => Object.prototype.hasOwnProperty.call(C, m),
    async run(method, params = {}) {
      const fn = C[method];
      if (!fn) throw new Error(`Unknown command "${method}". Known commands: ${Object.keys(C).join(', ')}`);
      // An export reads the project and the compositor on every frame; anything that edits, seeks, resizes or captures meanwhile corrupts it
      if (ctx.exporting && !DURING_EXPORT.has(method)) throw new Error(`An export is running, so "${method}" has to wait. Let it finish, or cancel it first`);
      if (ctx.voiceover.recording && !DURING_VOICEOVER.has(method)) throw new Error(`A voiceover is being recorded, so "${method}" has to wait. Stop it (stopVoiceover) or discard it (cancelVoiceover) first`);
      return fn(params || {});
    },
  };
}
