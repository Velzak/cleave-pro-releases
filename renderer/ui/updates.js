// Updates: a version label in the top bar, an "Update available" button that appears when the main process finds a newer release,
// and one dialog that shows the state (checking, available, downloading, ready) with the buttons that make sense for it.
// The main process does the network work; nothing is downloaded until the person clicks "Download update".
import { openDialog, closeModal } from './dialogs.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (s) => document.querySelector(s);

export function initUpdates(ctx) {
  const api = ctx.api;
  let st = { enabled: false, state: 'idle', current: '', version: null, notes: '', percent: 0, message: '' };
  let announced = null;      // the version we already showed a toast for in this session
  let dialog = null;         // the open dialog element, if any

  const pill = $('#btn-update'), ver = $('#btn-version');
  ctx.update = { get state() { return st; }, open: () => openUpdates() };

  function paintBar() {
    ver.textContent = st.current ? `v${st.current}` : '';
    const show = st.state === 'available' || st.state === 'downloading' || st.state === 'ready';
    pill.hidden = !show;
    pill.textContent = st.state === 'downloading' ? `Downloading ${st.percent}%` : st.state === 'ready' ? 'Restart to update' : 'Update available';
    pill.classList.toggle('ready', st.state === 'ready');
  }

  function body() {
    switch (st.state) {
      case 'checking': return { text: 'Checking for updates…', buttons: [['close', 'Close']] };
      case 'available': return {
        text: `Cleave Pro ${esc(st.version)} is available. You have ${esc(st.current)}.`,
        notes: st.notes, warn: st.message,
        buttons: [['close', 'Later'], ['download', 'Download update', true]],
      };
      case 'downloading': return { text: `Downloading Cleave Pro ${esc(st.version)}…`, progress: st.percent, buttons: [['close', 'Close']] };
      case 'ready': return {
        text: `Cleave Pro ${esc(st.version)} is ready to install.`,
        sub: 'Restarting takes a few seconds. If you would rather wait, it installs by itself the next time you close Cleave Pro.',
        buttons: [['close', 'Later'], ['install', 'Restart and update', true]],
      };
      case 'error': return { text: esc(st.message || 'Could not check for updates.'), buttons: [['close', 'Close'], ['check', 'Try again', true]] };
      case 'none': return { text: `You have the latest version (${esc(st.current)}).`, buttons: [['close', 'Close'], ['check', 'Check again']] };
      default: return {
        text: st.enabled ? `Cleave Pro ${esc(st.current)}` : `Cleave Pro ${esc(st.current)}. ${esc(st.message || 'Updates are only checked in the installed app.')}`,
        buttons: st.enabled ? [['close', 'Close'], ['check', 'Check for updates', true]] : [['close', 'Close']],
      };
    }
  }

  function paintDialog() {
    if (!dialog || !dialog.isConnected) { dialog = null; return; }
    const b = body();
    dialog.innerHTML = `<h2>Updates</h2><div class="body">
      <div>${b.text}</div>
      ${b.sub ? `<div class="dim">${esc(b.sub)}</div>` : ''}
      ${b.warn ? `<div class="vo-status vo-error">${esc(b.warn)}</div>` : ''}
      ${b.progress !== undefined ? `<div class="bar"><i style="width:${Number(b.progress) || 0}%"></i></div>` : ''}
      ${b.notes ? `<div class="dim">What is new</div><pre class="upd-notes">${esc(b.notes)}</pre>` : ''}
      <div class="dim">Cleave Pro was vibecoded as fuck.</div>
    </div><div class="foot">${b.buttons.map(([id, label, primary]) => `<button data-u="${id}" class="${primary ? 'primary' : ''}">${esc(label)}</button>`).join('')}</div>`;
    for (const btn of dialog.querySelectorAll('[data-u]')) btn.onclick = () => act(btn.dataset.u);
  }

  async function act(id) {
    if (id === 'close') { dialog = null; closeModal(); return; }
    if (id === 'check') { st = await api('update:check'); }
    else if (id === 'download') { api('update:download').then((s) => { st = s; paintBar(); paintDialog(); }).catch(() => {}); st = { ...st, state: 'downloading', percent: 0, message: '' }; }
    else if (id === 'install') { await restart(); return; }
    paintBar(); paintDialog();
  }

  // Restarting closes the editor, so it must not throw away work or cut off a render or a recording.
  async function restart() {
    if (ctx.exporting) { ctx.toast('An export is running. Restart to update after it finishes.', 'error'); return; }
    if (ctx.voiceover.recording) { ctx.toast('A voiceover is being recorded. Finish it before restarting.', 'error'); return; }
    if (ctx.store.dirty) { ctx.toast('Save your project first, then restart to update.', 'error'); return; }
    ctx.voiceover.cancel();
    dialog = null; closeModal();
    await api('update:install');
  }

  function openUpdates() {
    if (ctx.voiceover.dialogOpen) { ctx.toast('Finish the voiceover first.', 'error'); return; }
    dialog = openDialog('');
    paintDialog();
    api('update:state').then((s) => { st = s; paintBar(); paintDialog(); }).catch(() => {});
  }

  window.casimo.on('update:status', (s) => {
    const was = st.state;
    st = s; paintBar(); paintDialog();
    if (s.state === 'available' && announced !== s.version && was !== 'downloading') {
      announced = s.version;
      ctx.toast(`New update available: Cleave Pro ${s.version}. Click "Update available" at the top.`, 'ok', 12000);
    }
  });
  pill.onclick = openUpdates;
  ver.onclick = openUpdates;
  api('update:state').then((s) => { st = s; paintBar(); }).catch(() => {});
}
