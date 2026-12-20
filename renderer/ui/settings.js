// Settings: the interface theme and font. One small dialog, opened from the top bar; changes apply at once and are saved by the main process.
// The page sends only { theme, font } to main, which checks them again and writes the settings file.
import { openDialog, closeModal } from './dialogs.js';

const THEMES = [['dark', 'Dark'], ['light', 'Light'], ['system', 'Follow Windows']];
const FONTS = [['default', 'Default'], ['minecraft', 'Minecraft']];
const THEME_HINT = { dark: 'Dark red and black, the way Cleave Pro always looked.', light: 'Light surfaces with the same red.', system: 'Switches between dark and light with Windows, even while Cleave Pro is open.' };
const FONT_HINT = { default: 'The standard Windows interface font.', minecraft: 'A pixel font in the Minecraft style (Monocraft, an open source font).' };

export function initSettings(ctx) {
  const api = ctx.api;
  let cur = { ...(window.casimo.boot || { theme: 'dark', font: 'default' }) };
  let dialog = null;

  const apply = (s) => window.cleaveAppearance.apply(s);

  /** Save a change (main validates it), then show it. Resolves to the settings now in force. */
  async function set(patch) {
    const saved = await api('settings:set', patch);
    cur = { theme: saved.theme, font: saved.font };
    apply(cur);
    ctx.emit('settings', cur);
    paint(Object.keys(patch)[0]);
    return { ...cur };
  }

  function group(key, label, options, hints) {
    return `<div class="set-group">
      <div class="set-label" id="set-${key}-l">${label}</div>
      <div class="seg set-seg" role="radiogroup" aria-labelledby="set-${key}-l" data-key="${key}">
        ${options.map(([v, text]) => `<button role="radio" aria-checked="${cur[key] === v}" class="${cur[key] === v ? 'on' : ''}" data-v="${v}">${text}</button>`).join('')}
      </div>
      <div class="dim set-hint">${hints[cur[key]] || ''}</div>
    </div>`;
  }

  function paint(focusKey) {
    if (!dialog || !dialog.isConnected) { dialog = null; return; }
    dialog.innerHTML = `<h2>Settings</h2>
      <div class="body">
        ${group('theme', 'Theme', THEMES, THEME_HINT)}
        ${group('font', 'Interface font', FONTS, FONT_HINT)}
        <div class="set-sample" aria-hidden="true">Cut, trim and export 0123456789</div>
      </div>
      <div class="foot"><button data-no class="primary">Done</button></div>`;
    dialog.querySelector('[data-no]').onclick = () => { dialog = null; closeModal(); };
    if (focusKey) dialog.querySelector(`[data-key="${focusKey}"] .on`)?.focus(); // keep the keyboard where it was
    for (const b of dialog.querySelectorAll('[data-key] button')) {
      b.onclick = () => set({ [b.parentElement.dataset.key]: b.dataset.v }).catch((e) => ctx.toast(String((e && e.message) || e), 'error'));
    }
  }

  function open() {
    if (!document.getElementById('modal').hidden) return false; // another dialog is open: leave it alone
    dialog = openDialog('');
    paint();
    dialog.querySelector('.set-seg .on')?.focus();
    return true;
  }

  /** What the page is really showing right now (read back from the page, not from the saved values), for tests and for checking by eye. */
  async function describe() {
    const root = document.documentElement;
    const fontFile = root.dataset.font === 'minecraft' ? (await document.fonts.load('12px Monocraft').catch(() => [])).length > 0 : null; // true only if the bundled font file really loaded
    return {
      ...cur,
      applied: { theme: root.dataset.theme, choice: root.dataset.themeChoice, font: root.dataset.font, panel: getComputedStyle(root).getPropertyValue('--panel').trim(), bodyFont: getComputedStyle(document.body).fontFamily, fontFile, osDark: window.matchMedia('(prefers-color-scheme: dark)').matches },
      dialogOpen: !!dialog && dialog.isConnected,
    };
  }

  ctx.settings = { describe, get value() { return { ...cur }; }, set, open, get isOpen() { return !!dialog && dialog.isConnected; } };
  api('settings:get').then((s) => { cur = { theme: s.theme, font: s.font }; apply(cur); }).catch(() => {});
}
