// The two themes share one stylesheet. This reads the colour variables of both out of styles.css and checks the text pairs the interface really uses
// against the WCAG minimum contrast (4.5 for text, 3 for the playhead line), so a palette change that makes something unreadable fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const css = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'renderer', 'styles.css'), 'utf8');

function vars(selector) {
  const i = css.indexOf(`${selector} {`);
  assert.ok(i >= 0, `${selector} block not found`);
  const body = css.slice(css.indexOf('{', i) + 1, css.indexOf('}', i));
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}
const dark = vars(':root');
const light = { ...dark, ...vars(':root[data-theme="light"]') }; // the light theme only overrides what differs

const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// [text colour, background, where it is used]
const TEXT = [
  ['text', 'panel', 'body text on panels'], ['text', 'raised', 'buttons, cards'], ['text', 'toast', 'toasts'], ['text', 'hover', 'hovered buttons'], ['text', 'field', 'inputs'], ['text', 'ink', 'preview surround'], ['text', 'lane', 'timeline lanes'],
  ['dim', 'panel', 'labels'], ['dim', 'raised', 'labels on cards'], ['dim', 'ink', 'total timecode'], ['dim', 'field', 'hints in wells'],
  ['red-text', 'panel', 'selected toggles, keyed diamonds'], ['red-text', 'raised', 'the same on cards'],
  ['on-red', 'red', 'primary buttons'],
  ['amber', 'panel', 'errors'], ['amber', 'toast', 'error toasts'], ['amber', 'raised', 'errors on cards'],
  ['ok', 'panel', 'update pill'], ['ok', 'toast', 'ok toasts'], ['on-ok', 'ok', 'update pill when ready'],
  ['warn', 'panel', 'toggled track buttons'],
  ['on-clip', 'c-video', 'video clip labels'], ['on-clip', 'c-audio', 'audio clip labels'], ['on-clip', 'c-image', 'image clip labels'], ['on-clip', 'c-text', 'text clip labels'],
];

for (const [name, v] of [['dark', dark], ['light', light]]) {
  test(`${name} theme: every text pair the interface uses is readable`, () => {
    const bad = [];
    for (const [fg, bg, where] of TEXT) {
      assert.ok(v[fg] && v[bg], `${fg} or ${bg} is not defined`);
      const r = ratio(v[fg], v[bg]);
      if (r < 4.5) bad.push(`${fg} ${v[fg]} on ${bg} ${v[bg]} (${where}) is ${r.toFixed(2)}:1`);
    }
    assert.deepEqual(bad, []);
  });
  test(`${name} theme: the playhead can be seen on the lanes and over clips`, () => {
    for (const bg of ['lane', 'lane-audio', 'c-video', 'c-audio', 'c-image', 'c-text']) {
      const direct = ratio(v.playhead, v[bg]);
      const edged = v['playhead-edge'] === 'transparent' ? 0 : ratio(v['playhead-edge'], v[bg]);
      assert.ok(Math.max(direct, edged) >= 3, `playhead ${v.playhead} (edge ${v['playhead-edge']}) on ${bg} ${v[bg]} is ${Math.max(direct, edged).toFixed(2)}:1`);
    }
  });
}

test('hovered states stay legible in both themes (3:1, they last a moment)', () => {
  for (const v of [dark, light]) {
    assert.ok(ratio(v['on-red'], v['red-hover']) >= 3, 'primary button text when hovered');
    assert.ok(ratio(v.dim, v.hover) >= 3, 'dim text on a hovered row');
  }
});

test('the light theme does not leave a dark-theme surface behind', () => {
  for (const k of ['ink', 'panel', 'raised', 'hover', 'field', 'field-card', 'toast', 'lane', 'lane-audio', 'lane-over', 'text']) assert.notEqual(light[k], dark[k], `--${k} is the same in both themes`);
  assert.ok(lum(light.panel) > 0.6, 'light panels are light');
  assert.ok(lum(dark.panel) < 0.05, 'dark panels are dark');
});
