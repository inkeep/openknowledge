import { afterEach, beforeEach, expect, test } from 'vitest';
import { playAnimationsAtTheirOwnSpeed } from '../../tests/foundation/animation-speed';
import { installThemeColorMeta } from './theme-color-meta';

let uninstall: () => void = () => {};
let meta: HTMLMetaElement;
let manifest: HTMLLinkElement;

beforeEach(() => {
  meta = document.createElement('meta');
  meta.name = 'theme-color';
  meta.content = '#ffffff';
  document.head.appendChild(meta);
  manifest = document.createElement('link');
  manifest.rel = 'manifest';
  manifest.setAttribute('href', '/manifest.webmanifest');
  document.head.appendChild(manifest);
});

afterEach(() => {
  uninstall();
  meta.remove();
  manifest.remove();
  document.documentElement.className = '';
  document.documentElement.style.removeProperty('--sidebar');
});

const manifestColor = () => new URL(manifest.href).searchParams.get('color');

test('the status bar and the installed app take the color of the app’s own chrome, and follow a theme switch', async () => {
  document.documentElement.style.setProperty('--sidebar', '#fafafa');
  uninstall = installThemeColorMeta();
  expect(meta.content).toBe('#fafafa');
  expect(manifestColor()).toBe('#fafafa');
  expect(new URL(manifest.href).pathname).toBe('/manifest.webmanifest');

  document.documentElement.style.setProperty('--sidebar', '#171717');
  document.documentElement.classList.add('dark');
  await expect.poll(() => meta.content).toBe('#171717');
  await expect.poll(manifestColor).toBe('#171717');
});

test('moves the manifest only once a theme crossfade settles', async () => {
  playAnimationsAtTheirOwnSpeed();
  try {
    CSS.registerProperty({
      name: '--sidebar',
      syntax: '<color>',
      inherits: true,
      initialValue: 'transparent',
    });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'InvalidModificationError')) throw error;
  }
  const fade = document.createElement('style');
  fade.textContent = ':root { transition: --sidebar 300ms linear; }';
  document.head.appendChild(fade);
  try {
    document.documentElement.style.setProperty('--sidebar', '#ffffff');
    uninstall = installThemeColorMeta();
    expect(manifestColor()).toBe('#ffffff');

    const metaColors = new Set<string>();
    const manifestColors = new Set<string>();
    const watcher = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target === meta) metaColors.add(meta.content);
        const color = manifestColor();
        if (record.target === manifest && color) manifestColors.add(color);
      }
    });
    watcher.observe(meta, { attributes: true });
    watcher.observe(manifest, { attributes: true });

    document.documentElement.style.setProperty('--sidebar', '#000000');
    document.documentElement.classList.add('dark');
    await expect.poll(() => meta.content, { timeout: 2000 }).toBe('#000000');
    await expect.poll(manifestColor, { timeout: 2000 }).toBe('#000000');
    watcher.disconnect();

    expect(metaColors.size).toBeGreaterThan(2);
    expect([...manifestColors]).toStrictEqual(['#000000']);
  } finally {
    fade.remove();
  }
});
