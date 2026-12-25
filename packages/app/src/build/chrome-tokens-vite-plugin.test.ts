import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import {
  CANVAS_BG_DARK,
  CHROME_BG_DARK,
  SIDEBAR_BG_LIGHT,
} from '../../../core/src/constants/chrome.ts';
import { chromeTokensVitePlugin } from './chrome-tokens-vite-plugin.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

function filled(html: string, globalsCssPath?: string): string {
  const { transformIndexHtml } = chromeTokensVitePlugin({ globalsCssPath });
  return (transformIndexHtml as { handler: (html: string) => string }).handler(html);
}

test.each([
  ['index.html', CHROME_BG_DARK],
  ['uninstall.html', CANVAS_BG_DARK],
])('%s paints its own page colour, light and dark, before the app loads', (page, dark) => {
  const out = filled(readFileSync(resolve(HERE, '../..', page), 'utf8'));
  expect(out).toContain(`html { background-color: ${SIDEBAR_BG_LIGHT} }`);
  expect(out).toContain(`html.dark { background-color: ${dark} }`);
  expect(out).not.toMatch(/__OK_[A-Z_]+__/);
});

function sidebarCss(light: string, dark: string): string {
  return `:root {\n  --desk: oklab(from var(--sidebar) calc(l - 0.015) a b);\n  --sidebar: ${light};\n}\n.dark {\n  --sidebar: ${dark};\n  --background: ${dark};\n}\nhtml.dark:not([data-color-theme]) {\n  --desk: ${dark};\n}\n`;
}

test('a running dev server serves the --sidebar token the stylesheet holds now, not the one it held at start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ok-chrome-tokens-'));
  try {
    const cssPath = join(dir, 'globals.css');
    writeFileSync(cssPath, sidebarCss('oklch(0.985 0 0)', 'oklch(0.205 0 0)'));
    const plugin = chromeTokensVitePlugin({ globalsCssPath: cssPath });
    const buildStart = plugin.buildStart as () => void;
    const transform = plugin.transformIndexHtml as { handler: (html: string) => string };
    buildStart();
    expect(transform.handler('__OK_SIDEBAR_BG_LIGHT__ __OK_CHROME_BG_DARK__')).toBe(
      '#fafafa #171717',
    );

    writeFileSync(cssPath, sidebarCss('oklch(0.9 0 0)', 'oklch(0.205 0 0)'));

    expect(transform.handler('__OK_SIDEBAR_BG_LIGHT__ __OK_CHROME_BG_DARK__')).toBe(
      '#dedede #171717',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
