// Media element pool: one <video>/<audio> per clip (so two halves of one file can show at once), plus images.
import { activeItems, clamp, clipsAt, sourceTimeAt } from '../../core/project.mjs';

export const fileUrl = (path) => 'app://casimo/f/' + encodeURIComponent(path);

export function clipVolume(project, clip, t) {
  const track = project.tracks.find((x) => x.id === clip.trackId);
  if ((track && track.muted) || clip.muteAudio) return 0;
  const lt = t - clip.start, dur = (clip.out - clip.in) / clip.speed;
  const fi = clip.fadeIn > 0 ? clamp(lt / clip.fadeIn, 0, 1) : 1;
  const fo = clip.fadeOut > 0 ? clamp((dur - lt) / clip.fadeOut, 0, 1) : 1;
  return clip.volume * fi * fo;
}

const mediaOf = (project, clip) => (clip.type === 'media' ? project.media.find((m) => m.id === clip.mediaId) : null);

// Clips whose pictures are visible at t (including both sides of a transition).
export function visibleRequests(project, t) {
  const reqs = [];
  const push = (clip) => { const m = mediaOf(project, clip); if (m) reqs.push({ clip, media: m, t, volume: 0 }); };
  for (const it of activeItems(project, t)) { if (it.kind === 'clip') push(it.clip); else { push(it.from); push(it.to); } }
  return reqs;
}

// Everything that should be sounding / decoding at t while playing.
export function playbackRequests(project, t) {
  const map = new Map();
  const add = (clip, factor = 1) => {
    const m = mediaOf(project, clip);
    if (!m) return;
    const volume = clipVolume(project, clip, t) * factor;
    const old = map.get(clip.id);
    if (!old || volume > old.volume) map.set(clip.id, { clip, media: m, t, volume });
  };
  for (const c of clipsAt(project, t)) add(c);
  for (const it of activeItems(project, t)) {
    if (it.kind === 'transition') { add(it.from, 1 - it.progress); add(it.to, it.progress); }
  }
  return [...map.values()];
}

export class MediaPool {
  constructor() { this.entries = new Map(); this.images = new Map(); this.max = 12; }

  _drop(id) {
    const e = this.entries.get(id);
    if (!e) return;
    try { e.el.pause(); e.el.removeAttribute('src'); e.el.load(); } catch { /* element already gone */ }
    this.entries.delete(id);
  }

  // Drop the least recently used elements once over the cap. `keep` is never dropped: it is the entry being handed out right now.
  _evict(keep) {
    if (this.entries.size <= this.max) return;
    const order = [...this.entries.entries()].filter(([, e]) => e !== keep).sort((a, b) => a[1].used - b[1].used);
    for (const [id] of order) { if (this.entries.size <= this.max) break; this._drop(id); }
  }

  entry(clip, media) {
    let e = this.entries.get(clip.id);
    if (e && (e.mediaId !== media.id || e.src !== (media.playPath || media.path))) { this._drop(clip.id); e = null; }
    if (!e) {
      const el = document.createElement(media.kind === 'audio' ? 'audio' : 'video');
      el.preload = 'auto'; el.playsInline = true;
      el.src = fileUrl(media.playPath || media.path);
      e = { el, mediaId: media.id, src: media.playPath || media.path, used: performance.now(), error: null };
      el.addEventListener('error', () => { e.error = (el.error && el.error.message) || 'This file cannot be decoded'; });
      this.entries.set(clip.id, e);
      this._evict(e); // was _evict() before `used` was set, which made a new element the oldest and dropped it at once whenever 12 already existed
    }
    e.used = performance.now();
    return e;
  }

  image(media) {
    let im = this.images.get(media.id);
    if (!im) { im = new Image(); im.src = fileUrl(media.playPath || media.path); this.images.set(media.id, im); }
    return im;
  }

  sourceTime(clip, media, t) {
    return clamp(sourceTimeAt(clip, t), 0, Math.max(0, (media.duration || 0) - 0.03));
  }

  // The current picture for a clip, or null when it is not decoded yet.
  frameOf(clip, media) {
    if (media.kind === 'image') {
      const im = this.image(media);
      return im.complete && im.naturalWidth ? { el: im, w: im.naturalWidth, h: im.naturalHeight, key: 'img:' + media.id } : null;
    }
    if (media.kind !== 'video') return null;
    const e = this.entry(clip, media);
    const el = e.el;
    if (el.readyState < 2 || !el.videoWidth) return null;
    return { el, w: el.videoWidth, h: el.videoHeight, key: clip.id + ':' + el.currentTime.toFixed(4) };
  }

  errorOf(clip, media) { const e = this.entries.get(clip.id); return e ? e.error : null; }

  // Park every needed element on its exact frame (scrubbing and export).
  async seekTo(reqs, timeout = 5000) {
    const jobs = [];
    const keep = new Set();
    for (const { clip, media, t } of reqs) {
      if (media.kind === 'image') { jobs.push(this._imageReady(this.image(media), timeout)); continue; } // a picture still decoding would be drawn as nothing
      keep.add(clip.id);
      const e = this.entry(clip, media);
      if (!e.el.paused) e.el.pause();
      jobs.push(this._seekEl(e.el, this.sourceTime(clip, media, t), timeout));
    }
    for (const [id, e] of this.entries) if (!keep.has(id) && !e.el.paused) e.el.pause();
    await Promise.all(jobs);
  }

  // Resolves once an image has loaded (or failed, or the timeout passed): `complete` is true for a failed load too, which is fine here.
  _imageReady(im, timeout) {
    if (im.complete) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); im.removeEventListener('load', done); im.removeEventListener('error', done); resolve(); };
      const timer = setTimeout(done, timeout);
      im.addEventListener('load', done); im.addEventListener('error', done);
    });
  }

  _seekEl(el, target, timeout) {
    return new Promise((resolve) => {
      let finished = false;
      const finish = () => { if (finished) return; finished = true; clearTimeout(timer); el.removeEventListener('seeked', finish); el.removeEventListener('loadeddata', start); resolve(); };
      const timer = setTimeout(finish, timeout);
      const start = () => {
        if (el.error) return finish();
        if (el.readyState < 2) { el.addEventListener('loadeddata', start, { once: true }); return; }
        if (Math.abs(el.currentTime - target) < 1e-3 && !el.seeking) return finish();
        el.addEventListener('seeked', finish, { once: true });
        el.currentTime = target;
      };
      start();
    });
  }

  // Playing: keep elements running, in sync and at the right volume.
  sync(reqs) {
    const keep = new Set();
    for (const { clip, media, t, volume } of reqs) {
      if (media.kind === 'image') continue;
      keep.add(clip.id);
      const e = this.entry(clip, media);
      const el = e.el;
      const target = this.sourceTime(clip, media, t);
      el.playbackRate = clamp(clip.speed, 0.0625, 16);
      el.volume = clamp(volume, 0, 1);
      el.muted = volume <= 0.0001;
      if (Math.abs(el.currentTime - target) > 0.25 && !el.seeking) el.currentTime = target;
      if (el.paused) el.play().catch(() => {});
    }
    for (const [id, e] of this.entries) if (!keep.has(id) && !e.el.paused) e.el.pause();
  }

  // Get an upcoming clip decoded and parked on its first frame.
  warm(clip, media) {
    if (media.kind === 'image') { this.image(media); return; }
    const e = this.entry(clip, media);
    if (e.el.paused && Math.abs(e.el.currentTime - clip.in) > 0.05 && !e.el.seeking && e.el.readyState >= 1) e.el.currentTime = clip.in;
  }

  pauseAll() { for (const e of this.entries.values()) if (!e.el.paused) e.el.pause(); }

  forget(mediaId) {
    for (const [id, e] of [...this.entries]) if (e.mediaId === mediaId) this._drop(id);
    this.images.delete(mediaId);
  }

  dispose() { for (const id of [...this.entries.keys()]) this._drop(id); this.images.clear(); }
}
