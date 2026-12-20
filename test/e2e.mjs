// End-to-end test: drives a real Cleave Pro editor through its MCP server, exactly the way Claude does.
//
//   npm run test:e2e
//
// It opens the editor window and takes about a minute. Everything lives in a throwaway profile and temp folder
// (CLEAVE_USER_DATA), so your projects, settings and effects are never touched. Colours are checked by reading single
// pixels back out of screenshots and out of the exported files, so a pass means the picture is right, not just that
// the commands returned.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG = require('ffmpeg-static');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cleave-e2e-'));
const PROFILE = path.join(TMP, 'profile');
const at = (name) => path.join(TMP, name);
const MIN = 60_000;

// ---------------------------------------------------------------- ffmpeg helpers (test media and pixel reads)

function ffmpeg(args) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}\n${r.stderr}`);
}
const probe = (file) => spawnSync(FFMPEG, ['-hide_banner', '-i', file], { encoding: 'utf8' }).stderr; // exits 1 with no output file; that is normal

/** [r,g,b] of one pixel of an image, or of the frame at time t of a video. */
function rgbAt(file, x, y, t) {
  const args = ['-v', 'error'];
  if (t !== undefined) args.push('-ss', String(t));
  // Convert to RGB before cropping: a 1x1 crop of subsampled yuv420p has no chroma and ffmpeg refuses it.
  args.push('-i', file, '-frames:v', '1', '-vf', `format=rgb24,crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-');
  const r = spawnSync(FFMPEG, args);
  if (r.status !== 0 || r.stdout.length !== 3) throw new Error(`could not read pixel ${x},${y} of ${file}: ${r.stderr}`);
  return [...r.stdout];
}
function color(got, want, label, tol = 45) {
  assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= tol), `${label}: got rgb(${got.join(',')}), wanted about rgb(${want.join(',')})`);
}
const RED = [255, 0, 0], GREEN = [0, 255, 0], BLUE = [0, 0, 255], YELLOW = [255, 255, 0], BLACK = [0, 0, 0];

// ---------------------------------------------------------------- MCP helpers

let client;
const raw = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 15 * MIN });
const textOf = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
async function call(name, args) {
  const r = await raw(name, args);
  if (r.isError) throw new Error(`${name} failed: ${textOf(r)}`);
  const t = textOf(r);
  try { return JSON.parse(t); } catch { return t; }
}
async function fails(name, args, pattern) {
  const r = await raw(name, args);
  assert.ok(r.isError, `${name} should have been refused but returned: ${textOf(r).slice(0, 200)}`);
  if (pattern) assert.match(textOf(r), pattern);
  return textOf(r);
}
/** One row of an image as [r,g,b] triples. */
function rowOf(file, y, width) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `format=rgb24,crop=${width}:1:0:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 24 });
  if (r.status !== 0 || r.stdout.length !== width * 3) throw new Error(`could not read row ${y} of ${file}: ${r.stderr}`);
  return Array.from({ length: width }, (_, x) => [r.stdout[x * 3], r.stdout[x * 3 + 1], r.stdout[x * 3 + 2]]);
}
let shots = 0;
/** Screenshot at full project resolution; returns the PNG path after checking the image really came back. */
async function shot(t, extra = {}) {
  const r = await raw('screenshot', { t, fullRes: true, path: at(`shot-${++shots}.png`), ...extra });
  assert.ok(!r.isError, textOf(r));
  const img = r.content.find((c) => c.type === 'image');
  assert.ok(img, 'screenshot returned no image');
  assert.equal(Buffer.from(img.data, 'base64').subarray(0, 4).toString('hex'), '89504e47', 'not a PNG');
  return JSON.parse(textOf(r)).path;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clipsOf = (proj) => proj.tracks.flatMap((t) => t.clips);

// ---------------------------------------------------------------- the test

const S = {}; // ids and paths shared between steps; the steps build on each other like an editing session
const FEED = { version: '9.9.9', status: 200 }; // what the fake release feed currently serves
let feedServer;

describe('Cleave Pro, driven through its MCP server', { concurrency: false }, () => {
  before(async () => {
    fs.mkdirSync(PROFILE, { recursive: true });
    // A fake release feed (what GitHub would serve): latest.yml naming a version. Tests change FEED to play "a new release was published".
    feedServer = http.createServer((req, res) => {
      if (FEED.status !== 200) { res.writeHead(FEED.status); res.end('feed is down'); return; }
      if (req.url.startsWith('/latest.yml')) {
        const sha = Buffer.alloc(64, 7).toString('base64');
        res.writeHead(200, { 'content-type': 'text/yaml' });
        res.end(`version: ${FEED.version}\nfiles:\n  - url: Cleave-Pro-Setup-${FEED.version}.exe\n    sha512: ${sha}\n    size: 1000\npath: Cleave-Pro-Setup-${FEED.version}.exe\nsha512: ${sha}\nreleaseDate: '2026-12-11T00:00:00.000Z'\nreleaseNotes: "Test release notes"\n`);
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise((r) => feedServer.listen(0, '127.0.0.1', r));
    // Test media: solid colours so every pixel check is unambiguous. key.mp4 has a red box in its upper left on green.
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=30:d=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', at('red.mp4')]);
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=640x360:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', at('blue.mp4')]);
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x00ff00:s=640x360:r=30:d=2,drawbox=x=40:y=20:w=160:h=120:color=red:t=fill', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', at('key.mp4')]);
    // A white disc, 200x200, with a one-pixel soft edge in its alpha channel (alpha = coverage), for the edge-brightness and motion-blur checks.
    ffmpeg(['-f', 'lavfi', '-i', "color=c=white:s=200x200,format=rgba,geq=r=255:g=255:b=255:a='255*clip(0.5-(hypot(X+0.5-100,Y+0.5-100)-90),0,1)'", '-frames:v', '1', at('disc.png')]);
    // A user effect pack and a user LUT (swaps red and blue).
    fs.writeFileSync(at('e2e-yellow.glsl'), '// @@@ e2e-yellow\n// @name E2E Yellow\n// @category Color\nvec4 effect(vec2 uv) {\n  vec4 c = src(uv);\n  return vec4(1.0, 1.0, 0.0, c.a);\n}\n');
    fs.writeFileSync(at('swap.cube'), ['TITLE "swap r b"', 'LUT_3D_SIZE 2', '0 0 0', '0 0 1', '0 1 0', '0 1 1', '1 0 0', '1 0 1', '1 1 0', '1 1 1', ''].join('\n'));
    // Note the .cube order: red varies fastest, and each line is the OUTPUT colour. Swapping r and b means
    // (r,g,b) -> (b,g,r), so the entries above are exactly that for (0,0,0) (1,0,0) (0,1,0) (1,1,0) (0,0,1) ...

    client = new Client({ name: 'cleave-e2e', version: '0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'mcp', 'server.mjs')],
      env: { ...process.env, CLEAVE_USER_DATA: PROFILE, CLEAVE_FAKE_MIC: '1', CLEAVE_UPDATE_URL: `http://127.0.0.1:${feedServer.address().port}/` }, // no CLEAVE_NO_LAUNCH: the server must start the editor itself. CLEAVE_FAKE_MIC: a test tone instead of a real microphone. CLEAVE_UPDATE_URL: the fake release feed above, so update checks never reach GitHub
      stderr: 'inherit',
    }));
  }, { timeout: 2 * MIN });

  after(async () => {
    try { feedServer.close(); } catch { /* not started */ }
    try { await client.close(); } catch { /* already closed */ }
    try { // stop the editor this test started (its pid is in its own control file)
      const c = JSON.parse(fs.readFileSync(path.join(PROFILE, 'control.json'), 'utf8'));
      process.kill(c.pid);
    } catch { /* not running */ }
    await new Promise((r) => setTimeout(r, 1500)); // let it release its files
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { console.error('(could not remove', TMP, ')'); }
  });

  it('lists its tools with descriptions and schemas', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ['new_project', 'import_media', 'add_clip', 'add_text', 'add_effect', 'add_transition', 'set_keyframe', 'screenshot', 'export_video', 'save_project', 'open_project', 'call_command']) assert.ok(names.includes(n), `missing tool ${n}`);
    for (const t of tools) { assert.ok(t.description && t.description.length > 20, `${t.name} needs a real description`); assert.equal(t.inputSchema.type, 'object', t.name); }
  });

  it('starts the editor on first use', { timeout: 2 * MIN }, async () => {
    const s = await call('app_status');
    assert.equal(s.app.ready, true);
    assert.equal(s.app.userData, PROFILE, 'the editor must be using the throwaway profile');
  });

  it('creates a project and imports media, reporting a bad file instead of failing', { timeout: 3 * MIN }, async () => {
    const p = await call('new_project', { name: 'e2e', width: 640, height: 360, fps: 30 });
    assert.deepEqual([p.settings.width, p.settings.height, p.settings.fps], [640, 360, 30]);
    const r = await call('import_media', { paths: [at('red.mp4'), at('blue.mp4'), at('key.mp4')] });
    assert.equal(r.errors.length, 0);
    assert.equal(r.added.length, 3);
    const by = Object.fromEntries(r.added.map((m) => [m.name, m]));
    Object.assign(S, { red: by['red.mp4'], blue: by['blue.mp4'], key: by['key.mp4'] });
    assert.ok(Math.abs(S.red.duration - 3) < 0.15 && Math.abs(S.blue.duration - 2) < 0.15, `durations ${S.red.duration}/${S.blue.duration}`);
    assert.equal(S.red.hasAudio, true);
    assert.equal(S.blue.hasAudio, false);
    const bad = await call('import_media', { paths: [at('does-not-exist.mp4')] });
    assert.equal(bad.added.length, 0);
    assert.equal(bad.errors.length, 1);
  });

  it('places clips back to back and refuses overlaps', async () => {
    S.c1 = await call('add_clip', { mediaId: S.red.id, start: 0 });
    S.c2 = await call('add_clip', { mediaId: S.blue.id, start: S.c1.end });
    assert.ok(Math.abs(S.c1.end - 3) < 0.15);
    assert.equal(S.c1.trackId, S.c2.trackId);
    await fails('add_clip', { mediaId: S.blue.id, start: 1 }, /overlap/i);
    await fails('add_clip', { mediaId: 'm_nope' });
  });

  it('renders the clips', async () => {
    color(rgbAt(await shot(1), 320, 180), RED, 'red clip at 1 s');
    color(rgbAt(await shot(4.5), 320, 180), BLUE, 'blue clip at 4.5 s');
  });

  it('crossfades across the cut', async () => {
    const tr = await call('add_transition', { fromClipId: S.c1.id, toClipId: S.c2.id, effectId: 'crossfade', duration: 1 });
    assert.equal(tr.effectId, 'crossfade');
    color(rgbAt(await shot(3), 320, 180), [128, 0, 128], 'midpoint of the crossfade', 50);
    assert.equal((await call('get_project')).transitions.length, 1);
    await fails('add_transition', { clipId: S.c2.id }, /back to back|No clip starts/i); // nothing follows the blue clip
  });

  it('animates opacity with keyframes, and clears them', async () => {
    await fails('set_keyframe', { clipId: S.c1.id, t: 1, value: 1 }, /prop|fxId/);       // no target given
    await fails('set_keyframe', { clipId: S.c1.id, prop: 'opacity', value: 1 }, /\bt\b|\bat\b/); // no time given
    await call('set_keyframe', { clipId: S.c1.id, prop: 'opacity', t: 0, value: 100 });
    await call('set_keyframe', { clipId: S.c1.id, prop: 'opacity', t: 2, value: 0 });
    const half = rgbAt(await shot(1), 320, 180); // linear: 50% opacity over black
    assert.ok(half[0] > 90 && half[0] < 170 && half[1] < 40 && half[2] < 40, `opacity at the halfway keyframe: rgb(${half})`);
    await call('clear_keyframes', { clipId: S.c1.id, prop: 'opacity', t: 0 }); // keeps the value at t=0, which is 100
    color(rgbAt(await shot(1), 320, 180), RED, 'after clearing keyframes');
  });

  it('applies built-in effects and rejects bad ones with helpful errors', async () => {
    const found = await call('list_effects', { query: 'chroma' });
    assert.ok(found.some((e) => e.id === 'chroma-key'));
    const fx = await call('add_effect', { clipId: S.c1.id, effectId: 'invert' });
    color(rgbAt(await shot(1), 320, 180), [0, 255, 255], 'invert on red');
    await call('set_effect', { clipId: S.c1.id, fxId: fx.fxId, params: {} }); // a parameter edit must leave the effect on (it used to switch it off, as did every inspector slider)
    color(rgbAt(await shot(1), 320, 180), [0, 255, 255], 'still inverted after an edit that did not mention "enabled"');
    await call('set_effect', { clipId: S.c1.id, fxId: fx.fxId, enabled: false });
    color(rgbAt(await shot(1), 320, 180), RED, 'effect switched off');
    await call('remove_effect', { clipId: S.c1.id, fxId: fx.fxId });
    assert.equal(clipsOf(await call('get_project')).find((c) => c.id === S.c1.id).effects.length, 0);
    await fails('add_effect', { clipId: S.c1.id, effectId: 'blurr' }, /blur/);          // suggests the real id
    await fails('add_effect', { clipId: S.c1.id, effectId: 'blur', params: { nope: 1 } }, /no parameter "nope"/);
    await fails('add_effect', { clipId: S.c1.id, effectId: 'crossfade' }, /transition/); // a transition is not an effect
  });

  it('chroma-keys one clip over another, and the picture is the right way up', async () => {
    const proj = await call('get_project');
    const v2 = proj.tracks.find((t) => t.name === 'V2');
    S.keyClip = await call('add_clip', { mediaId: S.key.id, trackId: v2.id, start: 4, duration: 1 });
    // Before keying: the red box is upper left, green everywhere else. y runs down the image here, so (100,60) is upper left.
    const before = await shot(4.5);
    color(rgbAt(before, 100, 60), RED, 'red box (upper left)');
    color(rgbAt(before, 540, 300), GREEN, 'green (lower right)');
    await call('add_effect', { clipId: S.keyClip.id, effectId: 'chroma-key' });
    const after = await shot(4.5);
    color(rgbAt(after, 100, 60), RED, 'red box survives the key');
    color(rgbAt(after, 540, 300), BLUE, 'green keyed out, blue clip shows through (lower right)');
    color(rgbAt(after, 100, 300), BLUE, 'green keyed out (lower left)');
    color(rgbAt(after, 540, 60), BLUE, 'green keyed out (upper right)');
  });

  it('imports your own effect pack and LUT', async () => {
    const imp = await call('import_effects', { paths: [at('e2e-yellow.glsl'), at('swap.cube')] });
    assert.equal(imp.errors.length, 0, JSON.stringify(imp.errors));
    assert.equal(imp.imported.length, 2);
    // Imported packs are namespaced "user:" so they can never shadow a built-in; the bare id points at the real one.
    assert.ok((await call('list_effects', { query: 'e2e' })).some((e) => e.id === 'user:e2e-yellow' && e.origin === 'user'));
    await fails('add_effect', { clipId: S.c1.id, effectId: 'e2e-yell' }, /user:e2e-yellow/);
    assert.deepEqual(await call('check_effects'), [], 'every built-in and imported effect must compile');

    const yellow = await call('add_effect', { clipId: S.c1.id, effectId: 'user:e2e-yellow' });
    color(rgbAt(await shot(1), 320, 180), YELLOW, 'imported effect');
    await call('remove_effect', { clipId: S.c1.id, fxId: yellow.fxId });

    // The LUT file is read asynchronously, so the first frames after adding it could in principle be ungraded
    // (screenshots and exports wait for LUTs via whenLutsReady). Disabling that wait does not fail this test: the race
    // window is a few ms and could not be reproduced through MCP. This checks the end result, not the race.
    await call('add_effect',{ clipId: S.c1.id, effectId: 'lut', params: { lutFile: at('swap.cube') } });
    color(rgbAt(await shot(1), 320, 180), BLUE, 'LUT swapping red and blue, first screenshot after adding it');
  });

  it('saves and reopens the project with everything intact', async () => {
    S.proj = at('e2e.cleave');
    const saved = await call('save_project', { path: S.proj });
    assert.equal(saved.path, S.proj);
    assert.equal((await call('get_state')).dirty, false);
    const before = await call('get_project');
    await call('new_project', { force: true });
    assert.equal(clipsOf(await call('get_project')).length, 0);
    await call('open_project', { path: S.proj });
    const after = await call('get_project');
    assert.equal(clipsOf(after).length, clipsOf(before).length);
    assert.equal(after.transitions.length, 1);
    assert.deepEqual(clipsOf(after).map((c) => c.effects.map((e) => e.effect)), clipsOf(before).map((c) => c.effects.map((e) => e.effect)));
    assert.equal((await call('get_state')).dirty, false);
    color(rgbAt(await shot(1), 320, 180), BLUE, 'LUT still applied after reopening');
  });

  it('still opens a project saved with the old .casimo extension (from before the rename)', async () => {
    const legacy = at('legacy.casimo');
    fs.copyFileSync(S.proj, legacy);
    const before = clipsOf(await call('get_project')).length;
    await call('new_project', { force: true });
    await call('open_project', { path: legacy });
    assert.equal(clipsOf(await call('get_project')).length, before, 'a .casimo project must open with all its clips');
    const state = await call('get_state');
    assert.ok(/legacy\.casimo$/.test(state.projectPath), 'it keeps saving to its own file');
    await call('open_project', { path: S.proj, force: true });
  });

  it('will not throw away unsaved work unless told to', async () => {
    await call('add_text', { text: 'unsaved', start: 0, duration: 1 });
    assert.equal((await call('get_state')).dirty, true);
    await fails('new_project', {}, /unsaved/i);
    await fails('open_project', { path: S.proj }, /unsaved/i);
    await call('open_project', { path: S.proj, force: true });
    assert.equal(clipsOf(await call('get_project')).some((c) => c.type === 'text'), false);
  });

  it('exports H.264 with audio, with the same picture as the preview', { timeout: 5 * MIN }, async () => {
    S.out = at('out.mp4');
    const r = await call('export_video', { path: S.out });
    // 5 s at 30 fps; the exact length follows the container duration ffmpeg reports for the test clips (within a few frames).
    assert.ok(Math.abs(r.frames - 150) <= 4, `expected about 150 frames, got ${r.frames}`);
    assert.equal(r.hasAudio, true);
    assert.deepEqual([r.width, r.height], [640, 360]);
    const info = probe(S.out);
    const [, hh, mm, ss] = /Duration: (\d+):(\d+):([\d.]+)/.exec(info);
    assert.ok(Math.abs(Number(hh) * 3600 + Number(mm) * 60 + Number(ss) - r.frames / 30) < 0.1, `file duration ${hh}:${mm}:${ss} does not match ${r.frames} frames`);
    assert.match(info, /Video: h264.*640x360/);
    assert.match(info, /Audio: aac/);
    // Pixels from the exported file: the LUT is baked in, and the keyed clip is the right way up.
    color(rgbAt(S.out, 320, 180, 1), BLUE, 'exported frame at 1 s (LUT)');
    color(rgbAt(S.out, 100, 60, 4.5), RED, 'exported red box, upper left');
    color(rgbAt(S.out, 540, 300, 4.5), BLUE, 'exported keyed area, lower right');
    // The tone is on the first 3 s, so the audio must not be silent.
    const vol = spawnSync(FFMPEG, ['-hide_banner', '-i', S.out, '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    const mean = Number(/mean_volume: (-?[\d.]+) dB/.exec(vol)?.[1]);
    assert.ok(mean > -45, `exported audio is silent or nearly so (mean ${mean} dB)`);
  });

  it('refuses to overwrite an existing export', async () => {
    const before = fs.statSync(S.out).size;
    await fails('export_video', { path: S.out }, /already exists/i);
    assert.equal(fs.statSync(S.out).size, before);
  });

  it('exports H.265, VP9 and ProRes', { timeout: 5 * MIN }, async () => {
    for (const [codec, file, expect] of [['h265', 'h265.mp4', /hevc/], ['vp9', 'vp9.webm', /vp9/], ['prores', 'prores.mov', /prores/]]) {
      const r = await call('export_video', { path: at(file), codec, start: 0, end: 1, scale: 0.5 });
      assert.equal(r.frames, 30, codec);
      assert.deepEqual([r.width, r.height], [320, 180], codec);
      assert.match(probe(at(file)), expect, codec);
    }
  });

  it('cancels an export in progress and leaves no file behind', { timeout: 3 * MIN }, async () => {
    await call('set_project_settings', { width: 1920, height: 1080 }); // bigger frames so there is time to cancel
    const out = at('cancelled.mp4');
    const running = raw('export_video', { path: out });
    let seen = false;
    for (let i = 0; i < 400 && !seen; i++) { seen = (await call('get_state')).exporting; if (!seen) await new Promise((r) => setTimeout(r, 25)); }
    assert.ok(seen, 'the export never started');
    await call('cancel_export');
    const res = await running;
    assert.ok(res.isError, 'a cancelled export must report an error');
    assert.match(textOf(res), /cancel/i);
    assert.equal((await call('get_state')).exporting, false);
    assert.equal(fs.existsSync(out), false, 'a cancelled export must not leave a partial file');
  });

  // Regression: the media pool keeps at most 12 decoders, and used to evict a brand new one the moment it was created
  // when 12 already existed, so every clip after the 12th rendered as black. Real projects have far more than 12 clips.
  it('still draws clips after more than 12 have been shown', { timeout: 3 * MIN }, async () => {
    await call('new_project', { name: 'pool', width: 320, height: 180, fps: 30, force: true });
    const imp = await call('import_media', { paths: [at('red.mp4'), at('blue.mp4')] }); // a new project starts with an empty media bin
    const by = Object.fromEntries(imp.added.map((m) => [m.name, m.id]));
    const N = 16;
    for (let i = 0; i < N; i++) await call('add_clip', { mediaId: i % 2 ? by['blue.mp4'] : by['red.mp4'], start: i * 0.5, duration: 0.5 });
    for (let i = 0; i < N; i++) color(rgbAt(await shot(i * 0.5 + 0.25), 160, 90), i % 2 ? BLUE : RED, `clip ${i + 1} of ${N}`);
  });

  // Regression: the layer shader multiplied already-premultiplied colour by alpha a second time, so every semi-transparent pixel came out
  // too dark (a 45% edge pixel at 20%): anti-aliased text, rings and logos looked thin and dim. A soft-edged white disc over black, drawn 1:1,
  // must show each edge pixel at its coverage.
  it('draws semi-transparent edges at their true brightness', { timeout: 2 * MIN }, async () => {
    await call('new_project', { name: 'alpha', width: 200, height: 200, fps: 30, force: true });
    const imp = await call('import_media', { paths: [at('disc.png')] });
    await call('add_clip', { mediaId: imp.added[0].id, start: 0, duration: 1 });
    const row = rowOf(await shot(0.2), 40, 200); // y=40 crosses the edge at fractional distances
    let soft = 0;
    for (let x = 0; x < 200; x++) {
      const cover = Math.min(1, Math.max(0, 0.5 - (Math.hypot(x + 0.5 - 100, 40.5 - 100) - 90)));
      assert.ok(Math.abs(row[x][1] - cover * 255) <= 6, `x=${x}: drew ${row[x][1]}, the disc covers this pixel ${(cover * 100).toFixed(0)}% (${Math.round(cover * 255)})`);
      if (cover > 0.15 && cover < 0.85) soft++;
    }
    assert.ok(soft >= 2, 'the test row never crossed the soft edge');
  });

  it('renders motion blur: moving things streak, energy is kept, hard cuts stay sharp', { timeout: 3 * MIN }, async () => {
    await call('new_project', { name: 'blur', width: 400, height: 200, fps: 30, force: true });
    const imp = await call('import_media', { paths: [at('disc.png'), at('red.mp4')] });
    const by = Object.fromEntries(imp.added.map((m) => [m.name, m.id]));
    const disc = await call('add_clip', { mediaId: by['disc.png'], start: 0, duration: 1 });
    await call('set_clip', { clipId: disc.id, scale: 50 }); // a 100 px disc
    await call('set_keyframe', { clipId: disc.id, prop: 'x', t: 0.4, value: -150 });
    await call('set_keyframe', { clipId: disc.id, prop: 'x', t: 0.6, value: 150 }); // 1500 px/s = 50 px per frame, so a 180 degree shutter smears about 25 px
    await call('add_clip', { mediaId: by['red.mp4'], start: 1, duration: 1 });

    const widthAndSum = (file) => { const row = rowOf(file, 100, 400); return { width: row.filter((p) => p[1] > 8).length, sum: row.reduce((s, p) => s + p[1], 0), mid: row[200][1] }; };
    const plain = widthAndSum(await shot(0.5)), blur = widthAndSum(await shot(0.5, { motionBlur: 8 }));
    assert.ok(blur.width >= plain.width + 15, `blurred disc is ${blur.width} px wide, the sharp one ${plain.width}: it should smear by about 25 px`);
    assert.ok(Math.abs(blur.sum - plain.sum) / plain.sum < 0.03, `blur changed the total light: ${blur.sum} vs ${plain.sum}`);
    assert.ok(blur.mid >= 250, 'the middle of the disc should stay solid white');

    // exactly on the cut the outgoing clip must not leak in: it is plain red there
    const cut = rgbAt(await shot(1, { motionBlur: 8 }), 200, 100);
    color(cut, RED, 'the first frame after a hard cut, blurred', 6);
    await fails('screenshot', { t: 0.5, motionBlur: 99 }, /2 to 64|max|64/i);
    await fails('screenshot', { t: 0.5, motionBlur: 8, shutter: 500 }, /shutter|360|too_big|less than/i);
  });

  it('exports with motion blur and reports how many frames it blurred', { timeout: 3 * MIN }, async () => {
    const out = at('blur.mp4');
    const r = await call('export_video', { path: out, motionBlur: 8 });
    assert.equal(r.motionBlur.samples, 8);
    assert.ok(r.motionBlur.framesBlurred >= 5, `only ${r.motionBlur.framesBlurred} frames were blurred`);
    const probeText = probe(out);
    assert.match(probeText, /400x200/);
    // frame 15 (t=0.5) shows the smeared disc: a pixel 52 px from the centre (the disc itself ends at 45) is only reached by the smear, so it is between black and white
    const v = rgbAt(out, 200 + 52, 100, 0.5)[1];
    assert.ok(v > 20 && v < 235, `expected a partly covered pixel in the smear, got ${v}`);
  });

  // A resize or a full-res screenshot in the middle of an export once shrank the render target: the encoder then received short frames, took
  // them for full ones, and the tail of a 60 s trailer came out as a 2x4 mosaic that ended 16 s early.
  it('refuses to resize, capture or edit during an export, and the file comes out intact', { timeout: 4 * MIN }, async () => {
    await call('new_project', { name: 'locked', width: 640, height: 360, fps: 30, force: true });
    const imp = await call('import_media', { paths: [at('disc.png')] });
    const disc = await call('add_clip', { mediaId: imp.added[0].id, start: 0, duration: 12 });
    await call('set_clip', { clipId: disc.id, scale: 50 });
    const out = at('locked.mp4');
    const exporting = call('export_video', { path: out, motionBlur: 8, overwrite: true });
    for (let i = 0; i < 200 && !(await call('get_state')).exporting; i++) await new Promise((r) => setTimeout(r, 15));
    assert.ok((await call('get_state')).exporting, 'the export never started');
    // The MCP server queues these behind the export by itself; the control channel (what test/rpc.mjs and recording scripts use) has no queue,
    // so the editor has to refuse them on its own.
    process.env.CLEAVE_USER_DATA = PROFILE;
    const { rpc } = await import('./rpc.mjs');
    const refused = async (method, params) => assert.rejects(rpc(method, params), /export is running/i, `${method} should be refused during an export`);
    await refused('setPreviewScale', { scale: 1 });
    await refused('screenshot', { t: 3, fullRes: true });
    await refused('setClip', { clipId: disc.id, scale: 80 });
    await refused('openProject', { path: at('does-not-matter.cleave') });
    assert.equal((await rpc('getState')).canvas.width, 640, 'the render target must still be the export size');
    const r = await exporting;
    assert.equal(r.frames, 360);
    const info = probe(out);
    assert.match(info, /640x360/);
    const [, hh, mm, ss] = /Duration: (\d+):(\d+):([\d.]+)/.exec(info);
    assert.ok(Math.abs(+hh * 3600 + +mm * 60 + +ss - 12) < 0.1, `the file should be 12 s long: ${info.match(/Duration: [\d:.]+/)}`);
    assert.ok(rgbAt(out, 320, 180, 10)[1] >= 250, 'the disc should sit in the middle of the frame (a frame that was tiled would not)');
    assert.ok(rgbAt(out, 320 + 160, 180, 10)[1] <= 8, 'far from the disc the frame should be black');
    await call('call_command', { method: 'setPreviewScale', params: { scale: 0.5 } }); // the lock is gone again
  });

  // The microphone here is Chromium's fake capture device (CLEAVE_FAKE_MIC): a test tone. So these check everything except the real hardware:
  // recording, the WAV next to the project, the import, the choice of audio track, the locks while a take runs, and that the take reaches an export.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const peakOf = (file) => Number(/max_volume: (-?[\d.]+) dB/.exec(spawnSync(FFMPEG, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { encoding: 'utf8' }).stderr)?.[1]);
  const trackOf = (proj, id) => proj.tracks.find((t) => t.id === id);

  it('records a voiceover, saves it beside the project and puts it on the first free audio track', { timeout: 3 * MIN }, async () => {
    await call('new_project', { name: 'vo', width: 640, height: 360, fps: 30, force: true });
    fs.mkdirSync(at('vo-proj'), { recursive: true });
    await call('save_project', { path: at('vo-proj/vo.cleave') });
    const red = await call('import_media', { paths: [at('red.mp4')] });
    await call('add_clip', { mediaId: red.added[0].id, start: 0 }); // 3 s of picture to talk over
    await call('save_project', {}); // the saved file keeps just this clip: the mix test below reopens it
    const a = await call('record_voiceover', { seconds: 3 }); // the fake microphone beeps about once a second: a shorter take can miss it
    assert.equal(path.dirname(a.file).toLowerCase(), path.join(TMP, 'vo-proj', 'Voiceovers').toLowerCase(), 'the take belongs in a Voiceovers folder next to the saved project');
    assert.match(path.basename(a.file), /^Voiceover \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.wav$/);
    assert.match(probe(a.file), /Audio: pcm_s16le.*48000 Hz, (mono|1 channels)/, 'the take is a plain 48 kHz mono WAV'); // ffmpeg words a one-channel WAV "1 channels"
    assert.ok(a.peakDb > -40, `the take should not be silent (peak ${a.peakDb} dB)`);
    assert.ok(a.seconds > 2.5 && a.seconds < 5, `recorded for about 3 s, got ${a.seconds}`);
    assert.equal(a.start, 0);
    assert.ok(Math.abs(a.end - a.start - a.seconds) < 0.6, `the clip is about as long as the take (${a.end - a.start} s of ${a.seconds} s)`);
    const proj = await call('get_project');
    assert.equal(trackOf(proj, a.trackId).kind, 'audio');
    assert.equal(a.track, 'A1', 'the first audio track is free, so the take goes there');
    assert.ok(proj.media.some((m) => m.kind === 'audio' && m.name === path.basename(a.file)), 'the take is in the media bin');
    assert.equal((await call('get_state')).voiceover, 'idle');
    S.vo1 = a;
  });

  it('puts an overlapping voiceover take on another track instead of shifting it, and refuses edits while recording', { timeout: 3 * MIN }, async () => {
    await call('seek', { t: 0.5 });
    const started = await call('start_voiceover', { countdown: 0, playAlong: true });
    assert.equal(started.recording, true);
    assert.equal(started.start, 0.5);
    assert.equal(started.playing, true, 'the timeline plays along so the person can talk over the picture');
    const st = await call('get_state');
    assert.equal(st.voiceover, 'recording');
    await fails('set_project_settings', { fps: 24 }, /voiceover is being recorded/i);
    await fails('seek', { t: 0 }, /voiceover is being recorded/i);
    await fails('start_voiceover', {}, /voiceover is being recorded/i);
    await sleep(1200);
    const b = await call('stop_voiceover');
    assert.equal(b.start, 0.5, 'the take lands where recording started');
    assert.notEqual(b.trackId, S.vo1.trackId, 'A1 is taken at 0.5 s by the first take, so this one needs another track');
    assert.equal(trackOf(await call('get_project'), b.trackId).kind, 'audio');
    const after = await call('get_state');
    assert.equal(after.voiceover, 'idle');
    assert.equal(after.playing, false, 'playback that the recording started stops with it');
    await call('seek', { t: 0 }); // editing works again
  });

  it('discards a voiceover take on request and keeps an unsaved project\'s voiceovers in Videos\\Cleave Pro', { timeout: 3 * MIN }, async () => {
    await call('new_project', { name: 'vo-unsaved', width: 640, height: 360, fps: 30, force: true });
    const c = await call('record_voiceover', { seconds: 1 });
    const dir = path.join(PROFILE, 'videos', 'Cleave Pro', 'Voiceovers');
    assert.equal(path.dirname(c.file).toLowerCase(), dir.toLowerCase(), 'before the first save the take goes to the Videos folder');
    const files = fs.readdirSync(dir).length;
    await call('start_voiceover', { countdown: 0, playAlong: false });
    await sleep(600);
    await call('cancel_voiceover');
    assert.equal((await call('get_state')).voiceover, 'idle');
    assert.equal(fs.readdirSync(dir).length, files, 'a discarded take must leave no file');
    assert.equal(clipsOf(await call('get_project')).length, 1, 'and no clip');
    await fails('stop_voiceover', {}, /no voiceover/i);
  });

  it('mixes the voiceover into an export', { timeout: 3 * MIN }, async () => {
    await call('open_project', { path: at('vo-proj/vo.cleave'), force: true }); // the saved project has the red clip but no takes yet (they were added after saving)
    const red = clipsOf(await call('get_project'))[0];
    await call('set_clip', { clipId: red.id, muteAudio: true }); // the clip's own tone out of the way: whatever is left in the mix is the take
    const imp = await call('import_media', { paths: [S.vo1.file] });
    const track = (await call('get_project')).tracks.find((t) => t.kind === 'audio');
    await call('add_clip', { mediaId: imp.added[0].id, trackId: track.id, start: 0 });
    const out = at('vo-mix.mp4');
    const r = await call('export_video', { path: out, scale: 0.5 });
    assert.equal(r.hasAudio, true);
    assert.ok(peakOf(out) > -40, `the exported audio should carry the voiceover (peak ${peakOf(out)} dB)`);
  });

  // ---------------------------------------------------------------- updates
  // The editor asks the release feed (here a fake one on localhost, never GitHub) whether a newer version exists. Offering, downloading and installing is the person's click in the dialog.
  const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  async function checkUpdates() {
    for (let i = 0; i < 40; i++) { // the editor also checks by itself after 15 s: wait until no check is running
      const s = await call('call_command', { method: 'checkForUpdates', params: {} });
      if (s.state !== 'checking') return s;
      await sleep(250);
    }
    throw new Error('the update check never finished');
  }

  it('offers an update when the release feed has a newer version', async () => {
    FEED.version = '9.9.9'; FEED.status = 200;
    const s = await checkUpdates();
    assert.equal(s.state, 'available');
    assert.equal(s.version, '9.9.9');
    assert.equal(s.current, VERSION, 'it compares against the installed version');
    assert.equal(s.notes, 'Test release notes');
    assert.equal((await call('call_command', { method: 'getUpdateState', params: {} })).state, 'available', 'the editor remembers it');
  });

  it('says nothing is new when the feed has the version that is already installed', async () => {
    FEED.version = VERSION;
    const s = await checkUpdates();
    assert.equal(s.state, 'none');
    assert.equal(s.version, null);
  });

  it('never offers an older version as an update', async () => {
    FEED.version = '0.0.1';
    assert.equal((await checkUpdates()).state, 'none');
  });

  it('stays quiet and usable when the release feed cannot be reached', async () => {
    FEED.status = 500;
    const s = await checkUpdates();
    assert.equal(s.state, 'error');
    assert.match(s.message, /could not check for updates/i);
    assert.equal(typeof (await call('get_state')).time, 'number', 'the editor still answers');
    FEED.status = 200; FEED.version = VERSION;
    assert.equal((await checkUpdates()).state, 'none', 'and the next check works again');
  });

  // ---------------------------------------------------------------- interface settings: theme and font
  // The editor window itself is captured (the same call the screenshot tooling uses) and single pixels are read back, so these check the real colours on screen.
  const SETTINGS_FILE = path.join(PROFILE, 'settings.json');
  const DARK_PANEL = [21, 21, 22], LIGHT_PANEL = [244, 243, 241]; // --panel in each theme (the top bar is a panel; x=900,y=10 is empty top bar)
  const setting = (patch) => call('call_command', { method: 'setSettings', params: patch });
  const getSettings = () => call('call_command', { method: 'getSettings', params: {} });
  const savedSettings = () => JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  async function topBarPixel() {
    await sleep(400); // let the page paint what it just applied
    const r = await call('call_command', { method: 'captureUi', params: { path: at(`ui-${++shots}.png`) } });
    return rgbAt(r.path, 900, 10);
  }
  async function restartEditor(beforeStart) {
    const c = JSON.parse(fs.readFileSync(path.join(PROFILE, 'control.json'), 'utf8'));
    process.kill(c.pid);
    for (let i = 0; i < 80; i++) { try { process.kill(c.pid, 0); await sleep(250); } catch { break; } } // wait until it is really gone
    await sleep(1500);
    if (beforeStart) beforeStart();
    // Start the editor the way "npm start" does, on the same profile. (The MCP server only auto-starts one per minute, so the test does it itself.)
    const env = { ...process.env, CLEAVE_USER_DATA: PROFILE, CLEAVE_FAKE_MIC: '1', CLEAVE_UPDATE_URL: `http://127.0.0.1:${feedServer.address().port}/` };
    delete env.ELECTRON_RUN_AS_NODE;
    spawn(require('electron'), ['.'], { cwd: ROOT, env, detached: true, stdio: 'ignore' }).unref();
    const s = await call('app_status'); // waits until the new editor is ready
    assert.equal(s.app.ready, true);
    assert.notEqual(JSON.parse(fs.readFileSync(path.join(PROFILE, 'control.json'), 'utf8')).pid, c.pid, 'a new editor process');
  }

  it('starts dark with the default font, and the page and window really are dark', { timeout: 2 * MIN }, async () => {
    const s = await getSettings();
    assert.deepEqual([s.theme, s.font], ['dark', 'default']);
    assert.deepEqual([s.applied.theme, s.applied.font], ['dark', 'default']);
    assert.equal(s.applied.panel, '#151516');
    color(await topBarPixel(), DARK_PANEL, 'top bar in the dark theme', 8);
  });

  it('switches to light at once, without a restart, and saves the choice', async () => {
    assert.deepEqual(await setting({ theme: 'light' }), { theme: 'light', font: 'default' });
    const s = await getSettings();
    assert.deepEqual([s.applied.theme, s.applied.choice], ['light', 'light']);
    assert.equal(s.applied.panel, '#f4f3f1');
    color(await topBarPixel(), LIGHT_PANEL, 'top bar in the light theme', 8);
    assert.deepEqual(savedSettings(), { theme: 'light', font: 'default' });
    assert.equal(typeof (await call('get_state')).time, 'number', 'the editor keeps working');
  });

  it('follows Windows when asked to, and the settings dialog shows the choices', async () => {
    await setting({ theme: 'system' });
    const s = await getSettings();
    assert.equal(s.applied.choice, 'system');
    assert.equal(s.applied.theme, s.applied.osDark ? 'dark' : 'light', 'it takes whatever Windows is using');
    assert.deepEqual(savedSettings(), { theme: 'system', font: 'default' });
    await call('call_command', { method: 'openSettings', params: {} });
    assert.equal((await getSettings()).dialogOpen, true);
    await fails('call_command', { method: 'openSettings', params: {} }, /another dialog is open/i); // a second open must not stack dialogs
    await call('call_command', { method: 'closeDialog', params: {} });
    assert.equal((await getSettings()).dialogOpen, false);
  });

  it('turns on the Minecraft font: the bundled file loads and the interface uses it', { timeout: 2 * MIN }, async () => {
    await setting({ theme: 'dark', font: 'minecraft' });
    const s = await getSettings();
    assert.equal(s.applied.font, 'minecraft');
    assert.match(s.applied.bodyFont, /^"?Monocraft/);
    assert.equal(s.applied.fontFile, true, 'the font file shipped in the app was loaded (no network involved)');
    assert.deepEqual(savedSettings(), { theme: 'dark', font: 'minecraft' });
    await setting({ font: 'default' });
    const d = await getSettings();
    assert.equal(d.applied.font, 'default');
    assert.doesNotMatch(d.applied.bodyFont, /Monocraft/);
  });

  it('refuses anything but the known choices and changes nothing when it does', async () => {
    await setting({ theme: 'light', font: 'minecraft' });
    const before = fs.readFileSync(SETTINGS_FILE, 'utf8');
    for (const bad of [{ theme: 'purple' }, { theme: '' }, { theme: 5 }, { font: 'comic' }, { font: 'MINECRAFT' }, { theme: 'dark', font: 'nope' }]) {
      await fails('call_command', { method: 'setSettings', params: bad }, /must be one of/);
    }
    await fails('call_command', { method: 'setSettings', params: { zoom: 3 } }, /Unknown setting "zoom"/);
    await fails('call_command', { method: 'setSettings', params: {} }, /Nothing to change/);
    assert.equal(fs.readFileSync(SETTINGS_FILE, 'utf8'), before, 'the file was not touched');
    const s = await getSettings();
    assert.deepEqual([s.theme, s.font, s.applied.theme, s.applied.font], ['light', 'minecraft', 'light', 'minecraft'], 'neither the saved nor the shown settings moved');
  });

  it('keeps the theme and font across an editor restart, and paints them from the first frame', { timeout: 4 * MIN }, async () => {
    await restartEditor();
    const s = await getSettings();
    assert.deepEqual([s.theme, s.font], ['light', 'minecraft']);
    assert.deepEqual([s.applied.theme, s.applied.font], ['light', 'minecraft']);
    assert.equal(s.applied.fontFile, true);
    color(await topBarPixel(), LIGHT_PANEL, 'top bar after the restart', 8);
  });

  it('starts with the defaults when the settings file is damaged, and repairs it on the next change', { timeout: 4 * MIN }, async () => {
    await restartEditor(() => fs.writeFileSync(SETTINGS_FILE, '{"theme": "neon", "font": '));
    const s = await getSettings();
    assert.deepEqual([s.theme, s.font, s.applied.theme], ['dark', 'default', 'dark']);
    await setting({ font: 'minecraft' });
    assert.deepEqual(savedSettings(), { theme: 'dark', font: 'minecraft' });
    await setting({ font: 'default' });
  });
});
