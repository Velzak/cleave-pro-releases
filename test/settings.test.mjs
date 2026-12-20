import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../main/settings.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleave-settings-'));
const file = path.join(dir, 'sub', 'settings.json');
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } });

test('a profile with no settings file starts dark with the default font', () => {
  assert.deepEqual(S.createSettings(file).load(), { theme: 'dark', font: 'default' });
});

test('the page may choose a theme and a font, and only the known ones', () => {
  assert.deepEqual(S.validatePatch({ theme: 'light' }), { theme: 'light' });
  assert.deepEqual(S.validatePatch({ theme: 'system', font: 'minecraft' }), { theme: 'system', font: 'minecraft' });
  for (const bad of [{ theme: 'purple' }, { theme: '' }, { theme: 'DARK' }, { theme: 1 }, { theme: null }, { theme: ['dark'] }, { font: 'comic' }, { font: 'Minecraft' }, { font: undefined }]) {
    assert.throws(() => S.validatePatch(bad), /must be one of/, JSON.stringify(bad));
  }
  assert.throws(() => S.validatePatch({ theme: 'dark', zoom: 3 }), /Unknown setting "zoom"/);
  assert.throws(() => S.validatePatch({ __proto__: null, constructor: 'x' }), /Unknown setting/);
  for (const bad of [null, undefined, 'dark', 42, [], {}]) assert.throws(() => S.validatePatch(bad), /object|Nothing to change/, String(bad));
});

test('a change is written to the settings file and read back, one value at a time', () => {
  const s = S.createSettings(file);
  s.load();
  assert.deepEqual(s.save({ theme: 'light' }), { theme: 'light', font: 'default' });
  assert.deepEqual(s.save({ font: 'minecraft' }), { theme: 'light', font: 'minecraft' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme: 'light', font: 'minecraft' });
  assert.deepEqual(S.createSettings(file).load(), { theme: 'light', font: 'minecraft' }, 'a new session sees them');
  assert.ok(!fs.existsSync(`${file}.tmp`), 'no temp file is left behind');
});

test('a refused change writes nothing and keeps what was saved', () => {
  const s = S.createSettings(file);
  s.load();
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => s.save({ theme: 'neon' }), /must be one of/);
  assert.throws(() => s.save({ theme: 'dark', font: 'comic' }), /must be one of/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(s.get(), { theme: 'light', font: 'minecraft' });
});

test('a damaged or hand-edited settings file falls back to the defaults, value by value', () => {
  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(S.createSettings(file).load(), { theme: 'dark', font: 'default' });
  fs.writeFileSync(file, JSON.stringify({ theme: 'neon', font: 'minecraft', extra: 1 }));
  assert.deepEqual(S.createSettings(file).load(), { theme: 'dark', font: 'minecraft' }, 'one bad value does not cost the good one');
  fs.writeFileSync(file, '[1,2]');
  assert.deepEqual(S.createSettings(file).load(), { theme: 'dark', font: 'default' });
});
