// Inspector: edits the selected clip (transform, blend, speed, audio, text, effects), transition, or the project.
import { icon } from './icons.js';
import { isKeyed, evalValue, clipDuration, clamp, BLEND_MODES, DEFAULT_PROPS } from '../../core/project.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (v) => (typeof v === 'number' ? String(Number(v.toFixed(3))) : esc(v));
const FONTS = ['Segoe UI', 'Arial', 'Arial Black', 'Bahnschrift', 'Calibri', 'Cambria', 'Consolas', 'Courier New', 'Georgia', 'Impact', 'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana', 'Comic Sans MS'];
const SIZES = [[1920, 1080, '1920×1080 (Full HD)'], [1280, 720, '1280×720 (HD)'], [3840, 2160, '3840×2160 (4K)'], [1080, 1920, '1080×1920 (vertical)'], [1080, 1080, '1080×1080 (square)']];

export function initInspector(ctx) {
  const root = document.getElementById('inspector');
  let sig = '';

  const clip = () => ctx.project.clips.find((c) => c.id === ctx.selection.clipId);
  const trans = () => ctx.project.transitions.find((t) => t.id === ctx.selection.transitionId);
  const media = (c) => (c && c.mediaId ? ctx.project.media.find((m) => m.id === c.mediaId) : null);
  const lt = (c) => clamp(ctx.time - c.start, 0, clipDuration(c));
  const fps = () => ctx.project.settings.fps;

  // ------------------------------------------------------------ value access
  function boxOf(c, target) {
    const [kind, a, b] = target.split(':');
    if (kind === 'prop') return { box: c.props, key: a, def: DEFAULT_PROPS[a] };
    if (kind === 'fx') {
      const fx = c.effects.find((e) => e.id === a), d = fx && ctx.registry.get(fx.effectId), p = d && d.params.find((x) => x.name === b);
      return fx ? { box: fx.params, key: b, def: p ? p.default : 0, param: p } : null;
    }
    return null;
  }
  function read(target) {
    const [kind, a, b] = target.split(':');
    const c = clip();
    if (kind === 'proj') return a === 'name' ? ctx.project.name : ctx.project.settings[a];
    if (kind === 'tr') { const t = trans(); if (!t) return ''; if (a === 'duration') return t.duration; if (a === 'effectId') return t.effectId; const d = ctx.registry.get(t.effectId), p = d && d.params.find((x) => x.name === a); return t.params[a] ?? (p ? p.default : 0); }
    if (!c) return '';
    if (kind === 'clip') return c[a];
    if (kind === 'text') return c.text[a];
    if (kind === 'fxon') { const fx = c.effects.find((e) => e.id === a); return fx ? fx.enabled : false; }
    const bx = boxOf(c, target);
    if (!bx) return '';
    const raw = bx.box[bx.key];
    return evalValue(raw === undefined ? bx.def : raw, lt(c));
  }
  function kfState(target) {
    const c = clip(), bx = c && boxOf(c, target);
    if (!bx || !isKeyed(bx.box[bx.key])) return 'none';
    return bx.box[bx.key].keys.some((k) => Math.abs(k.t - lt(c)) < 0.5 / fps()) ? 'on' : 'keyed';
  }

  function write(target, value, live) {
    const [kind, a, b] = target.split(':');
    const c = clip(), co = live ? { _coalesce: target } : {};
    if (kind === 'proj') return ctx.exec('setProjectSettings', { [a]: value });
    if (kind === 'tr') return ctx.exec('setTransition', { transitionId: ctx.selection.transitionId, ...(a === 'duration' ? { duration: value } : { params: { [a]: value } }), ...co });
    if (!c) return;
    if (kind === 'clip') return ctx.exec('setClip', { clipId: c.id, [a]: value, ...co });
    if (kind === 'text') return ctx.exec('setClip', { clipId: c.id, text: { [a]: value }, ...co });
    if (kind === 'fxon') return ctx.exec('setEffect', { clipId: c.id, fxId: a, enabled: value });
    const bx = boxOf(c, target);
    if (!bx) return;
    if (isKeyed(bx.box[bx.key])) {
      const prop = kind === 'prop' ? { prop: a } : { fxId: a, param: b };
      return ctx.exec('setKeyframe', { clipId: c.id, ...prop, t: lt(c), value, ...co });
    }
    return kind === 'prop' ? ctx.exec('setClip', { clipId: c.id, props: { [a]: value }, ...co }) : ctx.exec('setEffect', { clipId: c.id, fxId: a, params: { [b]: value }, ...co });
  }

  // ------------------------------------------------------------ html pieces
  const kfBtn = (target) => `<button class="kf ${kfState(target)}" data-kf="${target}" title="Keyframe (shift-click clears all)">${icon('diamond', 13)}</button>`;
  function rowNum(label, target, o = {}) {
    const v = read(target);
    return `<div class="row"><label title="${esc(label)}">${esc(label)}</label><input type="range" data-t="${target}" min="${o.min ?? 0}" max="${o.max ?? 100}" step="${o.step ?? 1}" value="${fmt(v)}"><input type="number" data-t="${target}" step="${o.step ?? 1}" value="${fmt(v)}">${o.key ? kfBtn(target) : '<span></span>'}</div>`;
  }
  const rowCheck = (label, target) => `<div class="row noslider"><label>${esc(label)}</label><span><input type="checkbox" data-t="${target}"${read(target) ? ' checked' : ''}></span><span></span></div>`;
  const rowColor = (label, target) => `<div class="row noslider"><label>${esc(label)}</label><span><input type="color" data-t="${target}" value="${esc(read(target))}"></span><span></span></div>`;
  const rowSelect = (label, target, opts) => `<div class="row noslider"><label>${esc(label)}</label><select data-t="${target}">${opts.map(([v, n]) => `<option value="${esc(v)}"${String(read(target)) === String(v) ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select><span></span></div>`;
  const section = (title, body) => `<div class="sec"><div class="sec-h">${esc(title)}</div><div class="sec-b">${body}</div></div>`;

  function paramRows(def, prefix) {
    return def.params.map((p) => {
      const t = `${prefix}:${p.name}`, key = prefix.startsWith('fx');
      if (p.type === 'float') return rowNum(p.label, t, { min: p.min, max: p.max, step: p.step, key });
      if (p.type === 'int') return `<div class="row noslider"><label>${esc(p.label)}</label><input type="number" data-t="${t}" step="1" value="${fmt(read(t))}"><span></span></div>`;
      if (p.type === 'bool') return rowCheck(p.label, t);
      return rowColor(p.label, t);
    }).join('');
  }

  function effectCard(c, fx, i) {
    const def = ctx.registry.get(fx.effectId);
    const name = def ? def.name : `Missing: ${fx.effectId}`;
    const err = def && (def.error || def.compileError);
    let body = '';
    if (def) {
      body = paramRows(def, `fx:${fx.id}`);
      if (def.usesLut) {
        const cur = fx.params.lutFile || '';
        body += `<div class="row noslider"><label>LUT file</label><select data-lut="${fx.id}"><option value="">(none: identity)</option>${ctx.luts.map((l) => `<option value="${esc(l.path)}"${l.path === cur ? ' selected' : ''}>${esc(l.name)}</option>`).join('')}${cur && !ctx.luts.some((l) => l.path === cur) ? `<option value="${esc(cur)}" selected>${esc(cur.split(/[\\/]/).pop())}</option>` : ''}</select><span></span></div>
          <div class="row noslider"><label></label><button data-fxact="lut:${fx.id}">Browse for a .cube…</button><span></span></div>`;
      }
    }
    return `<div class="card${fx.enabled ? '' : ' off'}">
      <div class="card-h"><input type="checkbox" data-t="fxon:${fx.id}"${fx.enabled ? ' checked' : ''} title="Enable"><span class="name">${esc(name)}</span>
        <button class="ghost icon-only" data-fxact="up:${fx.id}"${i === 0 ? ' disabled' : ''}>${icon('up', 13)}</button>
        <button class="ghost icon-only" data-fxact="down:${fx.id}"${i === c.effects.length - 1 ? ' disabled' : ''}>${icon('down', 13)}</button>
        <button class="ghost icon-only danger" data-fxact="rm:${fx.id}">${icon('x', 13)}</button></div>
      ${err ? `<div class="errtext">${esc(err)}</div>` : ''}${body ? `<div class="card-b">${body}</div>` : ''}</div>`;
  }

  function addEffectPicker() {
    const defs = ctx.registry.list('effect'), cats = [...new Set(defs.map((d) => d.category))].sort((a, b) => (a === 'Custom') - (b === 'Custom') || a.localeCompare(b));
    return `<div class="inline"><select id="add-fx" class="fill"><option value="">Add an effect…</option>${cats.map((cat) => `<optgroup label="${esc(cat)}">${defs.filter((d) => d.category === cat && !d.error).map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')}</optgroup>`).join('')}</select>
      <button data-fxact="import" title="Import your own effects">${icon('plus', 14)}</button></div>`;
  }

  // ------------------------------------------------------------ the three views
  function clipView(c) {
    const m = media(c), p = ctx.project.settings, isAudio = m && m.kind === 'audio', hasPicture = !isAudio;
    const hasAudio = isAudio || (m && m.hasAudio);
    let h = `<div class="clip-title"><input type="text" data-t="clip:name" value="${esc(c.type === 'text' ? 'Text' : c.name)}"${c.type === 'text' ? ' disabled' : ''}>
      <button class="icon-only" data-clipact="split" title="Split at playhead">${icon('scissors')}</button>
      <button class="icon-only" data-clipact="dup" title="Duplicate">${icon('copy')}</button>
      <button class="icon-only danger" data-clipact="del" title="Delete">${icon('trash')}</button></div>`;
    if (c.type === 'text') {
      const T = c.text;
      h += section('Text', `<textarea data-t="text:text" rows="3">${esc(T.text)}</textarea>
        ${rowSelect('Font', 'text:font', [...new Set([T.font, ...FONTS])].map((f) => [f, f]))}
        ${rowNum('Size', 'text:size', { min: 8, max: 400, step: 1 })}
        ${rowColor('Colour', 'text:color')}
        <div class="row noslider"><label>Style</label><span class="inline"><label class="inline"><input type="checkbox" data-t="text:bold"${T.bold ? ' checked' : ''}> Bold</label><label class="inline"><input type="checkbox" data-t="text:italic"${T.italic ? ' checked' : ''}> Italic</label></span><span></span></div>
        <div class="row noslider"><label>Align</label><span class="seg">${['left', 'center', 'right'].map((a) => `<button data-seg="text:align" data-v="${a}" class="${T.align === a ? 'on' : ''}">${a[0].toUpperCase() + a.slice(1)}</button>`).join('')}</span><span></span></div>
        ${rowNum('Outline', 'text:strokeWidth', { min: 0, max: 30, step: 0.5 })}${rowColor('Outline colour', 'text:strokeColor')}
        ${rowCheck('Shadow', 'text:shadow')}${rowCheck('Box behind', 'text:bg')}${T.bg ? rowColor('Box colour', 'text:bgColor') : ''}`, 'text');
    }
    if (hasPicture) {
      h += section('Transform', `${rowNum('Position X', 'prop:x', { min: -p.width, max: p.width, step: 1, key: true })}${rowNum('Position Y', 'prop:y', { min: -p.height, max: p.height, step: 1, key: true })}
        ${rowNum('Scale %', 'prop:scale', { min: 0, max: 400, step: 0.5, key: true })}${rowNum('Rotation', 'prop:rotation', { min: -360, max: 360, step: 0.5, key: true })}
        ${rowNum('Opacity %', 'prop:opacity', { min: 0, max: 100, step: 0.5, key: true })}
        ${rowSelect('Blend', 'clip:blend', BLEND_MODES.map((b) => [b, b[0].toUpperCase() + b.slice(1)]))}`, 'film');
    }
    if (m && m.kind !== 'image') h += section('Time', rowNum('Speed', 'clip:speed', { min: 0.1, max: 8, step: 0.05 }), 'play');
    if (hasAudio) {
      h += section('Audio', `${rowNum('Volume', 'clip:volume', { min: 0, max: 1, step: 0.01 })}${rowCheck('Mute', 'clip:muteAudio')}
        <div class="row noslider"><label>Fade in (s)</label><input type="number" data-t="clip:fadeIn" min="0" step="0.1" value="${fmt(c.fadeIn)}"><span></span></div>
        <div class="row noslider"><label>Fade out (s)</label><input type="number" data-t="clip:fadeOut" min="0" step="0.1" value="${fmt(c.fadeOut)}"><span></span></div>`, 'volume');
    }
    if (hasPicture) h += section('Effects', `${c.effects.map((fx, i) => effectCard(c, fx, i)).join('')}${addEffectPicker()}`, 'fx');
    return h;
  }

  function transitionView(t) {
    const def = ctx.registry.get(t.effectId), defs = ctx.registry.list('transition');
    const a = ctx.project.clips.find((c) => c.id === t.fromClipId), b = ctx.project.clips.find((c) => c.id === t.toClipId);
    const maxD = a && b ? Math.min(clipDuration(a), clipDuration(b)) : 5;
    return `<div class="clip-title"><b class="fill">Transition</b><button class="icon-only danger" data-clipact="rmtr" title="Remove">${icon('trash')}</button></div>`
      + section('Type', `<select data-t="tr:effectId">${defs.map((d) => `<option value="${esc(d.id)}"${d.id === t.effectId ? ' selected' : ''}>${esc(d.name)}</option>`).join('')}</select>
        ${rowNum('Duration (s)', 'tr:duration', { min: 0.05, max: maxD, step: 0.05 })}
        ${def ? paramRows(def, 'tr') : ''}`, 'transition');
  }

  function projectView() {
    const p = ctx.project, s = p.settings, hasSize = SIZES.some((z) => z[0] === s.width && z[1] === s.height);
    return section('Project', `<div class="row noslider"><label>Name</label><input type="text" data-t="proj:name" value="${esc(p.name)}"><span></span></div>
      <div class="row noslider"><label>Frame size</label><select data-t="proj:size">${SIZES.map((z) => `<option value="${z[0]}x${z[1]}"${z[0] === s.width && z[1] === s.height ? ' selected' : ''}>${z[2]}</option>`).join('')}${hasSize ? '' : `<option selected>${s.width}×${s.height}</option>`}</select><span></span></div>
      <div class="row noslider"><label>Frame rate</label><select data-t="proj:fps">${[...new Set([23.976, 24, 25, 29.97, 30, 50, 60, s.fps])].sort((x, y) => x - y).map((f) => `<option value="${f}"${f === s.fps ? ' selected' : ''}>${f} fps</option>`).join('')}</select><span></span></div>
      <div class="dim">${p.clips.length} clips · ${p.media.length} media files · ${p.tracks.length} tracks</div>`, 'film');
  }

  // ------------------------------------------------------------ render / sync
  function signature() {
    const s = ctx.selection, c = clip(), t = trans();
    if (t) return `tr:${t.id}:${t.effectId}:${ctx.registry.list('transition').length}`;
    if (!c) return `proj:${ctx.project.settings.width}x${ctx.project.settings.height}:${ctx.project.settings.fps}:${ctx.project.clips.length}`;
    const keyed = Object.keys(DEFAULT_PROPS).map((k) => (isKeyed(c.props[k]) ? 1 : 0)).join('') + c.effects.map((fx) => Object.values(fx.params).map((v) => (isKeyed(v) ? 1 : 0)).join('')).join('|');
    return `clip:${c.id}:${c.type}:${c.text ? c.text.bg + c.text.align : ''}:${c.effects.map((fx) => fx.id + fx.effectId + fx.enabled + (fx.params.lutFile || '')).join(',')}:${keyed}:${ctx.luts.length}:${ctx.effectErrors.length}`;
  }
  function render() {
    const c = clip(), t = trans();
    root.innerHTML = t ? transitionView(t) : c ? clipView(c) : projectView();
    sig = signature();
  }
  function sync() {
    const s = signature();
    if (s !== sig) { const top = root.scrollTop; render(); root.scrollTop = top; return; }
    const active = document.activeElement;
    root.querySelectorAll('[data-t]').forEach((el) => {
      if (el === active || el.dataset.t === 'proj:size') return;
      const v = read(el.dataset.t);
      if (el.type === 'checkbox') { if (el.checked !== !!v) el.checked = !!v; }
      else if (String(el.value) !== (typeof v === 'number' ? fmt(v) : String(v))) el.value = typeof v === 'number' ? fmt(v) : v;
    });
    root.querySelectorAll('[data-kf]').forEach((b) => { b.className = `kf ${kfState(b.dataset.kf)}`; });
  }

  // ------------------------------------------------------------ events
  function parse(el) {
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'number' || el.type === 'range') { const n = parseFloat(el.value); return Number.isFinite(n) ? n : null; }
    return el.value;
  }
  function onValue(el, live) {
    const target = el.dataset.t;
    if (!target) return;
    const v = parse(el);
    if (v === null) return;
    if (target === 'proj:size') { const [w, h] = String(v).split('x').map(Number); return ctx.exec('setProjectSettings', { width: w, height: h }); }
    if (target === 'tr:effectId') return ctx.exec('setTransition', { transitionId: ctx.selection.transitionId, effectId: v });
    write(target, v, live);
  }
  root.addEventListener('input', (e) => { const el = e.target; if (el.dataset.t && (el.type === 'range' || el.type === 'color' || el.tagName === 'TEXTAREA' || el.type === 'text')) onValue(el, true); });
  root.addEventListener('change', (e) => {
    const el = e.target;
    if (el.dataset.lut) { const c = clip(); return ctx.exec('setEffect', { clipId: c.id, fxId: el.dataset.lut, params: { lutFile: el.value } }); }
    if (el.id === 'add-fx') { if (el.value) { ctx.exec('addEffect', { clipId: ctx.selection.clipId, effectId: el.value }); } return; }
    if (el.dataset.t && el.type !== 'range') onValue(el, false);
  });
  root.addEventListener('click', async (e) => {
    const c = clip();
    const kf = e.target.closest('[data-kf]');
    if (kf && c) {
      const target = kf.dataset.kf, bx = boxOf(c, target), [kind, a, b] = target.split(':');
      const sel = kind === 'prop' ? { prop: a } : { fxId: a, param: b };
      const st = kfState(target);
      if (e.shiftKey) return ctx.exec('clearKeyframes', { clipId: c.id, ...sel });
      if (st === 'on') return ctx.exec('removeKeyframe', { clipId: c.id, ...sel, t: lt(c) });
      return ctx.exec('setKeyframe', { clipId: c.id, ...sel, t: lt(c), value: Number(read(target)) });
    }
    const seg = e.target.closest('[data-seg]');
    if (seg) return write(seg.dataset.seg, seg.dataset.v, false);
    const ca = e.target.closest('[data-clipact]');
    if (ca) {
      const a = ca.dataset.clipact;
      if (a === 'split') return ctx.exec('splitClip', { clipId: c.id });
      if (a === 'dup') return ctx.exec('duplicateClip', { clipId: c.id });
      if (a === 'del') return ctx.exec('deleteClip', { clipId: c.id });
      if (a === 'rmtr') return ctx.exec('removeTransition', { transitionId: ctx.selection.transitionId });
    }
    const fa = e.target.closest('[data-fxact]');
    if (fa) {
      const [act, id] = fa.dataset.fxact.split(':');
      if (act === 'import') return ctx.exec('importEffects', {});
      if (act === 'rm') return ctx.exec('removeEffect', { clipId: c.id, fxId: id });
      if (act === 'up' || act === 'down') { const i = c.effects.findIndex((x) => x.id === id); return ctx.exec('moveEffect', { clipId: c.id, fxId: id, index: i + (act === 'up' ? -1 : 1) }); }
      if (act === 'lut') { const path = await ctx.api('dialog:openLut'); if (path) { const r = await ctx.api('effects:import', [path]); await ctx.reloadEffects(); return ctx.exec('setEffect', { clipId: c.id, fxId: id, params: { lutFile: r.luts.find((l) => l.name === path.split(/[\\/]/).pop())?.path || path } }); } }
    }
  });
  root.addEventListener('contextmenu', (e) => {
    const kf = e.target.closest('[data-kf]'), c = clip();
    if (!kf || !c) return;
    e.preventDefault();
    const [kind, a, b] = kf.dataset.kf.split(':');
    ctx.exec('clearKeyframes', { clipId: c.id, ...(kind === 'prop' ? { prop: a } : { fxId: a, param: b }) });
  });

  ctx.on('selection', () => { render(); });
  ctx.on('project', () => sync());
  ctx.on('effects', () => { render(); });
  ctx.on('time', () => { if (!ctx.selection.clipId) return; if (ctx.playing || !root.contains(document.activeElement)) sync(); });
  render();
}
