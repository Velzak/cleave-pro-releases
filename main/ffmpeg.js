'use strict';
// FFmpeg helpers: probing, proxies, thumbnails, waveforms, audio mixdown and the video encoder used by export.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');

let FFMPEG = require('ffmpeg-static');
if (FFMPEG && FFMPEG.includes('app.asar')) FFMPEG = FFMPEG.replace('app.asar', 'app.asar.unpacked');

const IMAGE_DIRECT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.avif', '.gif']);
const IMAGE_OTHER = new Set(['.tif', '.tiff', '.tga', '.exr', '.dpx', '.heic', '.jxl', '.psd']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma', '.aif', '.aiff', '.ac3', '.mka']);
const AUDIO_DIRECT_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus']);
const DIRECT_V = new Set(['h264', 'vp8', 'vp9', 'av1']);
const DIRECT_A = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'pcm_s24le', 'pcm_f32le', 'pcm_u8']);
const DIRECT_CONT = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv']);

const n6 = (x) => String(Number(Number(x).toFixed(6)));

function run(args, { onStdout, maxStderr = 2_000_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { if (err.length < maxStderr) err += d.toString('latin1'); });
    if (onStdout) p.stdout.on('data', onStdout); else p.stdout.resume();
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, stderr: err }));
  });
}

function parseProbe(err) {
  const info = { duration: 0, width: 0, height: 0, fps: 0, vcodec: null, pixFmt: null, acodec: null, hasVideo: false, hasAudio: false, rotation: 0 };
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
  if (d) info.duration = +d[1] * 3600 + +d[2] * 60 + +d[3];
  for (const line of err.split(/\r?\n/)) {
    const v = /Stream #\d+:\d+.*?: Video: (\w+)(.*)$/.exec(line);
    if (v && !info.hasVideo && !/attached pic/.test(line)) {
      info.hasVideo = true; info.vcodec = v[1];
      const sz = /\b(\d{2,5})x(\d{2,5})\b/.exec(v[2]);
      if (sz) { info.width = +sz[1]; info.height = +sz[2]; }
      const pf = /,\s*((?:yuv|yuvj|rgb|bgr|gray|nv|gbr|pal|ya|xyz|p0)\w*)/.exec(v[2]);
      if (pf) info.pixFmt = pf[1];
      const fr = /([\d.]+)\s+fps/.exec(v[2]) || /([\d.]+)\s+tbr/.exec(v[2]);
      if (fr) info.fps = +fr[1];
    }
    const a = /Stream #\d+:\d+.*?: Audio: (\w+)/.exec(line);
    if (a && !info.hasAudio) { info.hasAudio = true; info.acodec = a[1]; }
    const r = /rotation of (-?[\d.]+) degrees/.exec(line);
    if (r) info.rotation = Math.round(+r[1]);
  }
  if (Math.abs(info.rotation) % 180 === 90) [info.width, info.height] = [info.height, info.width];
  return info;
}

function kindOf(file, info) {
  const ext = path.extname(file).toLowerCase();
  if (IMAGE_DIRECT.has(ext) || IMAGE_OTHER.has(ext)) return info.hasVideo ? 'image' : null;
  if (AUDIO_EXT.has(ext)) return info.hasAudio ? 'audio' : null;
  if (info.hasVideo) return 'video';
  return info.hasAudio ? 'audio' : null;
}

function needsProxy(kind, ext, info) {
  if (kind === 'image') return !IMAGE_DIRECT.has(ext);
  if (kind === 'audio') return !(AUDIO_DIRECT_EXT.has(ext) && (!info.acodec || DIRECT_A.has(info.acodec)));
  if (!DIRECT_CONT.has(ext) || !DIRECT_V.has(info.vcodec)) return true;
  if (!/^yuvj?420p$/.test(info.pixFmt || '')) return true;
  return info.hasAudio && !DIRECT_A.has(info.acodec);
}

const exists = (p) => { try { return fs.statSync(p).size > 0; } catch { return false; } };
async function readJson(p) { try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return null; } }

async function encodeTo(args, finalPath) {
  const tmp = finalPath.replace(/(\.[^.]+)$/, '.part$1');
  const r = await run([...args, tmp]);
  if (r.code !== 0 || !exists(tmp)) { await fsp.rm(tmp, { force: true }); throw new Error(r.stderr.split('\n').filter(Boolean).slice(-3).join(' | ') || 'ffmpeg failed'); }
  await fsp.rename(tmp, finalPath);
}

// Probe a file, build whatever the editor needs to play it (proxy, thumbnail) and cache the result.
async function describeMedia(file, cacheDir) {
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) return { path: file, error: 'File not found' };
  await fsp.mkdir(cacheDir, { recursive: true });
  const key = crypto.createHash('sha1').update(`${path.resolve(file).toLowerCase()}|${st.size}|${Math.round(st.mtimeMs)}|v1`).digest('hex').slice(0, 20);
  const metaFile = path.join(cacheDir, key + '.json');
  const cached = await readJson(metaFile);
  if (cached && (!cached.playPath || exists(cached.playPath)) && (!cached.thumb || exists(cached.thumb))) return cached;

  const info = parseProbe((await run(['-hide_banner', '-i', file])).stderr);
  const ext = path.extname(file).toLowerCase();
  const kind = kindOf(file, info);
  if (!kind) return { path: file, error: 'Not a video, audio or image file FFmpeg can read' };
  if (kind !== 'image' && !(info.duration > 0)) return { path: file, error: 'Could not read the duration of this file' };

  const base = ['-y', '-hide_banner', '-loglevel', 'error'];
  let playPath = null;
  if (needsProxy(kind, ext, info)) {
    if (kind === 'video') {
      playPath = path.join(cacheDir, key + '.mp4');
      if (!exists(playPath)) await encodeTo([...base, '-i', file, '-map', '0:v:0', '-map', '0:a:0?', '-vf', "scale=w='trunc(min(1920,iw)/2)*2':h=-2",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-g', '30', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'], playPath);
    } else if (kind === 'audio') {
      playPath = path.join(cacheDir, key + '.m4a');
      if (!exists(playPath)) await encodeTo([...base, '-i', file, '-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'], playPath);
    } else {
      playPath = path.join(cacheDir, key + '.png');
      if (!exists(playPath)) await encodeTo([...base, '-i', file, '-frames:v', '1'], playPath);
    }
  }
  let thumb = null;
  if (kind !== 'audio') {
    thumb = path.join(cacheDir, key + '.jpg');
    if (!exists(thumb)) {
      try {
        const seek = kind === 'video' ? ['-ss', n6(Math.min(1, info.duration / 2))] : [];
        await encodeTo([...base, ...seek, '-i', playPath || file, '-frames:v', '1', '-vf', 'scale=-2:120'], thumb);
      } catch { thumb = null; }
    }
  }
  const meta = {
    path: file, name: path.basename(file), kind, key,
    duration: kind === 'image' ? 0 : info.duration, width: info.width, height: info.height, fps: info.fps,
    hasAudio: kind !== 'image' && info.hasAudio, playPath, thumb,
  };
  await fsp.writeFile(metaFile, JSON.stringify(meta));
  return meta;
}

// A recording from the microphone (WebM/Opus from MediaRecorder) becomes a plain 48 kHz mono WAV: every editor path plays WAV directly, no proxy needed.
async function toWav(src, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await encodeTo(['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le'], dest);
}

// Loudest sample of a file in dB (0 = full scale), or null when ffmpeg could not tell. Used to notice a recording that came out silent.
async function peakDb(file) {
  const r = await run(['-hide_banner', '-nostats', '-i', file, '-af', 'volumedetect', '-f', 'null', '-']);
  const m = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(r.stderr);
  if (!m) return null;
  return m[1] === '-inf' ? -120 : Number(m[1]);
}

// Peaks for drawing a waveform: 20 values per second, 0..1.
async function waveform(file, cacheDir, key) {
  const cacheFile = key ? path.join(cacheDir, key + '.wave.json') : null;
  if (cacheFile) { const c = await readJson(cacheFile); if (c) return c; }
  const PER = 400; // samples per peak at 8 kHz
  const peaks = [];
  let max = 0, count = 0, carry = null;
  const feed = (buf) => {
    if (carry) { buf = Buffer.concat([carry, buf]); carry = null; }
    const usable = buf.length - (buf.length % 2);
    if (usable < buf.length) carry = buf.subarray(usable);
    for (let i = 0; i < usable; i += 2) {
      const v = Math.abs(buf.readInt16LE(i));
      if (v > max) max = v;
      if (++count === PER) { peaks.push(Math.round((max / 32768) * 100) / 100); max = 0; count = 0; }
    }
  };
  await run(['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { onStdout: feed });
  if (count) peaks.push(Math.round((max / 32768) * 100) / 100);
  const out = { rate: 20, peaks };
  if (cacheFile) await fsp.writeFile(cacheFile, JSON.stringify(out)).catch(() => {});
  return out;
}

function tempoChain(speed) {
  const out = [];
  let s = speed;
  while (s < 0.5) { out.push(0.5); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-6) out.push(Number(s.toFixed(6)));
  return out;
}

// segments: [{path, start, in, dur, speed, volume, fadeIn, fadeOut}] in seconds. Writes a 48k stereo wav.
async function mixAudio(segments, duration, out, tmpDir) {
  if (!segments.length) return null;
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  const chains = [];
  segments.forEach((s, i) => {
    args.push('-i', s.path);
    const f = [`[${i}:a:0]atrim=start=${n6(s.in)}:duration=${n6(s.dur * s.speed)}`, 'asetpts=PTS-STARTPTS'];
    for (const t of tempoChain(s.speed)) f.push(`atempo=${t}`);
    if (s.fadeIn > 0) f.push(`afade=t=in:st=0:d=${n6(s.fadeIn)}`);
    if (s.fadeOut > 0) f.push(`afade=t=out:st=${n6(Math.max(0, s.dur - s.fadeOut))}:d=${n6(s.fadeOut)}`);
    f.push(`volume=${n6(s.volume)}`, 'aformat=sample_rates=48000:channel_layouts=stereo');
    const delay = Math.max(0, Math.round(s.start * 1000));
    f.push(`adelay=${delay}|${delay}`);
    chains.push(f.join(',') + `[a${i}]`);
  });
  chains.push(segments.map((_, i) => `[a${i}]`).join('') + `amix=inputs=${segments.length}:normalize=0:duration=longest,apad=whole_dur=${n6(duration)},atrim=0:${n6(duration)}[out]`);
  const script = path.join(tmpDir, 'mix-' + crypto.randomBytes(4).toString('hex') + '.txt');
  await fsp.writeFile(script, chains.join(';\n'));
  try {
    const r = await run([...args, '-filter_complex_script', script, '-map', '[out]', '-c:a', 'pcm_s16le', '-ar', '48000', out]);
    if (r.code !== 0) throw new Error('Audio mixdown failed: ' + r.stderr.split('\n').filter(Boolean).slice(-3).join(' | '));
  } finally { await fsp.rm(script, { force: true }); }
  return out;
}

// FFmpeg's built-in AAC encoder substitutes synthetic noise for some bands (perceptual noise substitution) and joins stereo bands as
// intensity stereo. On a punchy mix that pushed the encoded true peak 1.2 dB over full scale (-1.2 dBTP in, +0.2 dBTP out; measured on
// the launch trailer's score), so both are switched off: the same mix now comes out at -1.0 dBTP.
const AAC = ['-c:a', 'aac', '-b:a', '256k', '-aac_pns', '0', '-aac_is', '0'];
const CODECS = {
  h264: { ext: '.mp4', v: (q) => ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(q ?? 18), '-pix_fmt', 'yuv420p'], a: AAC, extra: ['-movflags', '+faststart'] },
  h265: { ext: '.mp4', v: (q) => ['-c:v', 'libx265', '-preset', 'medium', '-crf', String(q ?? 22), '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1'], a: AAC, extra: ['-movflags', '+faststart'] },
  vp9: { ext: '.webm', v: (q) => ['-c:v', 'libvpx-vp9', '-crf', String(q ?? 30), '-b:v', '0', '-pix_fmt', 'yuv420p', '-row-mt', '1'], a: ['-c:a', 'libopus', '-b:a', '160k'], extra: [] },
  prores: { ext: '.mov', v: () => ['-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le'], a: ['-c:a', 'pcm_s16le'], extra: [] },
};

// Raw RGBA frames (bottom row first) go in on stdin; an encoded file comes out.
class Exporter {
  constructor({ out, width, height, fps, codec = 'h264', crf, audioPath = null }) {
    const c = CODECS[codec];
    if (!c) throw new Error(`Unknown codec ${codec}. Use one of: ${Object.keys(CODECS).join(', ')}`);
    this.out = out; this.err = ''; this.dead = false; this.exited = null;
    this.width = width; this.height = height; this.frameBytes = width * height * 4;
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-framerate', String(fps), '-i', 'pipe:0'];
    if (audioPath) args.push('-i', audioPath);
    args.push('-vf', 'vflip', ...c.v(crf));
    if (audioPath) args.push('-map', '0:v', '-map', '1:a', ...c.a, '-shortest'); else args.push('-an');
    args.push(...c.extra, out);
    this.proc = spawn(FFMPEG, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    this.proc.stderr.on('data', (d) => { if (this.err.length < 20000) this.err += d.toString('latin1'); });
    this.proc.stdin.on('error', () => { this.dead = true; });
    this.done = new Promise((resolve) => this.proc.on('close', (code) => { this.dead = true; this.exited = code; resolve(code); }));
    this.proc.on('error', (e) => { this.err += String(e); this.dead = true; });
  }
  write(buf) {
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(new Error('Encoder stopped: ' + this.tail()));
      // A frame of any other size would shift every later frame in the byte stream and wreck the picture without any error
      if (buf.length !== this.frameBytes) return reject(new Error(`Export frame is ${buf.length} bytes, expected ${this.frameBytes} (${this.width}x${this.height}): the render size changed during the export`));
      const stdin = this.proc.stdin;
      if (stdin.write(buf)) return resolve();
      const onDrain = () => { cleanup(); resolve(); };
      const onClose = () => { cleanup(); reject(new Error('Encoder stopped: ' + this.tail())); };
      const cleanup = () => { stdin.off('drain', onDrain); this.proc.off('close', onClose); };
      stdin.once('drain', onDrain); this.proc.once('close', onClose);
    });
  }
  tail() { return this.err.split('\n').filter(Boolean).slice(-4).join(' | ') || 'unknown error'; }
  async finish() {
    if (!this.dead) this.proc.stdin.end();
    const code = await this.done;
    if (code !== 0) throw new Error('Export failed: ' + this.tail());
    const st = await fsp.stat(this.out);
    return { out: this.out, bytes: st.size };
  }
  async cancel() {
    try { this.proc.kill(); } catch { /* already gone */ }
    await this.done;
    await fsp.rm(this.out, { force: true });
  }
}

async function listEncoders() {
  let out = '';
  await run(['-hide_banner', '-encoders'], { onStdout: (d) => { out += d.toString('latin1'); } });
  return ['libx264', 'libx265', 'libvpx-vp9', 'prores_ks', 'aac', 'libopus'].filter((e) => out.includes(` ${e} `));
}

module.exports = { ffmpegPath: () => FFMPEG, run, parseProbe, describeMedia, waveform, toWav, peakDb, mixAudio, Exporter, CODECS, listEncoders, needsProxy };
