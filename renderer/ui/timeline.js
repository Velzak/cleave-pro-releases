// The timeline: ruler, track headers, clips, transitions, playhead, dragging, trimming, drag-and-drop.
import { icon } from './icons.js';
import { fileUrl } from '../gl/media.js';
import { DRAG_TYPE } from './panels.js';
import { clipEnd, clipDuration, projectDuration, findFreeStart, clamp } from '../../core/project.mjs';

const ROW_V = 62, ROW_A = 48;
const STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const zoomFromSlider = (v) => 2 * Math.pow(300, v / 100);
const sliderFromZoom = (z) => (100 * Math.log(z / 2)) / Math.log(300);

function rulerLabel(t, step) {
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const sec = step < 1 ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function initTimeline(ctx) {
  const $ = (s) => document.querySelector(s);
  const scroll = $('#tl-scroll'), content = $('#tl-content'), headers = $('#tl-headers'), zoomEl = $('#tl-zoom');
  let drag = null, renderQueued = false;
  const rowH = (t) => (t.kind === 'video' ? ROW_V : ROW_A);
  const X = (t) => t * ctx.zoom;
  const track = (id) => ctx.project.tracks.find((t) => t.id === id);

  // ------------------------------------------------------------ drawing
  function rulerHtml(width) {
    const step = STEPS.find((s) => s * ctx.zoom >= 84) || STEPS[STEPS.length - 1];
    const minor = (step * ctx.zoom) / 5 >= 14 ? step / 5 : 0;
    let out = '';
    for (let t = 0; t * ctx.zoom < width; t += step) out += `<div class="tick" style="left:${X(t)}px"><span>${rulerLabel(t, step)}</span></div>`;
    if (minor) for (let t = 0; t * ctx.zoom < width; t += minor) if (Math.abs(t / step - Math.round(t / step)) > 1e-6) out += `<div class="tick minor" style="left:${X(t)}px"></div>`;
    return out;
  }

  function clipHtml(c, t) {
    const p = ctx.project, m = c.mediaId ? p.media.find((x) => x.id === c.mediaId) : null;
    const kind = c.type === 'text' ? 'text' : m ? m.kind : 'video';
    const th = m && kind !== 'audio' ? ctx.assets.thumbs.get(m.id) : null;
    const wave = m && m.hasAudio && ctx.assets.waves.get(m.id);
    const name = c.type === 'text' ? String(c.text.text).replace(/\s*\n\s*/g, ' ') : c.name;
    const off = m && ctx.assets.offline.has(m.id);
    return `<div class="clip ${kind}${ctx.selection.clipId === c.id ? ' sel' : ''}${t.locked ? ' locked' : ''}" data-clip="${c.id}" style="left:${X(c.start)}px;width:${Math.max(3, X(clipDuration(c)))}px">
      ${th ? `<div class="thumbs" style="background-image:url('${fileUrl(th)}')"></div>` : ''}
      ${wave ? `<canvas class="wave" data-media="${m.id}" data-part="${kind === 'audio' ? 'full' : 'bottom'}"></canvas>` : ''}
      <div class="label">${off ? icon('warning', 12) : ''}<span>${esc(name)}</span>${c.effects.length ? '<span class="fxb">fx</span>' : ''}${c.speed !== 1 ? `<span class="fxb">${Math.round(c.speed * 100) / 100}×</span>` : ''}</div>
      <div class="h l"></div><div class="h r"></div></div>`;
  }

  function render() {
    const p = ctx.project;
    const end = Math.max(projectDuration(p), 1);
    const width = Math.max(scroll.clientWidth, (end + Math.max(10, end * 0.25)) * ctx.zoom);
    content.style.width = `${width}px`;
    headers.innerHTML = '<div class="hdr-ruler"></div>' + p.tracks.map((t) => `<div class="th" style="height:${rowH(t)}px" data-track="${t.id}">
        <span class="tname" title="Double-click to rename">${esc(t.name)}</span>
        ${t.kind === 'video' ? `<button data-th="hidden" class="${t.hidden ? 'on' : ''}" title="${t.hidden ? 'Show' : 'Hide'} track">${icon(t.hidden ? 'eyeOff' : 'eye', 14)}</button>` : ''}
        <button data-th="muted" class="${t.muted ? 'on' : ''}" title="${t.muted ? 'Unmute' : 'Mute'} track">${icon(t.muted ? 'mute' : 'volume', 14)}</button>
        <button data-th="locked" class="${t.locked ? 'on' : ''}" title="${t.locked ? 'Unlock' : 'Lock'} track">${icon(t.locked ? 'lock' : 'unlock', 14)}</button></div>`).join('');
    let html = `<div class="tl-ruler" style="width:${width}px">${rulerHtml(width)}</div>`;
    for (const t of p.tracks) {
      const clips = p.clips.filter((c) => c.trackId === t.id).map((c) => clipHtml(c, t)).join('');
      const trans = p.transitions.filter((tr) => tr.trackId === t.id).map((tr) => {
        const a = p.clips.find((c) => c.id === tr.fromClipId);
        if (!a) return '';
        const def = ctx.registry.get(tr.effectId);
        return `<div class="trans${ctx.selection.transitionId === tr.id ? ' sel' : ''}" data-tr="${tr.id}" title="${esc(def ? def.name : tr.effectId)} · ${Math.round(tr.duration * 100) / 100}s" style="left:${X(clipEnd(a) - tr.duration / 2)}px;width:${Math.max(8, X(tr.duration))}px"><span>${def ? esc(def.name) : ''}</span></div>`;
      }).join('');
      html += `<div class="track ${t.kind}${t.hidden ? ' hidden' : ''}" data-track="${t.id}" style="height:${rowH(t)}px;width:${width}px">${clips}${trans}</div>`;
    }
    html += '<div id="snapline"></div><div id="playhead"></div>';
    content.innerHTML = html;
    content.querySelectorAll('canvas.wave').forEach(drawWave);
    updatePlayhead();
    headers.scrollTop = scroll.scrollTop;
  }
  const scheduleRender = () => { if (renderQueued || drag) return; renderQueued = true; requestAnimationFrame(() => { renderQueued = false; if (!drag) render(); }); };

  function drawWave(canvas) {
    const m = ctx.project.media.find((x) => x.id === canvas.dataset.media), w = ctx.assets.waves.get(m.id);
    const el = canvas.closest('.clip');
    const c = ctx.project.clips.find((x) => x.id === el.dataset.clip);
    if (!w || !c) return;
    const cw = clamp(Math.round(el.clientWidth), 2, 4096), ch = Math.max(8, el.clientHeight);
    canvas.width = cw; canvas.height = ch;
    const g = canvas.getContext('2d'), bottom = canvas.dataset.part === 'bottom';
    const base = bottom ? ch - 1 : ch / 2, maxAmp = bottom ? ch * 0.32 : ch * 0.42;
    g.fillStyle = bottom ? 'rgba(255,255,255,.6)' : 'rgba(255,255,255,.8)';
    const dur = clipDuration(c);
    for (let x = 0; x < cw; x++) {
      const t0 = c.in + (x / cw) * dur * c.speed, t1 = c.in + ((x + 1) / cw) * dur * c.speed;
      let pk = 0;
      for (let i = Math.floor(t0 * w.rate); i <= Math.ceil(t1 * w.rate) && i < w.peaks.length; i++) if (w.peaks[i] > pk) pk = w.peaks[i];
      const amp = Math.max(0.5, pk * maxAmp);
      if (bottom) g.fillRect(x, base - amp * 2, 1, amp * 2); else g.fillRect(x, base - amp, 1, amp * 2);
    }
  }

  function updatePlayhead() {
    const ph = $('#playhead');
    if (!ph) return;
    const x = X(ctx.time);
    ph.style.left = `${x}px`;
    if (ctx.playing && (x > scroll.scrollLeft + scroll.clientWidth - 50 || x < scroll.scrollLeft)) scroll.scrollLeft = Math.max(0, x - 80);
  }

  function setZoom(z, anchorX) {
    const old = ctx.zoom;
    ctx.zoom = clamp(z, 2, 600);
    const ax = anchorX ?? scroll.clientWidth / 2;
    const tAnchor = (scroll.scrollLeft + ax) / old;
    render();
    scroll.scrollLeft = Math.max(0, tAnchor * ctx.zoom - ax);
    zoomEl.value = String(sliderFromZoom(ctx.zoom));
  }

  // ------------------------------------------------------------ interaction
  const timeAt = (e) => Math.max(0, (e.clientX - scroll.getBoundingClientRect().left + scroll.scrollLeft) / ctx.zoom);
  const trackRowAt = (y) => [...content.querySelectorAll('.track')].find((r) => { const b = r.getBoundingClientRect(); return y >= b.top && y < b.bottom; }) || null;

  function snapPoints(excludeId) {
    const pts = [0, ctx.time];
    for (const c of ctx.project.clips) if (c.id !== excludeId) pts.push(c.start, clipEnd(c));
    return pts;
  }
  // Returns the adjusted values and the time of the snap line, if any. `edges` are offsets from the value being moved.
  function snap(value, edges, excludeId) {
    if (!ctx.snap) return { value, line: null };
    const lim = 9 / ctx.zoom;
    let best = null;
    for (const pt of snapPoints(excludeId)) for (const off of edges) { const d = pt - (value + off); if (Math.abs(d) <= lim && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, line: pt }; }
    return best ? { value: value + best.d, line: best.line } : { value, line: null };
  }
  function showSnap(t) { const s = $('#snapline'); if (!s) return; if (t === null) s.style.display = 'none'; else { s.style.display = 'block'; s.style.left = `${X(t)}px`; } }

  scroll.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.tl-ruler')) { ctx.pause(); const move = (ev) => ctx.seek(timeAt(ev)); move(e); window.addEventListener('pointermove', move); window.addEventListener('pointerup', () => window.removeEventListener('pointermove', move), { once: true }); return; }
    const tr = e.target.closest('.trans');
    if (tr) { ctx.select({ transitionId: tr.dataset.tr }); return; }
    const el = e.target.closest('.clip');
    if (!el) { if (e.target.closest('.track')) ctx.select({}); return; }
    const c = ctx.project.clips.find((x) => x.id === el.dataset.clip);
    if (!c) return;
    ctx.select({ clipId: c.id });
    if (track(c.trackId).locked) return;
    const h = e.target.closest('.h');
    drag = { mode: h ? (h.classList.contains('l') ? 'trimL' : 'trimR') : 'move', id: c.id, el, x0: e.clientX, y0: e.clientY, start: c.start, end: clipEnd(c), dur: clipDuration(c), trackId: c.trackId, target: c.trackId, moved: false, at: c.start };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  });

  function onMove(e) {
    if (!drag) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 3) return;
    drag.moved = true;
    const dt = (e.clientX - drag.x0) / ctx.zoom;
    if (drag.mode === 'move') {
      const s = snap(Math.max(0, drag.start + dt), [0, drag.dur], drag.id);
      drag.at = Math.max(0, s.value);
      const row = trackRowAt(e.clientY), tk = row && track(row.dataset.track), own = track(drag.trackId);
      if (tk && tk.kind === own.kind && !tk.locked) {
        drag.target = tk.id;
        if (drag.el.parentElement !== row) row.appendChild(drag.el);
      }
      drag.el.style.left = `${X(drag.at)}px`;
      drag.el.classList.toggle('bad', Math.abs(findFreeStart(ctx.project, drag.target, drag.at, drag.dur, drag.id) - drag.at) > 1e-3);
      showSnap(s.line);
    } else {
      const left = drag.mode === 'trimL';
      const s = snap((left ? drag.start : drag.end) + dt, [0], drag.id);
      ctx.commands.run('trimClip', left ? { clipId: drag.id, start: s.value, _coalesce: 'trim:' + drag.id } : { clipId: drag.id, end: s.value, _coalesce: 'trim:' + drag.id }).catch(() => {});
      const c = ctx.project.clips.find((x) => x.id === drag.id);
      if (c) { drag.el.style.left = `${X(c.start)}px`; drag.el.style.width = `${Math.max(3, X(clipDuration(c)))}px`; }
      showSnap(s.line);
    }
  }

  async function onUp() {
    window.removeEventListener('pointermove', onMove);
    const d = drag;
    drag = null;
    showSnap(null);
    if (d && d.moved && d.mode === 'move') await ctx.exec('moveClip', { clipId: d.id, start: d.at, trackId: d.target, onOverlap: 'nudge' });
    render();
  }

  // Drag-and-drop from the left panel.
  const dragHas = (e) => e.dataTransfer && [...e.dataTransfer.types].includes(DRAG_TYPE);
  content.addEventListener('dragover', (e) => {
    if (!dragHas(e)) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'copy';
    content.querySelectorAll('.track.dragover').forEach((x) => x.classList.remove('dragover'));
    const row = e.target.closest('.track'); if (row) row.classList.add('dragover');
  });
  content.addEventListener('dragleave', (e) => { if (e.target === content || !content.contains(e.relatedTarget)) content.querySelectorAll('.track.dragover').forEach((x) => x.classList.remove('dragover')); });
  content.addEventListener('drop', (e) => {
    if (!dragHas(e)) return;
    e.preventDefault();
    content.querySelectorAll('.track.dragover').forEach((x) => x.classList.remove('dragover'));
    const d = JSON.parse(e.dataTransfer.getData(DRAG_TYPE));
    const row = e.target.closest('.track'), el = e.target.closest('.clip');
    if (d.type === 'media') {
      if (!row) return;
      ctx.exec('addClip', { mediaId: d.id, trackId: row.dataset.track, start: timeAt(e), onOverlap: 'nudge' });
    } else if (d.type === 'effect') {
      if (!el) return ctx.toast('Drop the effect onto a clip.', 'error');
      ctx.exec('addEffect', { clipId: el.dataset.clip, effectId: d.id });
    } else if (d.type === 'transition') {
      if (!el) return ctx.toast('Drop the transition onto a clip, next to the clip it should join.', 'error');
      const c = ctx.project.clips.find((x) => x.id === el.dataset.clip);
      const r = el.getBoundingClientRect(), leftHalf = e.clientX < r.left + r.width / 2;
      const other = ctx.project.clips.find((o) => o.trackId === c.trackId && o.id !== c.id && Math.abs(leftHalf ? clipEnd(o) - c.start : o.start - clipEnd(c)) < 1e-3);
      if (!other) return ctx.toast(`No clip touches the ${leftHalf ? 'start' : 'end'} of this clip. Place two clips back to back first.`, 'error');
      ctx.exec('addTransition', leftHalf ? { fromClipId: other.id, toClipId: c.id, effectId: d.id } : { fromClipId: c.id, toClipId: other.id, effectId: d.id });
    }
  });

  scroll.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    setZoom(ctx.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX - scroll.getBoundingClientRect().left);
  }, { passive: false });
  scroll.addEventListener('scroll', () => { headers.scrollTop = scroll.scrollTop; });
  zoomEl.addEventListener('input', () => setZoom(zoomFromSlider(+zoomEl.value)));

  headers.addEventListener('click', (e) => {
    const b = e.target.closest('[data-th]');
    if (!b) return;
    const id = b.closest('.th').dataset.track;
    ctx.exec('setTrack', { trackId: id, [b.dataset.th]: !track(id)[b.dataset.th] });
  });
  headers.addEventListener('dblclick', (e) => {
    const span = e.target.closest('.tname');
    if (!span) return;
    const id = span.closest('.th').dataset.track;
    const input = document.createElement('input');
    input.type = 'text'; input.value = track(id).name; input.style.cssText = 'width:62px;padding:1px 3px';
    span.replaceWith(input); input.focus(); input.select();
    let done = false;
    const commit = (save) => { if (done) return; done = true; if (save && input.value.trim()) ctx.exec('setTrack', { trackId: id, name: input.value.trim() }); else render(); };
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') commit(true); if (ev.key === 'Escape') commit(false); ev.stopPropagation(); });
    input.addEventListener('blur', () => commit(true));
  });

  // ------------------------------------------------------------ events
  ctx.on('project', scheduleRender);
  ctx.on('waves', scheduleRender);
  ctx.on('media', scheduleRender);
  ctx.on('effects', scheduleRender);
  ctx.on('time', updatePlayhead);
  ctx.on('selection', () => {
    content.querySelectorAll('.clip.sel, .trans.sel').forEach((x) => x.classList.remove('sel'));
    const s = ctx.selection;
    if (s.clipId) content.querySelector(`[data-clip="${s.clipId}"]`)?.classList.add('sel');
    if (s.transitionId) content.querySelector(`[data-tr="${s.transitionId}"]`)?.classList.add('sel');
  });
  ctx.on('zoom', (f) => setZoom(ctx.zoom * f));
  ctx.on('view-timeline', ({ zoom, scroll: from }) => { // the setView command: pixels per second, and the time at the left edge
    if (zoom) setZoom(Number(zoom), 0);
    if (from !== undefined) scroll.scrollLeft = Math.max(0, Number(from) * ctx.zoom);
  });
  ctx.on('fit', () => { setZoom((scroll.clientWidth - 40) / Math.max(1, projectDuration(ctx.project))); scroll.scrollLeft = 0; });
  new ResizeObserver(scheduleRender).observe(scroll);

  zoomEl.value = String(sliderFromZoom(ctx.zoom));
  render();
}
