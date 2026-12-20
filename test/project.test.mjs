import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../core/project.mjs';

function setup() {
  const p = P.createProject();
  const a = P.addMedia(p, { path: 'C:/a.mp4', kind: 'video', duration: 10, width: 1280, height: 720, hasAudio: true });
  const b = P.addMedia(p, { path: 'C:/b.mp4', kind: 'video', duration: 8, width: 1280, height: 720 });
  const au = P.addMedia(p, { path: 'C:/m.mp3', kind: 'audio', duration: 30, hasAudio: true });
  return { p, a, b, au };
}
const v1 = (p) => p.tracks.filter((t) => t.kind === 'video').at(-1);

test('project starts valid with 3 video + 2 audio tracks and even dimensions', () => {
  const p = P.createProject({ width: 1281, height: 721 });
  assert.equal(p.settings.width % 2, 0);
  assert.equal(p.settings.height % 2, 0);
  assert.equal(p.tracks.filter((t) => t.kind === 'video').length, 3);
  assert.equal(p.tracks.filter((t) => t.kind === 'audio').length, 2);
  assert.deepEqual(P.validateProject(p), []);
});

test('addClip puts video on V1, audio on A1, rejects wrong track kinds, dedupes media', () => {
  const { p, a, au } = setup();
  const c = P.addClip(p, { mediaId: a.id, start: 0 });
  assert.equal(c.trackId, v1(p).id);
  assert.equal(P.clipDuration(c), 10);
  const ac = P.addClip(p, { mediaId: au.id, start: 0, duration: 5 });
  assert.equal(p.tracks.find((t) => t.id === ac.trackId).name, 'A1');
  assert.throws(() => P.addClip(p, { mediaId: au.id, trackId: v1(p).id }), /audio track/);
  assert.equal(P.addMedia(p, { path: 'C:/a.mp4', kind: 'video', duration: 10 }).id, a.id);
});

test('overlap: errors by default, nudges when asked', () => {
  const { p, a, b } = setup();
  P.addClip(p, { mediaId: a.id, start: 0 });
  assert.throws(() => P.addClip(p, { mediaId: b.id, start: 5 }), /overlap/);
  const c = P.addClip(p, { mediaId: b.id, start: 5, onOverlap: 'nudge' });
  assert.equal(c.start, 10);
  assert.deepEqual(P.validateProject(p), []);
});

test('moveClip works, nudges, and refuses video<->audio', () => {
  const { p, a, b } = setup();
  const c1 = P.addClip(p, { mediaId: a.id, start: 0 });
  const c2 = P.addClip(p, { mediaId: b.id, start: 12 });
  P.moveClip(p, c2.id, { start: 20 });
  assert.equal(c2.start, 20);
  assert.throws(() => P.moveClip(p, c2.id, { start: 5 }), /overlap/);
  P.moveClip(p, c2.id, { start: 5, onOverlap: 'nudge' });
  assert.equal(c2.start, 10);
  const audioTrack = p.tracks.find((t) => t.kind === 'audio');
  assert.throws(() => P.moveClip(p, c1.id, { trackId: audioTrack.id }), /between video and audio/);
});

test('trimClip: end clamps to source length and neighbours; start moves the in-point', () => {
  const { p, a, b } = setup();
  const c = P.addClip(p, { mediaId: a.id, start: 2, in: 1, out: 6 }); // timeline 2..7, source 1..6
  P.trimClip(p, c.id, { end: 100 });
  assert.equal(c.out, 10);                       // clamped to media length
  P.trimClip(p, c.id, { start: 3 });
  assert.equal(c.start, 3);
  assert.equal(c.in, 2);                         // in-point advanced by the 1s trimmed
  const n = P.addClip(p, { mediaId: b.id, start: 20 });
  P.trimClip(p, c.id, { end: 25 });
  assert.ok(P.clipEnd(c) <= 20 + 1e-9);          // cannot run into the next clip
  P.trimClip(p, c.id, { start: -50 });
  assert.ok(c.in >= 0 && c.start >= 0);          // cannot extend before the source start
  assert.deepEqual(P.validateProject(p), []);
  assert.ok(n);
});

test('splitClip preserves total duration, moves keyframes, repoints transitions', () => {
  const { p, a, b } = setup();
  const c1 = P.addClip(p, { mediaId: a.id, start: 0, out: 6 });
  const c2 = P.addClip(p, { mediaId: b.id, start: 6 });
  const tr = P.addTransition(p, { fromClipId: c1.id, toClipId: c2.id, effectId: 'crossfade', duration: 1 });
  P.setKeyframe(p, c1.id, { prop: 'opacity' }, 0, 100);
  P.setKeyframe(p, c1.id, { prop: 'opacity' }, 6, 0);
  const r = P.splitClip(p, c1.id, 2);
  assert.equal(P.clipDuration(c1), 2);
  assert.equal(P.clipDuration(r), 4);
  assert.equal(r.in, c1.out);
  assert.equal(P.clipEnd(r), 6);
  assert.equal(tr.fromClipId, r.id);              // the cut with c2 now belongs to the right half
  assert.ok(p.transitions.includes(tr));
  // opacity at absolute t=4 must be the same before and after the split: 100 -> 0 over 6s => 33.33
  assert.ok(Math.abs(P.evalValue(r.props.opacity, 4 - r.start) - 100 * (1 - 4 / 6)) < 1e-6);
  assert.throws(() => P.splitClip(p, c1.id, 5), /inside/);
  assert.deepEqual(P.validateProject(p), []);
});

test('keyframes interpolate, hold at the ends, and can be removed', () => {
  const { p, a } = setup();
  const c = P.addClip(p, { mediaId: a.id, start: 0, out: 5 });
  const tgt = { prop: 'scale' };
  P.setKeyframe(p, c.id, tgt, 1, 100);
  P.setKeyframe(p, c.id, tgt, 3, 200);
  assert.equal(P.evalValue(c.props.scale, 0), 100);
  assert.equal(P.evalValue(c.props.scale, 2), 150);
  assert.equal(P.evalValue(c.props.scale, 9), 200);
  P.setKeyframe(p, c.id, tgt, 3.0004, 300);     // within tolerance -> replaces
  assert.equal(c.props.scale.keys.length, 2);
  P.removeKeyframe(p, c.id, tgt, 3);
  P.removeKeyframe(p, c.id, tgt, 1);
  assert.equal(c.props.scale, 100);              // back to a plain number
});

test('effects: add, param keyframes, reorder, toggle, remove', () => {
  const { p, a } = setup();
  const c = P.addClip(p, { mediaId: a.id, start: 0 });
  const e1 = P.addEffect(p, c.id, 'blur', { radius: 5 });
  const e2 = P.addEffect(p, c.id, 'vignette');
  P.moveEffect(p, c.id, e2.id, 0);
  assert.deepEqual(c.effects.map((x) => x.effectId), ['vignette', 'blur']);
  P.setEffect(p, c.id, e1.id, { enabled: false, params: { radius: 9 } });
  assert.equal(e1.enabled, false);
  assert.equal(e1.params.radius, 9);
  P.setKeyframe(p, c.id, { fx: e1.id, param: 'radius' }, 0, 0);
  P.setKeyframe(p, c.id, { fx: e1.id, param: 'radius' }, 2, 10);
  assert.equal(P.evalValue(e1.params.radius, 1), 5);
  P.removeEffect(p, c.id, e1.id);
  assert.equal(c.effects.length, 1);
  assert.throws(() => P.getEffect(p, c.id, e1.id), /No effect/);
});

test('transitions need touching clips, clamp duration, and disappear when clips separate', () => {
  const { p, a, b } = setup();
  const c1 = P.addClip(p, { mediaId: a.id, start: 0, out: 4 });
  const c2 = P.addClip(p, { mediaId: b.id, start: 6, out: 2 });
  assert.throws(() => P.addTransition(p, { fromClipId: c1.id, toClipId: c2.id, effectId: 'crossfade' }), /touch/);
  P.moveClip(p, c2.id, { start: 4 });
  const tr = P.addTransition(p, { fromClipId: c1.id, toClipId: c2.id, effectId: 'crossfade', duration: 99 });
  assert.equal(tr.duration, 2);                   // clamped to the shorter clip (c2 is 2s long)
  const w = P.transitionWindow(p, tr);
  assert.deepEqual([w.from, w.cut, w.to], [3, 4, 5]);
  P.moveClip(p, c2.id, { start: 9 });
  assert.equal(p.transitions.length, 0);
});

test('activeItems: a transition window replaces its two clips, upper tracks draw last, hidden tracks are skipped', () => {
  const { p, a, b } = setup();
  const c1 = P.addClip(p, { mediaId: a.id, start: 0, out: 4 });
  const c2 = P.addClip(p, { mediaId: b.id, start: 4, out: 2 });
  const tr = P.addTransition(p, { fromClipId: c1.id, toClipId: c2.id, effectId: 'crossfade', duration: 2 }); // window 3..5 around the cut at 4
  const kinds = (t) => P.activeItems(p, t).map((i) => (i.kind === 'clip' ? `clip:${i.clip.id}` : `tr:${i.tr.id}`));
  assert.deepEqual(kinds(1), [`clip:${c1.id}`]);
  assert.deepEqual(kinds(3), [`tr:${tr.id}`]);   // c1 is drawn by the transition, not twice
  assert.deepEqual(kinds(4.5), [`tr:${tr.id}`]);
  assert.equal(P.activeItems(p, 4).find((i) => i.kind === 'transition').progress, 0.5);
  assert.deepEqual(kinds(5), [`clip:${c2.id}`]); // the window end is exclusive
  assert.deepEqual(kinds(6), []);                // past the last clip
  const top = p.tracks.find((t) => t.kind === 'video'); // V3, first in display order
  const over = P.addClip(p, { mediaId: b.id, trackId: top.id, start: 0, out: 2 });
  assert.deepEqual(kinds(1), [`clip:${c1.id}`, `clip:${over.id}`]); // bottom track first, so the upper one lands on top
  P.setTrack(p, top.id, { hidden: true });
  assert.deepEqual(kinds(1), [`clip:${c1.id}`]);
});

test('setClip: speed changes duration, refuses when it would collide', () => {
  const { p, a, b } = setup();
  const c = P.addClip(p, { mediaId: a.id, start: 0, out: 4 });
  P.addClip(p, { mediaId: b.id, start: 5 });
  P.setClip(p, c.id, { speed: 2 });
  assert.equal(P.clipDuration(c), 2);
  assert.throws(() => P.setClip(p, c.id, { speed: 0.5 }), /room/);
  assert.equal(c.speed, 2);
  assert.throws(() => P.setClip(p, c.id, { props: { bogus: 1 } }), /Unknown property/);
  assert.throws(() => P.setClip(p, c.id, { blend: 'nope' }), /Blend/);
});

test('text clips and images', () => {
  const { p } = setup();
  const t = P.addTextClip(p, { text: 'Hello', start: 1, duration: 2 });
  assert.equal(t.text.text, 'Hello');
  assert.equal(P.clipEnd(t), 3);
  const img = P.addMedia(p, { path: 'C:/pic.png', kind: 'image', width: 100, height: 100 });
  const ic = P.addClip(p, { mediaId: img.id, start: 10 });
  assert.equal(P.clipDuration(ic), 5);
  P.trimClip(p, ic.id, { end: 20 });              // images can be stretched freely
  assert.equal(P.clipDuration(ic), 10);
  P.trimClip(p, ic.id, { start: 12 });
  assert.equal(ic.start, 12);
  assert.equal(P.clipEnd(ic), 20);
});

test('Store: undo/redo, coalescing, rollback on error, no-op edits', () => {
  const { p, a } = setup();
  const s = new P.Store(p);
  const c = s.apply('add', (pr) => P.addClip(pr, { mediaId: a.id, start: 0 }));
  assert.equal(p.clips.length, 1);
  s.apply('opacity', (pr) => P.setClip(pr, c.id, { props: { opacity: 50 } }), { coalesce: 'op' });
  s.apply('opacity', (pr) => P.setClip(pr, c.id, { props: { opacity: 40 } }), { coalesce: 'op' });
  s.apply('opacity', (pr) => P.setClip(pr, c.id, { props: { opacity: 30 } }), { coalesce: 'op' });
  assert.equal(s.undoStack.length, 2);            // add + one merged opacity group
  s.undo();
  assert.equal(p.clips[0].props.opacity, 100);
  s.redo();
  assert.equal(p.clips[0].props.opacity, 30);
  const before = JSON.stringify(p);
  assert.throws(() => s.apply('bad', (pr) => { P.deleteClip(pr, c.id); throw new Error('boom'); }), /boom/);
  assert.equal(JSON.stringify(p), before);        // rolled back
  const n = s.undoStack.length;
  s.apply('noop', () => {});
  assert.equal(s.undoStack.length, n);
  s.undo(); s.undo();
  assert.equal(p.clips.length, 0);
  assert.equal(s.undo(), false);
});

test('normalizeProject round-trips and rejects newer formats', () => {
  const { p, a, b } = setup();
  const c1 = P.addClip(p, { mediaId: a.id, start: 0, out: 3 });
  const c2 = P.addClip(p, { mediaId: b.id, start: 3, out: 2 });
  P.addEffect(p, c1.id, 'blur', { radius: 3 });
  P.addTransition(p, { fromClipId: c1.id, toClipId: c2.id, effectId: 'crossfade', duration: 1 });
  P.addTextClip(p, { text: 'x', start: 10 });
  const back = P.normalizeProject(JSON.parse(JSON.stringify(p)));
  assert.deepEqual(back, p);
  assert.deepEqual(P.validateProject(back), []);
  assert.throws(() => P.normalizeProject({ version: 99 }), /newer/);
  assert.throws(() => P.normalizeProject({}), /missing version/);
});

test('formatTimecode', () => {
  assert.equal(P.formatTimecode(0, 30), '00:00:00:00');
  assert.equal(P.formatTimecode(61.5, 30), '00:01:01:15');
  assert.equal(P.formatTimecode(3600, 24), '01:00:00:00');
});

test('summarizeProject is JSON-safe and compact', () => {
  const { p, a } = setup();
  P.addClip(p, { mediaId: a.id, start: 0 });
  const s = P.summarizeProject(p);
  assert.equal(s.tracks.find((t) => t.name === 'V1').clips.length, 1);
  assert.doesNotThrow(() => JSON.stringify(s));
});
