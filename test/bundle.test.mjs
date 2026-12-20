// The Minecraft-style interface font must travel with the app: present, licensed, credited, allowed by the page's security policy and packaged.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('the font file is bundled, is a TrueType font, and its licence sits next to it', () => {
  const f = fs.readFileSync(path.join(root, 'renderer', 'fonts', 'Monocraft.ttf'));
  assert.equal(f.subarray(0, 4).toString('hex'), '00010000');
  assert.ok(f.length > 100_000);
  assert.match(read('renderer/fonts/OFL.txt'), /SIL OPEN FONT LICENSE Version 1\.1/);
});

test('the credit and the licence text are in THIRD-PARTY-NOTICES.txt', () => {
  const n = read('THIRD-PARTY-NOTICES.txt');
  assert.match(n, /Monocraft/);
  assert.match(n, /Copyright \(c\) 2022, Idrees Hassan/);
  assert.match(n, /SIL OPEN FONT LICENSE Version 1\.1/);
});

test('the page may load fonts from itself only, and the stylesheet points at the bundled file', () => {
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(read('renderer/index.html'))[1];
  assert.match(csp, /font-src 'self'/);
  assert.match(csp, /default-src 'none'/);
  assert.match(read('renderer/styles.css'), /url\("fonts\/Monocraft\.ttf"\)/);
});

test('electron-builder packages the font (renderer/** is shipped, markdown is not)', () => {
  const files = JSON.parse(read('package.json')).build.files;
  assert.ok(files.includes('renderer/**'));
  assert.ok(!files.includes('!renderer/fonts/**'));
  assert.ok(files.includes('!**/*.md'), 'the licence is .txt, so the markdown exclusion does not drop it');
});
