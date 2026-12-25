import { describe, expect, test } from 'vitest';
import { OK_TRAILING_AFFORDANCE_CLASS } from './editor/extensions/trailing-affordance.ts';
import {
  blankComments,
  type CssBlock,
  collectBlocks,
  normalizeSelector,
  readGlobalsCssRaw,
  splitSelectorList,
} from './globals-css.test-helper';

const BLOCKS = collectBlocks(readGlobalsCssRaw());

function declarations(block: CssBlock): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of block.declarations.split(';')) {
    const colon = raw.indexOf(':');
    if (colon === -1) continue;
    out.set(
      raw.slice(0, colon).trim(),
      raw
        .slice(colon + 1)
        .trim()
        .replace(/\s+/g, ' '),
    );
  }
  return out;
}

const REDUCED_TRANSPARENCY = '@media (prefers-reduced-transparency: reduce)';
const isReducedTransparency = (block: CssBlock) =>
  block.ancestors.some((a) => normalizeSelector(a) === REDUCED_TRANSPARENCY);
const LITERAL_COLOR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(\s*\d/;
const ALPHA_AWARE_SURFACE =
  /oklab\(\s*from\s+var\((--sidebar|--desk)\)\s+l\s+a\s+b\s*\/\s*(0?\.\d+)\s*\)/;

const electronSurfaces = BLOCKS.filter(
  (block) =>
    block.ancestors.length === 0 &&
    splitSelectorList(block.prelude).every((s) => s.startsWith('html.electron-mode')) &&
    declarations(block).has('background-color'),
);

describe('globals.css electron-mode vibrancy', () => {
  test('every translucent electron surface reverts to its own solid token under prefers-reduced-transparency', () => {
    const reverted = new Map(
      BLOCKS.filter(isReducedTransparency).flatMap((block) =>
        splitSelectorList(block.prelude).map(
          (selector) => [selector, declarations(block).get('background-color')] as const,
        ),
      ),
    );
    expect(electronSurfaces.length).toBeGreaterThan(0);
    for (const block of electronSurfaces) {
      const token =
        declarations(block).get('background-color')?.match(ALPHA_AWARE_SURFACE)?.[1] ?? '--desk';
      for (const selector of splitSelectorList(block.prelude)) {
        expect(reverted.get(selector), selector).toBe(`var(${token})`);
      }
    }
  });

  test('inner editor surfaces and their tokens are never made translucent (STOP rule)', () => {
    const electronBlocks = BLOCKS.filter(
      (block) =>
        block.prelude.includes('html.electron-mode') ||
        (isReducedTransparency(block) && block.prelude.includes('electron-mode')),
    );
    expect(electronBlocks.length).toBeGreaterThan(0);
    for (const block of electronBlocks) {
      expect(block.prelude).not.toContain('sidebar-inset');
      for (const token of ['--card', '--popover', '--background', '--sidebar', '--desk']) {
        expect(declarations(block).has(token), `${block.prelude} redeclares ${token}`).toBe(false);
      }
    }
  });

  test('prefers-reduced-transparency strips the blur from every overlay slot that carries one', () => {
    const blurOverlays = ['dialog-overlay', 'alert-dialog-overlay'];
    const stripped = BLOCKS.filter(
      (block) =>
        isReducedTransparency(block) && declarations(block).get('backdrop-filter') === 'none',
    ).flatMap((block) => splitSelectorList(block.prelude));
    for (const slot of blurOverlays) {
      expect(stripped).toContain(`[data-slot="${slot}"]`);
    }
  });
});

describe('globals.css desk surface', () => {
  const CSS = readGlobalsCssRaw();

  function themedDeskSelectors(css: string): string[] {
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap((match) => {
      const selector = (match[1] ?? '').replace(/:not\(\s*\[data-color-theme\]\s*\)/g, '');
      const body = match[2] ?? '';
      return /\[data-color-theme\b/.test(selector) && /--desk\s*:/.test(body)
        ? [selector.trim()]
        : [];
    });
  }

  function oklchHueReads(css: string): string[] {
    return blankComments(css).match(/oklch\(\s*from\b[^;{}]*?(?<![\w-])h(?![\w-])/gi) ?? [];
  }

  test('no relative color reads the oklch hue channel, which Chrome 158 drops to none for near-grey origins', () => {
    expect(oklchHueReads(CSS)).toEqual([]);
    expect(
      oklchHueReads(
        'a { color: oklch(from var(--x) l c h); } b { color: OKLCH(from red l c calc(h + 10)); }',
      ),
    ).toHaveLength(2);
    expect(
      oklchHueReads(
        '/* oklch(from x l c h) */ a { color: oklab(from var(--x) l a b); background: oklch(from var(--h) l c 200); }',
      ),
    ).toEqual([]);
  });

  test('no dark block or named theme gives the window frame a colour of its own, so it follows the sidebar', () => {
    const dark = CSS.match(/\n\.dark\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(dark).toMatch(/--sidebar\s*:/);
    expect(dark).not.toMatch(/--desk\s*:/);
    expect(themedDeskSelectors(CSS)).toEqual([]);
    expect(themedDeskSelectors('html.dark[data-color-theme="dracula"] { --desk: red; }')).toEqual([
      'html.dark[data-color-theme="dracula"]',
    ]);
  });

  test('the file list inside the editor card is solid --sidebar, after the alpha-aware rule so it wins on desktop', () => {
    const alpha = BLOCKS.findIndex(
      (block) =>
        block.ancestors.length === 0 &&
        normalizeSelector(block.prelude) === 'html.electron-mode [data-slot="sidebar-inner"]',
    );
    const opaque = BLOCKS.findIndex(
      (block) =>
        normalizeSelector(block.prelude) ===
          'html [data-editor-file-list-slot] [data-slot="sidebar-inner"]' &&
        declarations(block).get('background-color') === 'var(--sidebar)',
    );
    expect(alpha).toBeGreaterThan(-1);
    expect(opaque).toBeGreaterThan(alpha);
  });
});

describe('globals.css dark-theme overrides', () => {
  test('dark-scoped backgrounds use theme tokens, not literal colours', () => {
    const offenders = BLOCKS.filter((block) =>
      splitSelectorList(block.prelude).some((s) => s.startsWith('.dark')),
    ).flatMap((block) =>
      [...declarations(block)]
        .filter(([prop, value]) => /^background(-color)?$/.test(prop) && LITERAL_COLOR.test(value))
        .map(([prop, value]) => `${block.prelude} { ${prop}: ${value} }`),
    );
    expect(offenders).toEqual([]);
  });
});

describe('globals.css Electron drag-region neutralization', () => {
  const OPEN_SURFACE_SLOTS = [
    'popover-content',
    'dropdown-menu-content',
    'dropdown-menu-sub-content',
    'context-menu-content',
    'context-menu-sub-content',
    'select-content',
    'menubar-content',
    'menubar-sub-content',
    'tooltip-content',
  ];
  const UNLESS_PARKED = ':not([data-ok-parked] *)';
  const noDrag = BLOCKS.filter(
    (block) =>
      block.ancestors.some((a) => /^@supports\s+selector\(\s*:has\(\*\)\s*\)$/.test(a.trim())) &&
      declarations(block).get('-webkit-app-region') === 'no-drag',
  );

  function hasArguments(selector: string): string[] {
    const open = selector.indexOf(':has(');
    if (open === -1) return [];
    let depth = 0;
    for (let index = open + ':has'.length; index < selector.length; index++) {
      if (selector[index] === '(') depth++;
      else if (selector[index] === ')') depth--;
      if (depth === 0) {
        return splitSelectorList(selector.slice(open + ':has('.length, index)).map(
          normalizeSelector,
        );
      }
    }
    return [];
  }

  test('an open menu, popover or tooltip turns the drag region off so the pointer reaches the page, and a hover card does not', () => {
    expect(noDrag).toHaveLength(1);
    const selector = noDrag[0]?.prelude ?? '';
    expect(normalizeSelector(selector).startsWith('body:has(')).toBe(true);
    expect(normalizeSelector(selector).endsWith(') [data-electron-drag]')).toBe(true);
    const surfaces = hasArguments(selector);
    for (const slot of OPEN_SURFACE_SLOTS) {
      expect(surfaces).toContain(`[data-slot="${slot}"][data-open]${UNLESS_PARKED}`);
    }
    expect(selector).not.toContain('hover-card-content');
  });

  test('a surface left open in a parked document leaves the drag region live', () => {
    const surfaces = hasArguments(noDrag[0]?.prelude ?? '');
    expect(surfaces.length).toBeGreaterThan(0);
    for (const surface of surfaces) {
      expect(surface.endsWith(UNLESS_PARKED)).toBe(true);
    }
  });
});

describe('globals.css agent-flash append filter', () => {
  test('skips the trailing-affordance widget and the gap cursor by the class the plugin renders', () => {
    const filter = `of :not(.${OK_TRAILING_AFFORDANCE_CLASS}, .ProseMirror-gapcursor)`;
    expect(BLOCKS.some((block) => block.prelude.includes(filter))).toBe(true);
  });
});

describe('globals.css tab surface tokens', () => {
  const themeInline = BLOCKS.find((block) => normalizeSelector(block.prelude) === '@theme inline');

  test.each([
    'sidebar-hover',
    'sidebar-hover-foreground',
    'sidebar-hover-muted-foreground',
    'sidebar-selected',
    'sidebar-selected-foreground',
  ])('registers --color-%s so Tailwind emits its utilities', (token) => {
    expect(themeInline).toBeDefined();
    expect(themeInline && declarations(themeInline).get(`--color-${token}`)).toBe(
      `var(--${token})`,
    );
  });
});

const HIDING_DECLARATION =
  /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?!\.)|@apply\s[^;{}]*(?<=[\s:])(?:hidden|invisible)(?=\s|;|$)/i;

describe('globals.css comment annotations stay legible', () => {
  test.each(['.comment-mark', '.comment-block'])('%s is never hidden', (selector) => {
    const blocks = BLOCKS.filter((block) => block.prelude.includes(selector));
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.filter((block) => HIDING_DECLARATION.test(block.declarations))).toEqual([]);
  });

  test('the hiding check tells a hidden comment from a dimmed or clipped one', () => {
    const hiding = [
      'display: none;',
      'visibility: hidden;',
      'opacity: 0;',
      '@apply invisible;',
      '@apply mt-2 hidden rounded-sm;',
      '@apply md:hidden;',
    ];
    const showing = ['opacity: 0.6;', 'overflow: hidden;', '@apply overflow-hidden;'];
    expect([...hiding, ...showing].filter((css) => HIDING_DECLARATION.test(css))).toEqual(hiding);
  });
});
