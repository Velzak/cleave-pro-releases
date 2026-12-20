// Modal dialogs: confirm and export.
import { formatTimecode, projectDuration } from '../../core/project.mjs';

const host = () => document.getElementById('modal');
export function closeModal() { const m = host(); m.hidden = true; m.innerHTML = ''; }

function open(html) {
  const m = host();
  m.innerHTML = `<div class="dialog">${html}</div>`;
  m.hidden = false;
  return m.firstElementChild;
}

export { open as openDialog }; // for dialogs that live in their own file (voiceover)

export function confirmDialog(message, okLabel = 'OK', danger = false) {
  return new Promise((resolve) => {
    const d = open(`<h2>Cleave Pro</h2><div class="body"><div>${message}</div></div><div class="foot"><button data-no>Cancel</button><button data-ok class="${danger ? 'danger' : 'primary'}">${okLabel}</button></div>`);
    const done = (v) => { closeModal(); resolve(v); };
    d.querySelector('[data-no]').onclick = () => done(false);
    d.querySelector('[data-ok]').onclick = () => done(true);
    d.querySelector('[data-ok]').focus();
  });
}

const FORMATS = [
  ['h264', 'H.264 (MP4)', [16, 20, 26]],
  ['h265', 'H.265 (MP4)', [20, 24, 29]],
  ['vp9', 'VP9 (WebM)', [24, 31, 38]],
  ['prores', 'ProRes 422 HQ (MOV)', [0, 0, 0]],
];

export function showExportDialog(ctx) {
  const p = ctx.project, dur = projectDuration(p);
  if (!(dur > 0)) { ctx.toast('The timeline is empty: add some clips first.', 'error'); return; }
  const d = open(`
    <h2>Export video</h2>
    <div class="body" id="ex-form">
      <div class="dim">${p.settings.width}×${p.settings.height} · ${p.settings.fps} fps · ${formatTimecode(dur, p.settings.fps)}</div>
      <div class="row"><label>Format</label><select id="ex-fmt">${FORMATS.map((f) => `<option value="${f[0]}">${f[1]}</option>`).join('')}</select></div>
      <div class="row"><label>Quality</label><select id="ex-q"><option value="0">High</option><option value="1" selected>Balanced</option><option value="2">Small file</option></select></div>
      <div class="row"><label>Size</label><select id="ex-scale"><option value="1">100% (${p.settings.width}×${p.settings.height})</option><option value="0.75">75%</option><option value="0.5">50%</option></select></div>
      <div class="row"><label>Motion blur</label><select id="ex-mb"><option value="0">Off</option><option value="4">Light</option><option value="8">Film</option><option value="16">Smooth</option></select></div>
    </div>
    <div class="body" id="ex-prog" hidden><div id="ex-msg">Starting…</div><div class="bar"><i id="ex-bar"></i></div></div>
    <div class="foot"><button id="ex-cancel">Cancel</button><button id="ex-go" class="primary">Export…</button></div>`);
  const $ = (s) => d.querySelector(s);
  let running = false;
  const off = ctx.on('export-progress', ({ frame, frames, seconds }) => {
    $('#ex-form').hidden = true; $('#ex-prog').hidden = false;
    $('#ex-bar').style.width = `${(frame / frames) * 100}%`;
    const eta = frame > 3 ? Math.max(0, (seconds / frame) * (frames - frame)) : null;
    $('#ex-msg').textContent = `Rendering frame ${frame} of ${frames}${eta !== null ? ` · about ${Math.ceil(eta)}s left` : ''}`;
  });
  const finish = () => { off(); closeModal(); };
  $('#ex-cancel').onclick = () => { if (running) { ctx.commands.run('cancelExport'); $('#ex-msg').textContent = 'Cancelling…'; } else finish(); };
  $('#ex-go').onclick = async () => {
    const fmt = FORMATS.find((f) => f[0] === $('#ex-fmt').value);
    running = true;
    $('#ex-go').disabled = true;
    try {
      const res = await ctx.commands.run('exportVideo', { codec: fmt[0], crf: fmt[2][+$('#ex-q').value] || undefined, scale: +$('#ex-scale').value, motionBlur: +$('#ex-mb').value });
      if (res.canceled) { running = false; $('#ex-go').disabled = false; return; }
      $('#ex-form').hidden = true; $('#ex-prog').hidden = false;
      $('#ex-bar').style.width = '100%';
      $('#ex-msg').innerHTML = `Done: ${res.frames} frames in ${res.seconds}s<br><span class="dim">${res.out.replace(/</g, '&lt;')} (${(res.bytes / 1048576).toFixed(1)} MB)</span>`;
      $('#ex-cancel').textContent = 'Close';
      ctx.toast('Export finished', 'ok');
    } catch (e) {
      ctx.toast(String(e.message || e), 'error');
      finish();
    } finally { running = false; }
  };
}
