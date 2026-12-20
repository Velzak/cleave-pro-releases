'use strict';
// Interface settings (theme and font): which values exist, what a bad value looks like, and the small JSON file they live in.
// The page may only ever send { theme, font } and main checks every value here before it is used or written.
const fs = require('node:fs');
const path = require('node:path');

const THEMES = ['dark', 'light', 'system'];
const FONTS = ['default', 'minecraft'];
const DEFAULTS = Object.freeze({ theme: 'dark', font: 'default' });
const CHOICES = { theme: THEMES, font: FONTS };

/** Settings as they are now, with anything missing or not one of the known values replaced by its default. Never throws. */
function clean(raw) {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...DEFAULTS };
  for (const k of Object.keys(CHOICES)) if (typeof o[k] === 'string' && CHOICES[k].includes(o[k])) out[k] = o[k];
  return out;
}

/** The page asked to change settings. Returns the validated patch ({ theme?, font? }) or throws a message that says what is allowed. */
function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Settings must be an object like { theme, font }');
  const keys = Object.keys(patch);
  if (!keys.length) throw new Error('Nothing to change: send theme and/or font');
  const out = {};
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(CHOICES, k)) throw new Error(`Unknown setting "${k}". The settings are: ${Object.keys(CHOICES).join(', ')}`);
    const v = patch[k];
    if (typeof v !== 'string' || !CHOICES[k].includes(v)) throw new Error(`"${k}" must be one of ${CHOICES[k].join(', ')}`);
    out[k] = v;
  }
  return out;
}

/** The colour the window is painted with before the page draws: the page's own outer background in each theme (keep in step with --ink in styles.css). */
const BACKGROUND = { dark: '#0e0e0f', light: '#d9d6d1' };

function createSettings(file) {
  let cur = { ...DEFAULTS };
  const load = () => {
    try { cur = clean(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { cur = { ...DEFAULTS }; } // missing or damaged file: defaults
    return { ...cur };
  };
  const save = (patch) => {
    const next = { ...cur, ...validatePatch(patch) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
    fs.renameSync(tmp, file); // never leave a half-written settings file behind
    cur = next;
    return { ...cur };
  };
  return { load, save, get: () => ({ ...cur }) };
}

module.exports = { THEMES, FONTS, DEFAULTS, BACKGROUND, clean, validatePatch, createSettings };
