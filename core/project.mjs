// Cleave Pro: pure project model. No DOM, no Electron. Used by the UI, the MCP layer and tests.
// All times are seconds. Mutating functions change the project in place and throw Error on bad input.

export const FORMAT_VERSION = 1;
export const BLEND_MODES = ['normal', 'add', 'multiply', 'screen'];
export const DEFAULT_PROPS = Object.freeze({ x: 0, y: 0, scale: 100, rotation: 0, opacity: 100 });
export const DEFAULT_TEXT = Object.freeze({
  text: 'Title', font: 'Segoe UI', size: 96, color: '#ffffff', bold: true, italic: false,
  align: 'center', strokeWidth: 0, strokeColor: '#000000', shadow: true, bg: false, bgColor: '#000000',
});

const EPS = 1e-6;
const MIN_DUR = 0.04;
const ADJ_TOL = 1e-3;

export const near = (a, b, eps = ADJ_TOL) => Math.abs(a - b) <= eps;
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export const clone = (x) => JSON.parse(JSON.stringify(x));
const even = (n) => { n = Math.max(2, Math.round(n)); return n % 2 ? n + 1 : n; };

export function uid(prefix = 'id') {
  const c = globalThis.crypto;
  const r = c && c.randomUUID ? c.randomUUID().replace(/-/g, '').slice(0, 8) : Math.random().toString(16).slice(2, 10);
  return `${prefix}_${r}`;
}

function num(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${name} must be a finite number`);
  return v;
}

function mkTrack(kind, name) {
  return { id: uid('t'), kind, name, muted: false, hidden: false, locked: false };
}

// ---------------------------------------------------------------- project

export function createProject({ name = 'Untitled', width = 1920, height = 1080, fps = 30 } = {}) {
  return {
    version: FORMAT_VERSION,
    name,
    settings: { width: even(width), height: even(height), fps: clamp(Number(fps) || 30, 1, 120) },
    media: [],
    // Display order, top to bottom. Video tracks render bottom (last) to top (first).
    tracks: [mkTrack('video', 'V3'), mkTrack('video', 'V2'), mkTrack('video', 'V1'), mkTrack('audio', 'A1'), mkTrack('audio', 'A2')],
    clips: [],
    transitions: [],
  };
}

export function normalizeProject(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Not a project file');
  if (typeof raw.version !== 'number') throw new Error('Not a Cleave Pro project (missing version)');
  if (raw.version > FORMAT_VERSION) throw new Error(`This project was saved by a newer Cleave Pro (format ${raw.version})`);
  const p = createProject({ name: raw.name, ...(raw.settings || {}) });
  p.media = (raw.media || []).map((m) => ({
    id: m.id || uid('m'), name: m.name || String(m.path || '').split(/[\\/]/).pop(), kind: m.kind || 'video', path: m.path || '',
    duration: m.duration || 0, width: m.width || 0, height: m.height || 0, fps: m.fps || 0,
    hasAudio: !!m.hasAudio, hasVideo: m.kind !== 'audio', playPath: m.playPath || null,
  }));
  if (raw.tracks && raw.tracks.length) p.tracks = raw.tracks.map((t) => ({ ...mkTrack(t.kind || 'video', t.name || 'Track'), ...t }));
  p.clips = (raw.clips || []).map(normClip);
  p.transitions = (raw.transitions || []).map((t) => ({ id: t.id || uid('tr'), params: {}, duration: 1, ...t }));
  pruneTransitions(p);
  return p;
}

function normClip(c) {
  const out = {
    id: c.id || uid('c'), type: c.type === 'text' ? 'text' : 'media', trackId: c.trackId, mediaId: c.mediaId || null,
    name: c.name || '', start: c.start || 0, in: c.in || 0, out: c.out ?? 5, speed: c.speed || 1,
    volume: c.volume ?? 1, muteAudio: !!c.muteAudio, fadeIn: c.fadeIn || 0, fadeOut: c.fadeOut || 0,
    blend: BLEND_MODES.includes(c.blend) ? c.blend : 'normal',
    props: { ...DEFAULT_PROPS, ...(c.props || {}) },
    effects: (c.effects || []).map((fx) => ({ id: fx.id || uid('fx'), effectId: fx.effectId, enabled: fx.enabled !== false, params: fx.params || {} })),
  };
  if (out.type === 'text') out.text = { ...DEFAULT_TEXT, ...(c.text || {}) };
  return out;
}

export function validateProject(p) {
  const problems = [];
  const trackIds = new Set(p.tracks.map((t) => t.id));
  const mediaIds = new Set(p.media.map((m) => m.id));
  const clipIds = new Set();
  for (const c of p.clips) {
    if (clipIds.has(c.id)) problems.push(`duplicate clip id ${c.id}`);
    clipIds.add(c.id);
    if (!trackIds.has(c.trackId)) problems.push(`clip ${c.id} is on a missing track`);
    if (c.type === 'media' && !mediaIds.has(c.mediaId)) problems.push(`clip ${c.id} uses missing media`);
    if (!(clipDuration(c) > 0)) problems.push(`clip ${c.id} has no duration`);
  }
  for (const t of p.tracks) {
    const cs = trackClips(p, t.id);
    for (let i = 1; i < cs.length; i++) if (cs[i].start < clipEnd(cs[i - 1]) - ADJ_TOL) problems.push(`clips ${cs[i - 1].id} and ${cs[i].id} overlap on ${t.name}`);
  }
  for (const tr of p.transitions) {
    const a = p.clips.find((c) => c.id === tr.fromClipId), b = p.clips.find((c) => c.id === tr.toClipId);
    if (!a || !b || a.trackId !== b.trackId || !near(clipEnd(a), b.start)) problems.push(`transition ${tr.id} is not between touching clips`);
  }
  return problems;
}

// ---------------------------------------------------------------- lookups

export function getTrack(p, id) { const t = p.tracks.find((x) => x.id === id); if (!t) throw new Error(`No track ${id}`); return t; }
export function getClip(p, id) { const c = p.clips.find((x) => x.id === id); if (!c) throw new Error(`No clip ${id}`); return c; }
export function getMedia(p, id) { const m = p.media.find((x) => x.id === id); if (!m) throw new Error(`No media ${id}`); return m; }
export const clipDuration = (c) => (c.out - c.in) / c.speed;
export const clipEnd = (c) => c.start + clipDuration(c);
export function trackClips(p, trackId) { return p.clips.filter((c) => c.trackId === trackId).sort((a, b) => a.start - b.start); }
export function projectDuration(p) { return p.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0); }
export function clipsAt(p, t) { return p.clips.filter((c) => c.start <= t + EPS && t < clipEnd(c) - EPS); }
export function sourceTimeAt(c, t) { return c.in + (t - c.start) * c.speed; }

function defaultTrack(p, kind) {
  const ts = p.tracks.filter((t) => t.kind === kind);
  if (!ts.length) throw new Error(`No ${kind} track`);
  return kind === 'video' ? ts[ts.length - 1] : ts[0]; // V1 (bottom) / A1 (top)
}

function overlapsAny(clips, start, dur) {
  return clips.some((c) => start < clipEnd(c) - EPS && start + dur > c.start + EPS);
}

export function findFreeStart(p, trackId, start, dur, ignoreId = null) {
  const clips = trackClips(p, trackId).filter((c) => c.id !== ignoreId);
  start = Math.max(0, start);
  if (!overlapsAny(clips, start, dur)) return start;
  const cand = [0];
  for (const c of clips) { cand.push(clipEnd(c)); cand.push(c.start - dur); }
  const ok = cand.map((s) => Math.max(0, s)).filter((s) => !overlapsAny(clips, s, dur));
  ok.sort((a, b) => Math.abs(a - start) - Math.abs(b - start));
  return ok[0];
}

function place(p, trackId, start, dur, ignoreId, onOverlap) {
  const free = findFreeStart(p, trackId, start, dur, ignoreId);
  if (Math.abs(free - Math.max(0, start)) > EPS) {
    if (onOverlap === 'nudge') return free;
    throw new Error(`That would overlap another clip on track ${getTrack(p, trackId).name}; nearest free start is ${free.toFixed(3)}s`);
  }
  return free;
}

// ---------------------------------------------------------------- media

export function addMedia(p, info) {
  if (!info || !info.path) throw new Error('Media needs a path');
  const dup = p.media.find((m) => m.path === info.path);
  if (dup) return dup;
  const kind = info.kind;
  if (!['video', 'audio', 'image'].includes(kind)) throw new Error(`Unknown media kind ${kind}`);
  const m = {
    id: uid('m'), name: info.name || info.path.split(/[\\/]/).pop(), kind, path: info.path,
    duration: kind === 'image' ? 0 : Number(info.duration) || 0, width: info.width || 0, height: info.height || 0,
    fps: info.fps || 0, hasAudio: !!info.hasAudio, hasVideo: kind !== 'audio', playPath: info.playPath || null,
  };
  p.media.push(m);
  return m;
}

export function removeMedia(p, id) {
  getMedia(p, id);
  for (const c of p.clips.filter((x) => x.mediaId === id)) deleteClip(p, c.id);
  p.media = p.media.filter((m) => m.id !== id);
}

// ---------------------------------------------------------------- tracks

export function addTrack(p, kind, name) {
  if (!['video', 'audio'].includes(kind)) throw new Error('Track kind must be video or audio');
  const same = p.tracks.filter((t) => t.kind === kind);
  const prefix = kind === 'video' ? 'V' : 'A';
  const t = mkTrack(kind, name || `${prefix}${same.length + 1}`);
  if (kind === 'video') p.tracks.unshift(t); // new video tracks go on top
  else p.tracks.push(t);
  return t;
}

export function setTrack(p, id, patch) {
  const t = getTrack(p, id);
  for (const k of ['name', 'muted', 'hidden', 'locked']) if (k in patch) t[k] = patch[k];
  return t;
}

// ---------------------------------------------------------------- clips

export function addClip(p, opts) {
  const m = getMedia(p, opts.mediaId);
  const track = opts.trackId ? getTrack(p, opts.trackId) : defaultTrack(p, m.kind === 'audio' ? 'audio' : 'video');
  if (m.kind === 'audio' && track.kind !== 'audio') throw new Error('Audio files go on an audio track');
  if (m.kind !== 'audio' && track.kind !== 'video') throw new Error('Video and images go on a video track');
  let tin = 0, tout;
  if (m.kind === 'image') { tout = opts.duration ?? 5; }
  else {
    tin = opts.in ?? 0; tout = opts.out ?? (opts.duration != null ? tin + opts.duration : m.duration);
    if (!(m.duration > 0)) throw new Error(`${m.name} has unknown duration`);
    tin = clamp(tin, 0, m.duration); tout = clamp(tout, tin + MIN_DUR, m.duration);
  }
  num(tin, 'in'); num(tout, 'out');
  if (!(tout - tin >= MIN_DUR)) throw new Error('Clip is too short');
  const start = place(p, track.id, opts.start ?? 0, tout - tin, null, opts.onOverlap);
  const c = {
    id: uid('c'), type: 'media', trackId: track.id, mediaId: m.id, name: m.name, start, in: tin, out: tout, speed: 1,
    volume: 1, muteAudio: false, fadeIn: 0, fadeOut: 0, blend: 'normal', props: { ...DEFAULT_PROPS }, effects: [],
  };
  p.clips.push(c);
  return c;
}

export function addTextClip(p, opts = {}) {
  const track = opts.trackId ? getTrack(p, opts.trackId) : p.tracks.find((t) => t.kind === 'video');
  if (track.kind !== 'video') throw new Error('Text goes on a video track');
  const dur = opts.duration ?? 3;
  if (!(dur >= MIN_DUR)) throw new Error('Text clip is too short');
  const start = place(p, track.id, opts.start ?? 0, dur, null, opts.onOverlap);
  const text = { ...DEFAULT_TEXT, ...(opts.text && typeof opts.text === 'object' ? opts.text : {}) };
  if (typeof opts.text === 'string') text.text = opts.text;
  const c = {
    id: uid('c'), type: 'text', trackId: track.id, mediaId: null, name: 'Text', start, in: 0, out: dur, speed: 1,
    volume: 1, muteAudio: true, fadeIn: 0, fadeOut: 0, blend: 'normal', props: { ...DEFAULT_PROPS }, effects: [], text,
  };
  p.clips.push(c);
  return c;
}

export function moveClip(p, id, { start, trackId, onOverlap } = {}) {
  const c = getClip(p, id);
  const dur = clipDuration(c);
  let tid = c.trackId;
  if (trackId && trackId !== c.trackId) {
    const nt = getTrack(p, trackId), ot = getTrack(p, c.trackId);
    if (nt.kind !== ot.kind) throw new Error('Cannot move a clip between video and audio tracks');
    tid = trackId;
  }
  const s = start === undefined ? c.start : num(start, 'start');
  c.start = place(p, tid, s, dur, c.id, onOverlap);
  c.trackId = tid;
  pruneTransitions(p);
  return c;
}

function eachValue(c, fn) {
  for (const k of Object.keys(c.props)) fn(c.props, k);
  for (const fx of c.effects) for (const k of Object.keys(fx.params)) fn(fx.params, k);
}
function shiftKeys(c, dt) {
  if (!dt) return;
  eachValue(c, (box, k) => { if (isKeyed(box[k])) box[k] = { keys: box[k].keys.map((x) => ({ t: x.t - dt, v: x.v })) }; });
}

// Move the left edge (start) and/or right edge (end) of a clip, in timeline seconds.
export function trimClip(p, id, { start, end } = {}) {
  const c = getClip(p, id);
  const m = c.mediaId ? getMedia(p, c.mediaId) : null;
  const finite = !!m && m.kind !== 'image';
  const others = trackClips(p, c.trackId).filter((o) => o.id !== c.id);
  const prevEnd = others.filter((o) => clipEnd(o) <= c.start + EPS).reduce((a, o) => Math.max(a, clipEnd(o)), 0);
  const nextStart = others.filter((o) => o.start >= clipEnd(c) - EPS).reduce((a, o) => Math.min(a, o.start), Infinity);
  if (start !== undefined) {
    const end0 = clipEnd(c);
    let ts = clamp(num(start, 'start'), prevEnd, end0 - MIN_DUR);
    if (finite) { const minTs = c.start - c.in / c.speed; ts = Math.max(ts, minTs); }
    const delta = ts - c.start;
    if (finite) c.in = Math.max(0, c.in + delta * c.speed); else { c.in = 0; c.out = (end0 - ts) * c.speed; }
    shiftKeys(c, delta);
    c.start = ts;
  }
  if (end !== undefined) {
    let te = clamp(num(end, 'end'), c.start + MIN_DUR, nextStart);
    let out = c.in + (te - c.start) * c.speed;
    if (finite && out > m.duration) out = m.duration;
    c.out = out;
  }
  pruneTransitions(p);
  return c;
}

export function splitClip(p, id, t) {
  const c = getClip(p, id);
  num(t, 't');
  if (!(t > c.start + MIN_DUR && t < clipEnd(c) - MIN_DUR)) throw new Error('Split point must be inside the clip');
  const r = clone(c);
  r.id = uid('c');
  r.start = t;
  r.in = c.in + (t - c.start) * c.speed;
  c.out = r.in;
  r.fadeIn = 0; c.fadeOut = 0;
  r.effects.forEach((fx) => { fx.id = uid('fx'); });
  shiftKeys(r, t - c.start);
  for (const tr of p.transitions) if (tr.fromClipId === c.id) tr.fromClipId = r.id;
  p.clips.push(r);
  return r;
}

export function deleteClip(p, id) {
  getClip(p, id);
  p.clips = p.clips.filter((c) => c.id !== id);
  p.transitions = p.transitions.filter((t) => t.fromClipId !== id && t.toClipId !== id);
}

export function duplicateClip(p, id) {
  const c = getClip(p, id);
  const d = clone(c);
  d.id = uid('c');
  d.effects.forEach((fx) => { fx.id = uid('fx'); });
  d.start = findFreeStart(p, c.trackId, clipEnd(c), clipDuration(c));
  p.clips.push(d);
  return d;
}

export function setClip(p, id, patch) {
  const c = getClip(p, id);
  for (const k of ['name']) if (k in patch) c[k] = String(patch[k]);
  for (const k of ['volume', 'fadeIn', 'fadeOut']) if (k in patch) c[k] = Math.max(0, num(patch[k], k));
  if ('muteAudio' in patch) c.muteAudio = !!patch.muteAudio;
  if ('blend' in patch) { if (!BLEND_MODES.includes(patch.blend)) throw new Error(`Blend must be one of ${BLEND_MODES.join(', ')}`); c.blend = patch.blend; }
  if ('speed' in patch) {
    const sp = clamp(num(patch.speed, 'speed'), 0.1, 8);
    const old = c.speed; c.speed = sp;
    if (overlapsAny(trackClips(p, c.trackId).filter((o) => o.id !== c.id), c.start, clipDuration(c))) { c.speed = old; throw new Error('Not enough room on the track for that speed'); }
    pruneTransitions(p);
  }
  if (patch.props) for (const [k, v] of Object.entries(patch.props)) {
    if (!(k in DEFAULT_PROPS)) throw new Error(`Unknown property ${k}`);
    c.props[k] = isKeyed(v) ? v : num(v, k);
  }
  if (patch.text) { if (c.type !== 'text') throw new Error('Not a text clip'); Object.assign(c.text, patch.text); }
  return c;
}

// ---------------------------------------------------------------- effects

export function addEffect(p, clipId, effectId, params = {}, index) {
  const c = getClip(p, clipId);
  if (!effectId) throw new Error('effectId required');
  const fx = { id: uid('fx'), effectId, enabled: true, params: { ...params } };
  if (index === undefined || index >= c.effects.length) c.effects.push(fx); else c.effects.splice(Math.max(0, index), 0, fx);
  return fx;
}

export function getEffect(p, clipId, fxId) {
  const fx = getClip(p, clipId).effects.find((x) => x.id === fxId);
  if (!fx) throw new Error(`No effect ${fxId} on clip ${clipId}`);
  return fx;
}

export function removeEffect(p, clipId, fxId) {
  getEffect(p, clipId, fxId);
  const c = getClip(p, clipId);
  c.effects = c.effects.filter((x) => x.id !== fxId);
}

export function moveEffect(p, clipId, fxId, newIndex) {
  const c = getClip(p, clipId);
  const i = c.effects.findIndex((x) => x.id === fxId);
  if (i < 0) throw new Error(`No effect ${fxId}`);
  const [fx] = c.effects.splice(i, 1);
  c.effects.splice(clamp(newIndex, 0, c.effects.length), 0, fx);
}

export function setEffect(p, clipId, fxId, patch) {
  const fx = getEffect(p, clipId, fxId);
  if (patch.enabled !== undefined) fx.enabled = !!patch.enabled; // not `'enabled' in patch`: a caller passing { enabled: undefined, params } (every slider drag did) would switch the effect off
  if (patch.params) Object.assign(fx.params, patch.params);
  return fx;
}

// ---------------------------------------------------------------- keyframes

export const isKeyed = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Array.isArray(v.keys);

export function evalValue(v, t) {
  if (!isKeyed(v)) return v;
  const k = v.keys;
  if (!k.length) return 0;
  if (t <= k[0].t) return k[0].v;
  if (t >= k[k.length - 1].t) return k[k.length - 1].v;
  for (let i = 1; i < k.length; i++) {
    if (t <= k[i].t) { const a = k[i - 1], b = k[i]; const f = (t - a.t) / (b.t - a.t || 1); return a.v + (b.v - a.v) * f; }
  }
  return k[k.length - 1].v;
}

// target: { prop: 'opacity' } or { fx: fxId, param: 'amount' }
export function resolveTarget(p, clipId, target) {
  const c = getClip(p, clipId);
  if (target.prop) {
    if (!(target.prop in DEFAULT_PROPS)) throw new Error(`Unknown property ${target.prop}`);
    return { box: c.props, key: target.prop };
  }
  const fx = getEffect(p, clipId, target.fx);
  return { box: fx.params, key: target.param };
}

export function setKeyframe(p, clipId, target, t, value) {
  num(t, 't'); num(value, 'value');
  const { box, key } = resolveTarget(p, clipId, target);
  let cur = box[key];
  const keys = isKeyed(cur) ? cur.keys.slice() : [];
  const i = keys.findIndex((k) => near(k.t, t, 1e-3));
  if (i >= 0) keys[i] = { t: keys[i].t, v: value }; else keys.push({ t, v: value });
  keys.sort((a, b) => a.t - b.t);
  box[key] = { keys };
}

export function removeKeyframe(p, clipId, target, t) {
  const { box, key } = resolveTarget(p, clipId, target);
  if (!isKeyed(box[key])) return;
  const keys = box[key].keys.filter((k) => !near(k.t, t, 1e-3));
  box[key] = keys.length ? { keys } : (box[key].keys[0] ? box[key].keys[0].v : 0);
}

export function clearKeyframes(p, clipId, target, t = 0) {
  const { box, key } = resolveTarget(p, clipId, target);
  if (isKeyed(box[key])) box[key] = evalValue(box[key], t);
}

// ---------------------------------------------------------------- transitions

export function addTransition(p, { fromClipId, toClipId, effectId, duration = 1, params = {} }) {
  const a = getClip(p, fromClipId), b = getClip(p, toClipId);
  if (a.trackId !== b.trackId) throw new Error('Transitions need two clips on the same track');
  if (!near(clipEnd(a), b.start)) throw new Error('Clips must touch (first clip must end exactly where the second starts)');
  if (!effectId) throw new Error('effectId required');
  const d = clamp(num(duration, 'duration'), 0.05, Math.min(clipDuration(a), clipDuration(b)));
  p.transitions = p.transitions.filter((t) => !(t.fromClipId === a.id && t.toClipId === b.id));
  const tr = { id: uid('tr'), trackId: a.trackId, fromClipId: a.id, toClipId: b.id, effectId, duration: d, params: { ...params } };
  p.transitions.push(tr);
  return tr;
}

export function setTransition(p, id, patch) {
  const tr = p.transitions.find((t) => t.id === id);
  if (!tr) throw new Error(`No transition ${id}`);
  if (patch.effectId) tr.effectId = patch.effectId;
  if ('duration' in patch) {
    const a = getClip(p, tr.fromClipId), b = getClip(p, tr.toClipId);
    tr.duration = clamp(num(patch.duration, 'duration'), 0.05, Math.min(clipDuration(a), clipDuration(b)));
  }
  if (patch.params) Object.assign(tr.params, patch.params);
  return tr;
}

export function removeTransition(p, id) {
  if (!p.transitions.some((t) => t.id === id)) throw new Error(`No transition ${id}`);
  p.transitions = p.transitions.filter((t) => t.id !== id);
}

export function pruneTransitions(p) {
  p.transitions = p.transitions.filter((tr) => {
    const a = p.clips.find((c) => c.id === tr.fromClipId), b = p.clips.find((c) => c.id === tr.toClipId);
    return a && b && a.trackId === b.trackId && near(clipEnd(a), b.start);
  });
  for (const tr of p.transitions) {
    const a = p.clips.find((c) => c.id === tr.fromClipId), b = p.clips.find((c) => c.id === tr.toClipId);
    tr.duration = Math.min(tr.duration, clipDuration(a), clipDuration(b));
  }
}

// Time window of a transition, centred on the cut.
export function transitionWindow(p, tr) {
  const a = getClip(p, tr.fromClipId);
  const cut = clipEnd(a);
  return { cut, from: cut - tr.duration / 2, to: cut + tr.duration / 2 };
}

// What the compositor draws at time t, bottom video track first. Items are
// { kind:'clip', track, clip } or { kind:'transition', track, tr, from, to, progress }.
// Clips that are part of an active transition are drawn by the transition item only.
export function activeItems(p, t) {
  const out = [];
  const vids = p.tracks.filter((x) => x.kind === 'video' && !x.hidden);
  for (let i = vids.length - 1; i >= 0; i--) {
    const track = vids[i];
    const used = new Set();
    for (const tr of p.transitions) {
      if (tr.trackId !== track.id) continue;
      const w = transitionWindow(p, tr);
      if (t >= w.from - EPS && t < w.to - EPS) {
        const from = getClip(p, tr.fromClipId), to = getClip(p, tr.toClipId);
        out.push({ kind: 'transition', track, tr, from, to, progress: clamp((t - w.from) / (w.to - w.from || 1), 0, 1) });
        used.add(from.id); used.add(to.id);
      }
    }
    for (const c of trackClips(p, track.id)) {
      if (!used.has(c.id) && c.start <= t + EPS && t < clipEnd(c) - EPS) out.push({ kind: 'clip', track, clip: c });
    }
  }
  return out;
}

// ---------------------------------------------------------------- history

export class Store {
  constructor(project) {
    this.project = project; this.undoStack = []; this.redoStack = []; this.dirty = false;
    this.listeners = new Set(); this._key = null; this._at = 0;
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(info) { for (const fn of this.listeners) fn(info); }
  _restore(json) {
    const obj = JSON.parse(json);
    for (const k of Object.keys(this.project)) delete this.project[k];
    Object.assign(this.project, obj);
  }
  // Run fn(project) as one undoable edit. Same `coalesce` key within 1s merges into one undo step.
  apply(label, fn, { coalesce = null } = {}) {
    const before = JSON.stringify(this.project);
    let result;
    try { result = fn(this.project); } catch (e) { this._restore(before); throw e; }
    if (JSON.stringify(this.project) === before) return result;
    const now = Date.now();
    const merge = coalesce && coalesce === this._key && now - this._at < 1000 && this.undoStack.length;
    if (!merge) { this.undoStack.push(before); if (this.undoStack.length > 200) this.undoStack.shift(); }
    this.redoStack = [];
    this._key = coalesce; this._at = now; this.dirty = true;
    this._emit({ label, kind: 'edit' });
    return result;
  }
  undo() {
    if (!this.undoStack.length) return false;
    this.redoStack.push(JSON.stringify(this.project));
    this._restore(this.undoStack.pop());
    this._key = null; this.dirty = true; this._emit({ label: 'undo', kind: 'undo' });
    return true;
  }
  redo() {
    if (!this.redoStack.length) return false;
    this.undoStack.push(JSON.stringify(this.project));
    this._restore(this.redoStack.pop());
    this._key = null; this.dirty = true; this._emit({ label: 'redo', kind: 'redo' });
    return true;
  }
  load(project) {
    for (const k of Object.keys(this.project)) delete this.project[k];
    Object.assign(this.project, project);
    this.undoStack = []; this.redoStack = []; this.dirty = false; this._key = null;
    this._emit({ label: 'load', kind: 'load' });
  }
  markClean() { this.dirty = false; this._emit({ label: 'clean', kind: 'clean' }); }
}

// ---------------------------------------------------------------- display helpers

export function formatTimecode(t, fps = 30) {
  const f = Math.max(1, Math.round(fps));
  const total = Math.round(Math.max(0, t) * f);
  const ff = total % f, s = Math.floor(total / f);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}:${pad(ff)}`;
}

export function summarizeProject(p) {
  const r = (x) => Math.round(x * 1000) / 1000;
  return {
    name: p.name, settings: p.settings, duration: r(projectDuration(p)),
    media: p.media.map((m) => ({ id: m.id, name: m.name, kind: m.kind, duration: r(m.duration), size: m.width ? `${m.width}x${m.height}` : undefined, hasAudio: m.hasAudio })),
    tracks: p.tracks.map((t) => ({
      id: t.id, name: t.name, kind: t.kind, muted: t.muted, hidden: t.hidden,
      clips: trackClips(p, t.id).map((c) => ({
        id: c.id, name: c.name, type: c.type, start: r(c.start), end: r(clipEnd(c)), in: r(c.in), out: r(c.out), speed: c.speed, volume: c.volume,
        blend: c.blend !== 'normal' ? c.blend : undefined,
        props: Object.fromEntries(Object.entries(c.props).filter(([k, v]) => isKeyed(v) || v !== DEFAULT_PROPS[k])),
        text: c.type === 'text' ? c.text.text : undefined,
        effects: c.effects.map((fx) => ({ id: fx.id, effect: fx.effectId, enabled: fx.enabled, params: fx.params })),
      })),
    })),
    transitions: p.transitions.map((t) => ({ id: t.id, track: t.trackId, from: t.fromClipId, to: t.toClipId, effect: t.effectId, duration: t.duration, params: t.params })),
  };
}
