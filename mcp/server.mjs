#!/usr/bin/env node
// Cleave Pro MCP server (stdio). Lets Claude drive the running editor: every tool forwards to one editor command
// over the local control channel (see main/control.js). If the editor is not running it is launched first.
//
//   node mcp/server.mjs
//   claude mcp add cleave-pro -- node "<this folder>\mcp\server.mjs"
//
// Env: CLEAVE_USER_DATA (or the older CASIMO_USER_DATA)  profile folder holding control.json (default %APPDATA%\Cleave Pro; use a throwaway one for tests)
//      CLEAVE_NO_LAUNCH (or CASIMO_NO_LAUNCH)  set to 1 to never start the editor from here
// stdout carries the MCP protocol, so all logging goes to stderr.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const log = (...a) => console.error('[cleave-mcp]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abs = (p) => (p == null || p === '' ? undefined : path.resolve(String(p)));

// ------------------------------------------------------------------ talking to the editor

const userDataDir = () => process.env.CLEAVE_USER_DATA || process.env.CASIMO_USER_DATA || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Cleave Pro');
const readControl = () => { try { return JSON.parse(fs.readFileSync(path.join(userDataDir(), 'control.json'), 'utf8')); } catch { return null; } };
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** The request never reached the editor (nothing is listening), so repeating it is safe. */
class Unreachable extends Error {}

/**
 * One request to the editor's control channel. This uses node:http rather than fetch on purpose: fetch (undici) gives up after 300 s
 * without response headers (UND_ERR_HEADERS_TIMEOUT) whatever AbortSignal says, which killed every export longer than five minutes
 * while the editor carried on rendering. The only deadline here is timeoutMs.
 */
function rpc(c, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: c.port, path: '/rpc', method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}`, 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('error', (e) => { clearTimeout(timer); reject(e); });
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }); });
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.end(body);
  });
}

async function post(c, method, params, timeoutMs) {
  const timedOut = () => new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s waiting for "${method}". The editor may still be working on it: check get_state before repeating it.`);
  let res;
  try {
    res = await rpc(c, JSON.stringify({ method, params }), timeoutMs);
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw timedOut();
    const code = e && e.code;
    if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND') throw new Unreachable(code);
    throw new Error(`Lost the connection to the editor (${code || (e && e.message)}). It may have crashed or been closed.`);
  }
  let j;
  try { j = JSON.parse(res.text); } catch { throw new Error(`The editor sent an unreadable reply (HTTP ${res.status}).`); }
  if (!j.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j.result;
}

/** control.json present, its process alive and answering. Returns {...control, ready} or null. */
async function liveControl() {
  const c = readControl();
  if (!c || !c.port || !c.token || (c.pid && !pidAlive(c.pid))) return null;
  try { const r = await post(c, 'main.ping', {}, 3000); return { ...c, ready: !!(r && r.ready) }; } catch { return null; }
}

let launchedAt = 0;
function launchApp() {
  let exe;
  try { exe = require('electron'); } catch { throw new Error(`Electron is not installed. Run "npm install" in ${ROOT}.`); }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; // would make electron behave like plain node
  log('starting Cleave Pro');
  const child = spawn(exe, ['.'], { cwd: ROOT, env, detached: true, stdio: 'ignore' });
  child.on('error', (e) => log('could not start the editor:', e.message));
  child.unref(); // the editor outlives this server
  launchedAt = Date.now();
}

async function connect() {
  let c = await liveControl();
  if (c && c.ready) return c;
  if (!c && Date.now() - launchedAt > 60_000) {
    if (process.env.CLEAVE_NO_LAUNCH || process.env.CASIMO_NO_LAUNCH) throw new Error('Cleave Pro is not running and auto-launch is disabled (CLEAVE_NO_LAUNCH). Start the editor first.');
    launchApp();
  }
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await sleep(400);
    c = await liveControl();
    if (c && c.ready) return c;
  }
  throw new Error('Cleave Pro did not become ready within 60 s. Check that it can start (npm start in the project folder).');
}

async function callApp(method, params = {}, timeoutMs = 120_000) {
  let c = await connect();
  try { return await post(c, method, params, timeoutMs); } catch (e) {
    if (!(e instanceof Unreachable)) throw e;
    c = await connect(); // it went away between connect and call: start it again once
    return post(c, method, params, timeoutMs);
  }
}

// Edits run one at a time, in the order Claude sent them (parallel tool calls would otherwise race on e.g. "end of track").
let chain = Promise.resolve();
const serial = (fn) => { const run = chain.then(() => fn()); chain = run.catch(() => {}); return run; };

// ------------------------------------------------------------------ tool plumbing

const MIN = 60_000;
const text = (v) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v === undefined ? { ok: true } : v, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: String((e && e.message) || e) }] });

const server = new McpServer(
  { name: 'cleave-pro', version: '0.1.0' },
  {
    instructions: [
      'Cleave Pro is a desktop video editor running on this machine; these tools drive it live (the user can watch the window).',
      'Times are seconds on the timeline unless a tool says clip-local. Ids (mediaId, clipId, trackId, fxId, transitionId) are returned by the tools; get_project shows everything.',
      'Typical flow: new_project or open_project, import_media, add_clip (video and images on video tracks, audio on audio tracks), then text, effects, transitions and keyframes, then screenshot to LOOK at frames, save_project, export_video.',
      'Check the picture with screenshot before exporting and again after big changes: a tool succeeding does not mean the frame looks right.',
      'The upper video track is drawn in front of the lower ones. A transition needs two clips placed back to back on the same track.',
      'record_voiceover (or start_voiceover then stop_voiceover) records the person\'s microphone at the playhead and adds it as an audio clip. It opens a recording window on their screen: always tell them before you start one.',
      'list_effects shows effect and transition ids with their parameters. Colour parameters are "#rrggbb". Edits can be undone with undo and are not written to disk until save_project or export_video.',
    ].join('\n'),
  },
);

/**
 * Register a tool.
 *  method     editor command to forward to (default: run(args) decides)
 *  run        custom implementation (args) => result, replaces the plain forward
 *  prepare    (args) => params for the editor (paths made absolute, etc.)
 *  unqueued   skip the one-at-a-time queue (used for cancel and status calls that must work during an export)
 */
function tool(name, { title, description, shape = {}, method, run, prepare, timeoutMs, readOnly = false, destructive = false, unqueued = false }) {
  server.registerTool(
    name,
    { title, description, inputSchema: shape, annotations: { readOnlyHint: readOnly, destructiveHint: destructive, idempotentHint: readOnly, openWorldHint: false } },
    async (args) => {
      const go = async () => (run ? run(args) : callApp(method, prepare ? prepare(args) : args, timeoutMs));
      try {
        const out = await (unqueued ? go() : serial(go));
        return out && out.content ? out : text(out);
      } catch (e) { return fail(e); }
    },
  );
}

// ------------------------------------------------------------------ shared schemas

const id = (what) => z.string().min(1).describe(what);
const hex = z.string().regex(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i, 'use a colour like #ff8800');
const keyed = z.object({ keys: z.array(z.object({ t: z.number(), v: z.number() })).min(1) }).describe('Animated value: {keys:[{t: clip-local seconds, v: value}]}');
const paramValue = z.union([z.number(), z.string(), z.boolean(), keyed]);
const params = z.record(z.string(), paramValue).describe('Parameter values by name, as listed by list_effects. Colours are "#rrggbb". LUT effects take lutFile (path to a .cube).');
const onOverlap = z.enum(['nudge']).describe('Omit to get an error when the spot is taken; "nudge" moves the clip to the nearest free spot instead');
const textStyle = {
  font: z.string().optional().describe('Font family, e.g. "Segoe UI" (default), "Arial"'),
  size: z.number().positive().optional().describe('Font size in project pixels (default 96)'),
  color: hex.optional().describe('Text colour (default #ffffff)'),
  bold: z.boolean().optional(), italic: z.boolean().optional(),
  align: z.enum(['left', 'center', 'right']).optional(),
  strokeWidth: z.number().min(0).optional().describe('Outline width in pixels (0 = none)'),
  strokeColor: hex.optional(),
  shadow: z.boolean().optional().describe('Drop shadow (default on)'),
  bg: z.boolean().optional().describe('Draw a background box behind the text'),
  bgColor: hex.optional(),
};
const timeAt = {
  t: z.number().optional().describe('Seconds from the start of the clip'),
  at: z.number().optional().describe('Timeline seconds (use this or t)'),
};
// The editor's keyframe commands take either a transform property or an effect parameter.
const target = {
  clipId: id('Clip id'),
  prop: z.enum(['x', 'y', 'scale', 'rotation', 'opacity']).optional().describe('Animate this transform property of the clip…'),
  fxId: z.string().optional().describe('…or this effect instance on the clip (from add_effect / get_project)…'),
  param: z.string().optional().describe('…together with the name of one of its numeric parameters'),
};
function checkTarget(a, needTime = true) {
  if (!a.prop === !(a.fxId && a.param)) throw new Error('Give either prop (a transform property) or both fxId and param (an effect parameter), not both and not neither.');
  if (needTime && a.t === undefined && a.at === undefined) throw new Error('Give t (seconds from the clip start) or at (timeline seconds).');
}
async function guardUnsaved(force) {
  if (force) return;
  const s = await callApp('getState');
  if (s.dirty) throw new Error('The open project has unsaved changes. Call save_project first, or pass force: true to discard them.');
}

// ------------------------------------------------------------------ project

tool('app_status', {
  title: 'Editor status', readOnly: true, unqueued: true,
  description: 'Make sure Cleave Pro is running (starting it if needed) and report its version, playhead, duration, selection, whether the project has unsaved changes, and whether an export is running.',
  run: async () => ({ app: await callApp('main.ping'), state: await callApp('getState') }),
});
tool('get_state', {
  title: 'Playback state', readOnly: true, unqueued: true,
  description: 'Playhead time, project duration, selection, unsaved-changes flag, project path and export status. Cheap; works during an export.',
  method: 'getState',
});
tool('get_project', {
  title: 'Get project', readOnly: true,
  description: 'Everything in the open project: settings (size, fps), media, tracks, clips with their effects and keyframes, and transitions.',
  method: 'getProject',
});
tool('new_project', {
  title: 'New project', destructive: true,
  description: 'Start an empty project (default 1920x1080 at 30 fps; tracks V3 V2 V1 A1 A2). Replaces the open project, so it refuses when there are unsaved changes unless force is true.',
  shape: { name: z.string().optional(), width: z.number().int().positive().optional(), height: z.number().int().positive().optional(), fps: z.number().positive().max(120).optional(), force: z.boolean().optional().describe('Discard unsaved changes') },
  run: async ({ force, ...rest }) => { await guardUnsaved(force); return callApp('newProject', rest); },
});
tool('open_project', {
  title: 'Open project', destructive: true, timeoutMs: 10 * MIN,
  description: 'Open a .cleave project file (a .casimo file saved before the rename opens too). Replaces the open project, so it refuses when there are unsaved changes unless force is true. Missing media files are reported as offline in list_media.',
  shape: { path: z.string().min(1).describe('Path to a .cleave file (or an older .casimo file)'), force: z.boolean().optional().describe('Discard unsaved changes') },
  run: async ({ path: p, force }) => { await guardUnsaved(force); return callApp('openProject', { path: abs(p) }, 10 * MIN); },
});
tool('save_project', {
  title: 'Save project',
  description: 'Save the project as JSON. Without a path it saves over the file it was opened from or last saved to; a project that has never been saved needs a path ending in .cleave. Media is referenced by path, not copied.',
  shape: { path: z.string().optional().describe('Where to save (this becomes the project\'s file)') },
  run: async ({ path: p }) => {
    if (!p) { const s = await callApp('getState'); if (!s.projectPath) throw new Error('This project has never been saved: pass a path ending in .cleave'); }
    return callApp('saveProject', { path: abs(p) });
  },
});
tool('set_project_settings', {
  title: 'Project settings',
  description: 'Rename the project or change its frame size and frame rate. Clips keep their timeline times; existing media is re-fitted into the new frame.',
  shape: { name: z.string().optional(), width: z.number().int().positive().optional(), height: z.number().int().positive().optional(), fps: z.number().positive().max(120).optional() },
  method: 'setProjectSettings',
});
tool('undo', { title: 'Undo', description: 'Undo the last edit. Returns {ok:false} when there is nothing to undo.', method: 'undo' });
tool('redo', { title: 'Redo', description: 'Redo the last undone edit.', method: 'redo' });

// ------------------------------------------------------------------ media

tool('import_media', {
  title: 'Import media', timeoutMs: 30 * MIN,
  description: 'Add video, audio or image files to the project\'s media bin. Reads duration, size and fps, makes a thumbnail and waveform, and builds a smooth H.264 proxy for formats the editor cannot play directly. This can take a while for long files. Returns the media with ids (use them with add_clip) and any per-file errors.',
  shape: { paths: z.array(z.string().min(1)).min(1).describe('File paths (relative paths resolve against the MCP server\'s working directory)') },
  run: ({ paths }) => callApp('importMedia', { paths: paths.map(abs) }, 30 * MIN),
});
tool('list_media', { title: 'List media', readOnly: true, description: 'The media bin: id, name, kind (video/audio/image), duration, size, fps, audio, proxy and offline flags.', method: 'listMedia' });
tool('remove_media', {
  title: 'Remove media', destructive: true,
  description: 'Remove a file from the media bin together with every clip that uses it (undoable). The file on disk is not touched.',
  shape: { mediaId: id('Media id') }, method: 'removeMedia',
});

// ------------------------------------------------------------------ tracks and clips

tool('add_track', {
  title: 'Add track',
  description: 'Add a video track (goes on top, drawn in front) or an audio track (goes at the bottom).',
  shape: { kind: z.enum(['video', 'audio']), name: z.string().optional() }, method: 'addTrack',
});
tool('set_track', {
  title: 'Edit track',
  description: 'Rename a track, mute it (audio), hide it (video) or lock it against edits.',
  shape: { trackId: id('Track id'), name: z.string().optional(), muted: z.boolean().optional(), hidden: z.boolean().optional(), locked: z.boolean().optional() },
  method: 'setTrack',
});
tool('add_clip', {
  title: 'Add clip',
  description: 'Place a media file on a track. Defaults: the first audio track for audio, the lowest video track otherwise; start at the end of that track; the whole file (images last 5 s). Use in/out (source seconds) or duration to use only part of the file. Returns the clip with its id and end time.',
  shape: {
    mediaId: id('Media id from import_media / list_media'),
    trackId: z.string().optional(), start: z.number().min(0).optional().describe('Timeline seconds'),
    in: z.number().min(0).optional().describe('Source start, seconds into the file'), out: z.number().positive().optional().describe('Source end, seconds into the file'),
    duration: z.number().positive().optional().describe('Length in seconds (alternative to out; the only length control for images)'),
    onOverlap: onOverlap.optional(),
  },
  method: 'addClip',
});
tool('add_text', {
  title: 'Add text',
  description: 'Add a text clip (a title or caption) on a video track, centred in the frame. Without trackId it uses the first video track that is free at that time, or creates a new one on top. Style it here or later with set_clip; move/scale it with x, y, scale.',
  shape: { text: z.string().min(1), start: z.number().min(0).optional().describe('Timeline seconds (default: the playhead)'), duration: z.number().positive().optional().describe('Seconds (default 3)'), trackId: z.string().optional(), onOverlap: onOverlap.optional(), ...textStyle },
  method: 'addText',
});
tool('move_clip', {
  title: 'Move clip',
  description: 'Move a clip to a new start time and/or another track of the same kind. Errors if the spot is taken unless onOverlap is "nudge".',
  shape: { clipId: id('Clip id'), start: z.number().min(0).optional(), trackId: z.string().optional(), onOverlap: onOverlap.optional() },
  method: 'moveClip',
});
tool('trim_clip', {
  title: 'Trim clip',
  description: 'Move a clip\'s edges to new TIMELINE times: start trims the head, end trims the tail. The picture stays where it is; only the visible part changes. Edges can also be dragged outward, up to the end of the source file or the neighbouring clip.',
  shape: { clipId: id('Clip id'), start: z.number().min(0).optional().describe('New timeline start'), end: z.number().positive().optional().describe('New timeline end') },
  method: 'trimClip',
});
tool('split_clip', {
  title: 'Split clip',
  description: 'Cut a clip in two at a timeline time (default: the playhead). Pass clipId to split one clip; without it, the selected clip is split, or every unlocked clip under that time if nothing is selected. Returns the new right-hand clip(s).',
  shape: { clipId: z.string().optional(), t: z.number().min(0).optional().describe('Timeline seconds') },
  method: 'splitClip',
});
tool('delete_clip', {
  title: 'Delete clip', destructive: true,
  description: 'Remove a clip (undoable). With ripple, later clips on the same track shift left to close the gap.',
  shape: { clipId: id('Clip id'), ripple: z.boolean().optional() }, method: 'deleteClip',
});
tool('duplicate_clip', {
  title: 'Duplicate clip',
  description: 'Copy a clip, effects included, onto the same track right after it (or the next free spot).',
  shape: { clipId: id('Clip id') }, method: 'duplicateClip',
});
tool('set_clip', {
  title: 'Edit clip',
  description: 'Change a clip\'s properties. Transform: x, y (pixel offset from the centre, +y is down), scale (% of the fitted size, 100 = fit), rotation (degrees clockwise), opacity (0-100). Audio: volume (1 = 100%; above 1 boosts the export but is not previewed), muteAudio, fadeIn/fadeOut (seconds). Also speed (0.1-8, changes the clip length), blend mode and name; for text clips, text changes the words and style. To animate x/y/scale/rotation/opacity use set_keyframe.',
  shape: {
    clipId: id('Clip id'), name: z.string().optional(),
    x: z.number().optional(), y: z.number().optional(), scale: z.number().positive().optional(), rotation: z.number().optional(), opacity: z.number().min(0).max(100).optional(),
    volume: z.number().min(0).optional(), muteAudio: z.boolean().optional(), fadeIn: z.number().min(0).optional(), fadeOut: z.number().min(0).optional(),
    speed: z.number().min(0.1).max(8).optional(), blend: z.enum(['normal', 'add', 'multiply', 'screen']).optional(),
    text: z.object({ text: z.string().optional(), ...textStyle }).optional().describe('Text clips only: any of the words and style fields'),
  },
  method: 'setClip',
});

// ------------------------------------------------------------------ effects and transitions

tool('list_effects', {
  title: 'List effects', readOnly: true,
  description: 'The built-in and imported effects and transitions with their ids, categories and parameters (name, type, default, range). Filter by kind and/or a search word (matches id, name or category).',
  shape: { kind: z.enum(['effect', 'transition']).optional(), query: z.string().optional() }, method: 'listEffects',
});
tool('add_effect', {
  title: 'Add effect',
  description: 'Put an effect (a shader such as blur, vignette, chroma key or a LUT) on a clip; effects apply top to bottom. Returns fxId for set_effect / remove_effect / set_keyframe. Unknown ids and parameters are rejected with the valid names.',
  shape: { clipId: id('Clip id'), effectId: id('Effect id from list_effects'), params: params.optional(), index: z.number().int().min(0).optional().describe('Position in the stack (default: last)') },
  method: 'addEffect',
});
tool('set_effect', {
  title: 'Edit effect',
  description: 'Change an effect\'s parameters or switch it on/off. Identify it by fxId, or by effectId when the clip has just one of that kind.',
  shape: { clipId: id('Clip id'), fxId: z.string().optional(), effectId: z.string().optional(), enabled: z.boolean().optional(), params: params.optional() },
  method: 'setEffect',
});
tool('remove_effect', {
  title: 'Remove effect', destructive: true,
  description: 'Take an effect off a clip (undoable).',
  shape: { clipId: id('Clip id'), fxId: id('Effect instance id') }, method: 'removeEffect',
});
tool('move_effect', {
  title: 'Reorder effect',
  description: 'Move an effect to another position in the clip\'s stack (0 = first).',
  shape: { clipId: id('Clip id'), fxId: id('Effect instance id'), index: z.number().int().min(0) }, method: 'moveEffect',
});
tool('import_effects', {
  title: 'Import effect files', timeoutMs: 2 * MIN,
  description: 'Install your own effects: .glsl/.frag effect packs (see effects/builtin-effects.glsl for the format) and .cube LUTs, copied into the editor\'s effects folder and loaded immediately. Imported effects show up in list_effects with their id prefixed "user:" (a pack with "// @@@ my-glow" becomes "user:my-glow"); use that full id with add_effect. Returns what was imported and any shader compile errors.',
  shape: { paths: z.array(z.string().min(1)).min(1) },
  run: ({ paths }) => callApp('importEffects', { paths: paths.map(abs) }, 2 * MIN),
});
tool('reload_effects', {
  title: 'Reload effects',
  description: 'Re-read the effects folder (after editing a .glsl pack by hand). Returns compile errors, if any.',
  method: 'reloadEffects',
});
tool('check_effects', {
  title: 'Compile-check effects', readOnly: true,
  description: 'Compile every effect and transition on the GPU and report which ones fail. Useful after importing a pack.',
  method: 'compileEffects',
});

tool('add_transition', {
  title: 'Add transition',
  description: 'Blend between two clips that sit back to back on the same track. Give fromClipId and toClipId, or just clipId for "the clip that starts where this one ends". The overlap is centred on the cut; duration is in seconds (default 1). Default effect is crossfade; see list_effects with kind "transition".',
  shape: { fromClipId: z.string().optional(), toClipId: z.string().optional(), clipId: z.string().optional(), effectId: z.string().optional(), duration: z.number().positive().optional(), params: params.optional() },
  method: 'addTransition',
});
tool('set_transition', {
  title: 'Edit transition',
  description: 'Change a transition\'s effect, duration or parameters.',
  shape: { transitionId: id('Transition id'), effectId: z.string().optional(), duration: z.number().positive().optional(), params: params.optional() }, method: 'setTransition',
});
tool('remove_transition', {
  title: 'Remove transition', destructive: true,
  description: 'Remove a transition, leaving a hard cut (undoable).',
  shape: { transitionId: id('Transition id') }, method: 'removeTransition',
});

// ------------------------------------------------------------------ keyframes

tool('set_keyframe', {
  title: 'Set keyframe',
  description: 'Animate a value: set it to `value` at a moment (t = clip-local seconds, or at = timeline seconds). Add several to make it move; the target is a transform property (x, y, scale, rotation, opacity) or a numeric effect parameter (fxId + param). Setting a keyframe at an existing time replaces it.',
  shape: { ...target, ...timeAt, value: z.number() },
  run: (a) => { checkTarget(a); return callApp('setKeyframe', a); },
});
tool('remove_keyframe', {
  title: 'Remove keyframe', destructive: true,
  description: 'Delete the keyframe at a moment (matching within a few ms). Removing the last one leaves the value constant.',
  shape: { ...target, ...timeAt },
  run: (a) => { checkTarget(a); return callApp('removeKeyframe', a); },
});
tool('clear_keyframes', {
  title: 'Clear keyframes', destructive: true,
  description: 'Stop animating a value: remove all its keyframes and keep the value it had at the given moment as a constant.',
  shape: { ...target, ...timeAt },
  run: (a) => { checkTarget(a); return callApp('clearKeyframes', a); },
});

// ------------------------------------------------------------------ voiceover (records the microphone)

const voiceoverOptions = {
  countdown: z.number().int().min(0).max(10).optional().describe('Seconds to count in before recording starts (default 0 here, so tell the person to be ready; the Voiceover button in the editor defaults to 3)'),
  playAlong: z.boolean().optional().describe('Play the timeline from the playhead while recording, so the person can speak to the picture (default true; skipped when the playhead is at or past the end)'),
  deviceId: z.string().optional().describe('Microphone to use (default: the system default)'),
};
tool('record_voiceover', {
  title: 'Record voiceover', timeoutMs: 70 * MIN,
  description: 'Record the person\'s microphone for a fixed number of seconds, from the playhead, and add the take to the timeline on the first free audio track. A recording window opens in the editor and the person has to speak while this runs, so tell them first and never start it on your own. The take is saved as a WAV in a Voiceovers folder next to the saved project (before the first save: Videos\\Cleave Pro\\Voiceovers). Returns the clip (id, track, start, end), the file, and peakDb (the loudest level; a silent take also returns a warning). When the length is not known up front, use start_voiceover and stop_voiceover.',
  shape: { seconds: z.number().min(0.5).max(1800).describe('How long to record'), ...voiceoverOptions },
  run: ({ seconds, countdown = 0, ...rest }) => callApp('recordVoiceover', { seconds, countdown, ...rest }, (seconds + countdown + 90) * 1000),
});
tool('start_voiceover', {
  title: 'Start voiceover', timeoutMs: 2 * MIN,
  description: 'Open the recording window on the person\'s screen and start recording their microphone at the playhead (after the countdown). Tell them first and never start it on your own. Returns once recording has begun. Stop it with stop_voiceover (or the person presses Stop in the window); cancel_voiceover throws the take away. Other editing commands are refused while it records.',
  shape: voiceoverOptions,
  run: ({ countdown = 0, ...rest }) => callApp('startVoiceover', { countdown, ...rest }, (countdown + 90) * 1000),
});
tool('stop_voiceover', {
  title: 'Stop voiceover', unqueued: true, timeoutMs: 5 * MIN,
  description: 'Stop the recording, save it as a WAV and add it to the timeline on the first free audio track at the spot where recording started. Returns the clip, the file and peakDb.',
  method: 'stopVoiceover',
});
tool('cancel_voiceover', {
  title: 'Cancel voiceover', destructive: true, unqueued: true,
  description: 'Discard the take being recorded (nothing is saved) and close the microphone and the recording window.', method: 'cancelVoiceover',
});

// ------------------------------------------------------------------ looking and output

tool('seek', {
  title: 'Move playhead', description: 'Move the playhead to a timeline time (seconds) and render that frame.',
  shape: { t: z.number().min(0) }, method: 'seek',
});
tool('screenshot', {
  title: 'Screenshot a frame', readOnly: false, timeoutMs: 2 * MIN,
  description: 'Render the frame at timeline time t (default: the playhead) exactly as it will be exported and return it as an image, so you can check the result. Also saved as a PNG (path in the reply). Preview resolution by default; fullRes renders at the full project size. Works with an empty timeline (black).',
  shape: {
    t: z.number().min(0).optional().describe('Timeline seconds'),
    fullRes: z.boolean().optional().describe('Render at full project resolution instead of the preview size'),
    path: z.string().optional().describe('Where to save the PNG (default: the editor\'s captures folder)'),
    returnImage: z.boolean().optional().describe('Set false to only save the file (default true)'),
    motionBlur: z.number().int().min(0).max(64).optional().describe('Preview motion blur: sub-frames averaged across the shutter (8 is typical; 0 = off). Same result as export_video with the same motionBlur and shutter'),
    shutter: z.number().gt(0).max(360).optional().describe('Shutter angle in degrees of one frame for motionBlur (default 180, the film standard)'),
  },
  run: async ({ returnImage = true, path: p, ...rest }) => {
    const r = await callApp('screenshot', { ...rest, path: abs(p) }, 2 * MIN);
    if (!returnImage) return r;
    const size = fs.statSync(r.path).size;
    if (size > 8 * 1024 * 1024) return { ...r, note: `The PNG is ${(size / 1048576).toFixed(1)} MB, too large to attach here; open ${r.path}` };
    return { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }, { type: 'image', data: fs.readFileSync(r.path).toString('base64'), mimeType: 'image/png' }] };
  },
});
tool('export_video', {
  title: 'Export video', timeoutMs: 60 * MIN,
  description: 'Render the timeline to a video file with the mixed audio: h264 (.mp4, default), h265 (.mp4), vp9 (.webm) or prores (.mov). Frame by frame at the project size and fps, so it takes about as long as the video is. It blocks until done and returns size, frames and timing. Refuses to overwrite an existing file unless overwrite is true. Use cancel_export from another call to stop it.',
  shape: {
    path: z.string().min(1).describe('Output file; its extension should match the codec'),
    codec: z.enum(['h264', 'h265', 'vp9', 'prores']).optional(),
    crf: z.number().min(0).max(63).optional().describe('Quality for h264/h265/vp9, lower = better (defaults 18 / 22 / 30)'),
    start: z.number().min(0).optional().describe('Range start, timeline seconds (default 0)'), end: z.number().positive().optional().describe('Range end (default: end of the last clip)'),
    scale: z.number().min(0.1).max(1).optional().describe('Fraction of the project size, e.g. 0.5 for a quick half-size draft'),
    motionBlur: z.number().int().min(0).max(64).optional().describe('Motion blur: render this many sub-frames per frame and average them (8 is typical; 0 = off). Blurs what moves on the timeline (position, scale, rotation, opacity, transitions); footage keeps the blur it already has, and hard cuts stay sharp. Costs a little extra render time per frame'),
    shutter: z.number().gt(0).max(360).optional().describe('Shutter angle in degrees of one frame for motionBlur (default 180, the film standard; 360 = the longest, smoothest streaks)'),
    overwrite: z.boolean().optional(),
  },
  run: ({ path: p, overwrite, ...rest }) => {
    const out = abs(p);
    if (fs.existsSync(out) && !overwrite) throw new Error(`${out} already exists. Choose another name or pass overwrite: true.`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    return callApp('exportVideo', { ...rest, path: out }, 60 * MIN);
  },
});
tool('cancel_export', {
  title: 'Cancel export', destructive: true, unqueued: true,
  description: 'Stop a running export; the partial file is discarded.', method: 'cancelExport',
});

// ------------------------------------------------------------------ escape hatch

tool('call_command', {
  title: 'Run any editor command', destructive: true,
  description: 'Escape hatch for anything without its own tool: runs an editor command by its camelCase name with a params object. Examples: selectClip, play, pause, setPreviewScale, moveEffect. An unknown name returns the list of valid ones.',
  shape: { method: z.string().min(1), params: z.record(z.string(), z.unknown()).optional() },
  run: ({ method, params: p }) => {
    if (method.startsWith('main.') && method !== 'main.ping') throw new Error('Only editor commands can be run here, not main.* controls.');
    return callApp(method, p || {}, 10 * MIN);
  },
});

// ------------------------------------------------------------------ go

await server.connect(new StdioServerTransport());
log(`ready (profile ${userDataDir()})`);
