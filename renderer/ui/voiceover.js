// Voiceover: record the microphone at the playhead.
// ctx.voiceover is the recorder (microphone, level meter, MediaRecorder, hand-off to the main process); showVoiceoverDialog is its window.
// The commands in commands.js (startVoiceover, stopVoiceover, ...) turn a finished take into a clip, so the dialog, the MCP server and the tests all go the same way.
// The microphone is only open while the dialog is, the dialog always shows it, and nothing is recorded until Record is pressed (or startVoiceover is called).
import { formatTimecode, projectDuration, clamp } from '../../core/project.mjs';
import { openDialog, closeModal } from './dialogs.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pickMime = () => ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'].find((m) => MediaRecorder.isTypeSupported(m)) || '';

function explain(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'The microphone is blocked. In Windows, open Settings > Privacy & security > Microphone and turn on "Let desktop apps access your microphone", then try again.';
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'No microphone was found. Plug one in, or pick another one from the list.';
  if (n === 'NotReadableError' || n === 'AbortError') return 'The microphone could not be opened. Another program may be using it.';
  return `Could not open the microphone: ${(e && e.message) || e}`;
}

let current = null; // the open dialog, if any

export function initVoiceover(ctx) {
  let stream = null, audio = null, timer = 0, rec = null, chunks = [], mime = '', t0 = 0, token = 0, playedAlong = false;

  const V = {
    state: 'idle', // idle (nothing open) | ready (microphone on, meter live) | countdown | recording | saving
    deviceId: '', level: 0, start: 0,
    get recording() { return V.state === 'countdown' || V.state === 'recording' || V.state === 'saving'; },
    get dialogOpen() { return !!current; },
    elapsed() { return V.state === 'recording' ? (performance.now() - t0) / 1000 : 0; },
  };
  const set = (state, extra = {}) => { V.state = state; ctx.emit('voiceover', { phase: state, ...extra }); };

  function releaseMic() {
    clearInterval(timer); timer = 0; V.level = 0;
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
    if (audio) { audio.close().catch(() => {}); audio = null; }
  }

  V.devices = async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput').map((d) => ({ id: d.deviceId, label: d.label || 'Microphone' }));

  // Open the dialog and the microphone (or switch to another microphone). Nothing is recorded yet.
  V.prepare = async (deviceId = '') => {
    if (V.recording) throw new Error('A voiceover is already being recorded');
    if (V.state === 'ready' && (!deviceId || deviceId === V.deviceId)) return;
    if (!current) {
      if (!document.getElementById('modal').hidden) throw new Error('Close the open dialog first');
      showVoiceoverDialog(ctx);
    }
    releaseMic();
    const constraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 };
    if (deviceId) constraints.deviceId = { exact: deviceId };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
      audio = new AudioContext();
      await audio.resume();
      const analyser = audio.createAnalyser(); analyser.fftSize = 1024; // only measured: never connected to the speakers, so it cannot feed back
      audio.createMediaStreamSource(stream).connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      timer = setInterval(() => { analyser.getFloatTimeDomainData(buf); let m = 0; for (let i = 0; i < buf.length; i++) m = Math.max(m, Math.abs(buf[i])); V.level = m; }, 40);
      V.deviceId = stream.getAudioTracks()[0].getSettings().deviceId || deviceId;
    } catch (e) {
      releaseMic();
      V.state = 'idle';
      const message = explain(e);
      ctx.emit('voiceover', { phase: 'error', message });
      throw new Error(message);
    }
    set('ready');
  };

  // Count in, then record from the playhead. With playAlong the timeline plays so you can speak to the picture.
  V.begin = async ({ countdown = 3, playAlong = true } = {}) => {
    if (V.state !== 'ready') throw new Error(V.state === 'idle' ? 'The microphone is not open: call prepare first' : `A voiceover is already ${V.state}`);
    if (!stream) throw new Error('The microphone is still opening; try again in a moment');
    const mine = ++token;
    set('countdown', { n: 0 });
    try {
      for (let n = clamp(Math.round(Number(countdown) || 0), 0, 10); n > 0; n--) {
        ctx.emit('voiceover', { phase: 'countdown', n });
        await sleep(1000);
        if (token !== mine) throw new Error('Voiceover cancelled');
      }
      const type = pickMime();
      rec = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 128000 } : { audioBitsPerSecond: 128000 });
      mime = rec.mimeType || type || 'audio/webm';
      chunks = [];
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      const started = new Promise((res) => { rec.onstart = res; });
      rec.start(1000);
      await started;
      if (token !== mine) { rec.onstop = null; try { rec.stop(); } catch { /* already stopped */ } throw new Error('Voiceover cancelled'); }
      t0 = performance.now(); V.start = ctx.time;
      const end = projectDuration(ctx.project);
      playedAlong = false;
      if (playAlong && end > 0 && ctx.time < end - 1e-3) { ctx.play(); playedAlong = ctx.playing; }
      set('recording');
    } catch (e) {
      if (token === mine && stream) set('ready');
      throw e;
    }
  };

  // Stop, hand the take to the main process (it becomes a WAV next to the project) and release the microphone.
  V.finish = async () => {
    if (V.state !== 'recording') throw new Error('No voiceover is being recorded');
    set('saving');
    const seconds = (performance.now() - t0) / 1000, start = V.start, type = mime;
    const stopped = new Promise((res) => { rec.onstop = res; });
    rec.stop();
    await stopped;
    if (playedAlong) ctx.pause();
    const blob = new Blob(chunks, { type }); chunks = []; rec = null;
    releaseMic();
    try {
      if (!blob.size) throw new Error('Nothing came in from the microphone, so there is nothing to add');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const r = await ctx.api('voiceover:save', { bytes, mime: type, projectPath: ctx.projectPath });
      return { path: r.path, start, seconds: Math.round(seconds * 1000) / 1000, peakDb: r.peakDb };
    } finally { set('idle'); }
  };

  // Throw the take away (if any) and close the microphone.
  V.cancel = () => {
    token++;
    if (rec) { rec.onstop = null; try { rec.stop(); } catch { /* already stopped */ } rec = null; }
    chunks = [];
    if (playedAlong) { ctx.pause(); playedAlong = false; }
    releaseMic();
    if (V.state !== 'idle') set('idle');
  };

  ctx.voiceover = V;
}

// ---------------------------------------------------------------- the dialog

export function showVoiceoverDialog(ctx) {
  if (current) return;
  const V = ctx.voiceover, fps = () => ctx.project.settings.fps;
  const d = openDialog(`
    <h2>Record voiceover</h2>
    <div class="body">
      <div class="row"><label>Microphone</label><select id="vo-dev" disabled><option>Opening the microphone…</option></select></div>
      <div class="vo-meter" aria-hidden="true"><i id="vo-level"></i></div>
      <div class="row"><label>Countdown</label><select id="vo-count"><option value="0">None</option><option value="3" selected>3 seconds</option><option value="5">5 seconds</option></select></div>
      <div class="row"><label>Timeline</label><label class="vo-check"><input type="checkbox" id="vo-play" checked> Play it while I record</label></div>
      <div class="dim" id="vo-hint"></div>
      <div class="vo-status" id="vo-status" role="status" aria-live="polite"></div>
    </div>
    <div class="foot"><button data-no id="vo-cancel">Cancel</button><button id="vo-go" class="primary" disabled>Record</button></div>`);
  const $ = (s) => d.querySelector(s);
  const go = $('#vo-go'), cancel = $('#vo-cancel'), status = $('#vo-status'), dev = $('#vo-dev');
  let raf = 0, armed = 0, error = '', count = 0, listed = false;
  const tc = () => formatTimecode(V.state === 'recording' || V.state === 'saving' ? V.start : ctx.time, fps());
  const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  const close = () => { cancelAnimationFrame(raf); clearTimeout(armed); off(); current = null; closeModal(); };
  current = { close };

  async function listDevices() {
    listed = true;
    const list = await V.devices().catch(() => []);
    dev.replaceChildren(...(list.length ? list : [{ id: '', label: 'Default microphone' }]).map((m) => new Option(m.label, m.id)));
    dev.value = V.deviceId; if (dev.value !== V.deviceId && dev.options.length) dev.selectedIndex = 0;
    dev.disabled = false;
  }

  function render(e) {
    if (e && e.phase === 'idle') return close();
    if (e && e.phase === 'error') error = e.message;
    if (e && e.phase === 'countdown') count = e.n;
    const s = V.state;
    $('#vo-hint').textContent = s === 'recording' || s === 'saving'
      ? 'Press Stop when you are done. The take is added to the timeline where you started.'
      : 'Wear headphones so the microphone does not pick up the sound of the video. The take starts at the playhead and goes on a free audio track.';
    go.disabled = !(s === 'ready' || s === 'recording');
    go.textContent = s === 'recording' ? 'Stop and add to timeline' : s === 'saving' ? 'Saving…' : 'Record';
    cancel.textContent = error ? 'Close' : s === 'recording' ? 'Discard' : 'Cancel';
    for (const el of d.querySelectorAll('#vo-dev, #vo-count, #vo-play')) el.disabled = V.recording || (el === dev && !listed);
    if (s === 'ready' && !listed) listDevices();
    status.classList.toggle('vo-error', s === 'idle' && !!error);
    if (s === 'idle' && error) status.textContent = error;
    else if (s === 'idle') status.textContent = 'Opening the microphone…';
    else if (s === 'ready') status.textContent = `Microphone is on. Recording will start at ${tc()}.`;
    else if (s === 'countdown') { if (count > 0) status.replaceChildren(Object.assign(document.createElement('span'), { className: 'vo-big', textContent: String(count) })); else status.textContent = 'Starting…'; }
    else if (s === 'saving') status.textContent = 'Saving your voiceover…';
  }

  function tick() {
    const lvl = V.level, db = lvl > 0 ? 20 * Math.log10(lvl) : -90;
    const bar = $('#vo-level');
    bar.style.width = `${clamp(((db + 60) / 60) * 100, 0, 100)}%`;
    bar.classList.toggle('hot', db > -3); // about to clip: back off from the microphone
    if (V.state === 'recording') {
      if (!status.firstChild || !status.firstChild.classList || !status.firstChild.classList.contains('vo-dot')) status.replaceChildren(Object.assign(document.createElement('span'), { className: 'vo-dot' }), document.createTextNode(''));
      status.lastChild.textContent = `Recording ${mmss(V.elapsed())} · started at ${tc()}`;
    }
    raf = requestAnimationFrame(tick);
  }

  const off = ctx.on('voiceover', render);
  raf = requestAnimationFrame(tick);

  dev.onchange = () => V.prepare(dev.value).catch(() => { /* the dialog shows why */ });
  go.onclick = async () => {
    try {
      if (V.state === 'ready') await ctx.commands.run('startVoiceover', { countdown: +$('#vo-count').value, playAlong: $('#vo-play').checked, deviceId: V.deviceId });
      else if (V.state === 'recording') await ctx.commands.run('stopVoiceover', {});
    } catch (err) { if (!/cancelled/.test(String((err && err.message) || err))) ctx.toast(String((err && err.message) || err), 'error'); }
  };
  // Esc and the Cancel button are the same click. During a take the first click only arms it, so one stray key press cannot throw a take away.
  cancel.onclick = () => {
    if (V.state === 'recording' && !armed) {
      cancel.textContent = 'Click again to discard';
      armed = setTimeout(() => { armed = 0; if (V.state === 'recording') cancel.textContent = 'Discard'; }, 3000);
      return;
    }
    if (V.state === 'saving') return;
    V.cancel();
    close();
  };
  render();
}
