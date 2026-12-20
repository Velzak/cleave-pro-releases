// Left panel: media bin, effects, transitions and text presets.
import { icon } from './icons.js';
import { fileUrl } from '../gl/media.js';
import { formatTimecode } from '../../core/project.mjs';
import { confirmDialog } from './dialogs.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const DRAG_TYPE = 'application/x-casimo';

const TEXT_PRESETS = [
  { name: 'Title', hint: 'Big centred title', text: 'Your title', size: 130, duration: 4 },
  { name: 'Subtitle', hint: 'Caption near the bottom', text: 'Subtitle goes here', size: 56, duration: 4, y: 380, bold: false },
  { name: 'Lower third', hint: 'Name tag with a background box', text: 'Name Surname\nRole or place', size: 44, duration: 5, y: 330, x: -430, align: 'left', bg: true, bgColor: '#0b0b0d', shadow: false },
  { name: 'Outlined', hint: 'Bold text with a thick outline', text: 'OUTLINED', size: 150, duration: 3, strokeWidth: 8, strokeColor: '#000000', font: 'Impact', bold: false },
];

export function initPanels(ctx) {
  const body = document.getElementById('left-body');
  const tabs = document.getElementById('left-tabs');
  let tab = 'media', query = '', mediaSig = '';

  tabs.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    tab = b.dataset.tab; query = '';
    tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    render();
  });

  ctx.on('view-tab', (name) => tabs.querySelector(`[data-tab="${name}"]`)?.click()); // the setView command

  function render() {
    if (tab === 'media') renderMedia();
    else if (tab === 'text') renderText();
    else renderFx(tab === 'effects' ? 'effect' : 'transition');
  }

  // ------------------------------------------------------------ media
  function renderMedia() {
    const p = ctx.project;
    mediaSig = JSON.stringify(p.media.map((m) => [m.id, ctx.assets.offline.has(m.id), !!ctx.assets.thumbs.get(m.id)]));
    const items = p.media.map((m) => {
      const th = ctx.assets.thumbs.get(m.id);
      const off = ctx.assets.offline.has(m.id);
      const kindIcon = m.kind === 'audio' ? 'music' : m.kind === 'image' ? 'image' : 'film';
      const sub = m.kind === 'audio' ? 'Audio' : `${m.width}×${m.height}${m.fps ? ` · ${Math.round(m.fps * 100) / 100} fps` : ''}`;
      return `<div class="media-item${off ? ' offline' : ''}" draggable="true" data-id="${m.id}" title="${esc(m.path)}${off ? '\n(file is missing)' : ''}">
        <div class="media-thumb"${th ? ` style="background-image:url('${fileUrl(th)}')"` : ''}>${th ? '' : icon(kindIcon, 28)}</div>
        <span class="media-badge">${off ? icon('warning', 11) : ''}${m.kind === 'image' ? 'Image' : formatTimecode(m.duration, ctx.project.settings.fps).slice(3)}</span>
        <div class="media-meta"><div class="media-name">${esc(m.name)}</div><div class="media-sub">${esc(sub)}</div></div>
        <button class="rm ghost icon-only danger" data-rm title="Remove from project">${icon('x', 12)}</button>
      </div>`;
    }).join('');
    body.innerHTML = `<div class="toolbar"><button data-imp>Import media</button></div>`
      + (p.media.length ? `<div class="media-grid">${items}</div>` : `<div class="empty">Nothing here yet. Import files or drop them on the window.</div>`);
  }

  body.addEventListener('click', async (e) => {
    if (e.target.closest('[data-imp]')) return ctx.exec('importMedia', {});
    const rm = e.target.closest('[data-rm]');
    if (rm) {
      const id = rm.closest('.media-item').dataset.id;
      const used = ctx.project.clips.filter((c) => c.mediaId === id).length;
      if (used && !(await confirmDialog(`This media is used by ${used} clip${used > 1 ? 's' : ''} on the timeline. Remove it and those clips?`, 'Remove', true))) return;
      return ctx.exec('removeMedia', { mediaId: id });
    }
    const act = e.target.closest('[data-fx-act]');
    if (act) {
      const a = act.dataset.fxAct;
      if (a === 'import') return ctx.exec('importEffects', {});
      if (a === 'folder') return ctx.api('effects:openFolder');
      if (a === 'reload') { const errs = await ctx.exec('reloadEffects', {}); if (errs && !errs.errors.length) ctx.toast('Effects reloaded', 'ok'); }
    }
    const preset = e.target.closest('[data-preset]');
    if (preset) return addPreset(TEXT_PRESETS[+preset.dataset.preset]);
  });
  body.addEventListener('dblclick', (e) => {
    const mi = e.target.closest('.media-item');
    if (mi && !e.target.closest('[data-rm]')) return ctx.exec('addClip', { mediaId: mi.dataset.id, start: ctx.time, onOverlap: 'nudge' });
    const fx = e.target.closest('.fx-item');
    if (fx) applyFx(fx.dataset.id, fx.dataset.kind);
  });
  body.addEventListener('dragstart', (e) => {
    const mi = e.target.closest('.media-item'), fx = e.target.closest('.fx-item');
    const data = mi ? { type: 'media', id: mi.dataset.id } : fx ? { type: fx.dataset.kind, id: fx.dataset.id } : null;
    if (!data) return;
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(data));
    e.dataTransfer.effectAllowed = 'copy';
  });

  // ------------------------------------------------------------ effects and transitions
  function applyFx(id, kind) {
    const sel = ctx.selection;
    if (kind === 'effect') {
      if (!sel.clipId) return ctx.toast('Select a clip first.', 'error');
      return ctx.exec('addEffect', { clipId: sel.clipId, effectId: id });
    }
    if (sel.transitionId) return ctx.exec('setTransition', { transitionId: sel.transitionId, effectId: id });
    if (!sel.clipId) return ctx.toast('Select a clip first.', 'error');
    return ctx.exec('addTransition', { clipId: sel.clipId, effectId: id });
  }

  function fxListHtml(kind) {
    const q = query.trim().toLowerCase();
    const defs = ctx.registry.list(kind).filter((d) => !q || d.name.toLowerCase().includes(q) || d.id.includes(q) || d.category.toLowerCase().includes(q));
    if (!defs.length) return `<div class="empty">${q ? 'No matches.' : 'Nothing here.'}</div>`;
    const cats = new Map();
    for (const d of defs) { if (!cats.has(d.category)) cats.set(d.category, []); cats.get(d.category).push(d); }
    const order = [...cats.keys()].sort((a, b) => (a === 'Custom') - (b === 'Custom') || a.localeCompare(b));
    return order.map((c) => `<div class="fx-cat">${esc(c)}</div>` + cats.get(c).map((d) => {
      const bad = d.error || d.compileError;
      return `<div class="fx-item" draggable="${bad ? 'false' : 'true'}" data-id="${esc(d.id)}" data-kind="${kind}" title="${bad ? esc(bad) : esc(d.id)}">
        <span>${esc(d.name)}</span>
        ${bad ? `<span class="err">${icon('warning', 14)}</span>` : d.origin === 'user' ? '<span class="tag">custom</span>' : ''}</div>`;
    }).join('')).join('');
  }

  function renderFx(kind) {
    const word = kind === 'effect' ? 'effects' : 'transitions';
    body.innerHTML = `<div class="toolbar"><input type="text" id="fx-q" placeholder="Search ${word}" value="${esc(query)}">
        <button class="icon-only" data-fx-act="import" title="Import your own .glsl effects or .cube LUTs">${icon('plus')}</button>
        <button class="icon-only" data-fx-act="folder" title="Open the custom effects folder">${icon('folder')}</button>
        <button data-fx-act="reload" title="Re-read the effects folder">Reload</button></div>
      <div id="fx-list">${fxListHtml(kind)}</div>`;
    const q = body.querySelector('#fx-q');
    q.addEventListener('input', () => { query = q.value; body.querySelector('#fx-list').innerHTML = fxListHtml(kind); });
  }

  // ------------------------------------------------------------ text
  async function addPreset(pr) {
    const { name, hint, x, y, ...rest } = pr;
    const c = await ctx.exec('addText', { ...rest, start: ctx.time });
    if (c && (x !== undefined || y !== undefined)) ctx.exec('setClip', { clipId: c.id, ...(x !== undefined ? { x } : {}), ...(y !== undefined ? { y } : {}) });
  }
  function renderText() {
    body.innerHTML = `<div class="fx-cat">Add at the playhead</div>`
      + TEXT_PRESETS.map((p, i) => `<div class="fx-item" data-preset="${i}" title="${esc(p.hint)}"><span>${esc(p.name)}</span></div>`).join('');
  }

  ctx.on('media', () => { if (tab === 'media') renderMedia(); });
  ctx.on('project', (info) => {
    if (tab !== 'media') return;
    const sig = JSON.stringify(ctx.project.media.map((m) => [m.id, ctx.assets.offline.has(m.id), !!ctx.assets.thumbs.get(m.id)]));
    if (sig !== mediaSig || (info && info.kind === 'load')) renderMedia();
  });
  ctx.on('effects', () => { if (tab === 'effects' || tab === 'transitions') render(); });
  render();
}
