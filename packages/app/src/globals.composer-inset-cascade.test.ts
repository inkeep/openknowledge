import { describe, expect, test } from 'vitest';
import { ASK_COMPOSER_INSET_SELECTORS } from './editor/ask-composer-inset';
import {
  CONFLICT_SCROLLPORT_SELECTOR,
  DOCUMENT_SCROLL_HOST_SELECTOR,
  DOCUMENT_SCROLLPORT_SELECTORS,
  type DocumentScrollportSelector,
  EXCALIDRAW_BOARD_FOOTER_SELECTOR,
  FULL_PAGE_CM_HOST_SELECTORS,
  FULL_PAGE_CM_SCROLLPORTS,
  SLIDE_DECK_EDITOR_SELECTOR,
} from './editor/document-scrollports';
import {
  type CssBlock,
  collectBlocks,
  readGlobalsCssWithoutComments,
  splitSelectorList,
} from './globals-css.test-helper';

const INSET_VAR = '--ask-composer-height';

const INSET_VALUE = `var(${INSET_VAR}`;

interface ComposerInsetRule {
  prelude: string;
  scrollport: DocumentScrollportSelector;
}

const COMPOSER_INSET_RULES: readonly ComposerInsetRule[] = [
  { prelude: DOCUMENT_SCROLL_HOST_SELECTOR, scrollport: DOCUMENT_SCROLL_HOST_SELECTOR },
  {
    prelude: `${DOCUMENT_SCROLL_HOST_SELECTOR} :is(.ProseMirror, .cm-content)`,
    scrollport: DOCUMENT_SCROLL_HOST_SELECTOR,
  },
  {
    prelude: `${FULL_PAGE_CM_HOST_SELECTORS.sourceEditor} .cm-content`,
    scrollport: FULL_PAGE_CM_SCROLLPORTS.sourceEditor,
  },
  {
    prelude: `${FULL_PAGE_CM_HOST_SELECTORS.textDocEditor} .cm-content`,
    scrollport: FULL_PAGE_CM_SCROLLPORTS.textDocEditor,
  },
  {
    prelude: FULL_PAGE_CM_HOST_SELECTORS.mermaidDocEditor,
    scrollport: FULL_PAGE_CM_SCROLLPORTS.mermaidDocEditor,
  },
  { prelude: SLIDE_DECK_EDITOR_SELECTOR, scrollport: DOCUMENT_SCROLL_HOST_SELECTOR },
  { prelude: EXCALIDRAW_BOARD_FOOTER_SELECTOR, scrollport: DOCUMENT_SCROLL_HOST_SELECTOR },
  { prelude: CONFLICT_SCROLLPORT_SELECTOR, scrollport: CONFLICT_SCROLLPORT_SELECTOR },
  {
    prelude: `${CONFLICT_SCROLLPORT_SELECTOR} diffs-container`,
    scrollport: CONFLICT_SCROLLPORT_SELECTOR,
  },
];

function ruleOffsets(css: string, prelude: string): number[] {
  const escaped = prelude.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(^|[,{}])\\s*${escaped}\\s*(,|\\{)`, 'g');
  const offsets: number[] = [];
  for (let m = pattern.exec(css); m !== null; m = pattern.exec(css)) offsets.push(m.index);
  return offsets;
}

function declarationBlockAt(css: string, offset: number): string {
  const open = css.indexOf('{', offset);
  if (open === -1) return '';
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return '';
}

function owningSelector(block: CssBlock): string | null {
  for (const prelude of [...block.ancestors, block.prelude].toReversed()) {
    if (!prelude.startsWith('@')) return prelude;
  }
  return null;
}

function insetBearingSelectors(css: string): string[] {
  const found = new Set<string>();
  for (const block of collectBlocks(css)) {
    if (!block.declarations.includes(INSET_VALUE)) continue;
    const owner = owningSelector(block);
    if (owner === null) continue;
    for (const selector of splitSelectorList(owner)) found.add(selector);
  }
  return [...found].toSorted();
}

function composerInsetOffset(css: string, prelude: string): number | null {
  for (const offset of ruleOffsets(css, prelude)) {
    if (declarationBlockAt(css, offset).includes(INSET_VALUE)) return offset;
  }
  return null;
}

describe('composer inset rules and scrollports', () => {
  const css = readGlobalsCssWithoutComments();

  test('every globals.css rule that reserves the composer inset names a scrollport', () => {
    expect(
      insetBearingSelectors(css),
      'a selector in globals.css reserves `--ask-composer-height` but is not accounted for here, ' +
        'or an accounted-for selector no longer reserves it. This equality and its sibling below ' +
        'are set-wise, one direction each: together they prove no inset rule is missing from the ' +
        'table and no enumerated scrollport is dead weight. Neither reads the two fields of one ' +
        'row together, so pairing a row with the scrollport that actually scrolls its prelude is ' +
        'on the author. Without this equality a new surface can take its inset and never reach ' +
        '`documentScrollports`, which is the bug this module exists to stop, one level up. Add a ' +
        '`COMPOSER_INSET_RULES` row naming the scrollport that scrolls this prelude, and add that ' +
        'scrollport to `DOCUMENT_SCROLLPORT_SELECTORS` if it is new',
    ).toEqual([...new Set(COMPOSER_INSET_RULES.map((rule) => rule.prelude))].toSorted());
  });

  test('the composer publishes its height onto every globals.css rule that reads it', () => {
    expect(
      [...ASK_COMPOSER_INSET_SELECTORS].toSorted(),
      '`--ask-composer-height` is registered non-inherited, so an element only sees the ' +
        'composer height when the published rule selects that element itself. A globals.css ' +
        'rule missing from `ASK_COMPOSER_INSET_SELECTORS` reads the 0px initial value and its ' +
        'surface reserves no room under the composer; a selector with no rule left reading it ' +
        'restyles elements for nothing on every composer resize',
    ).toEqual(insetBearingSelectors(css));
  });

  test('the inset variable is registered as a non-inherited property', () => {
    const registration = collectBlocks(css).find(
      (block) => block.prelude === `@property ${INSET_VAR}`,
    );
    expect(
      registration,
      `globals.css no longer registers \`${INSET_VAR}\` with \`@property\`. Unregistered, the ` +
        'variable inherits, so the rule publishing it on `.editor-doc-scroll` changes the style ' +
        'of every element in the open document on each composer resize',
    ).toBeDefined();
    expect(
      registration?.declarations,
      `the \`@property ${INSET_VAR}\` registration no longer says \`inherits: false\`. An ` +
        'inherited variable published on `.editor-doc-scroll` restyles the whole open document ' +
        'on each composer resize; non-inherited, it restyles only the elements the rule selects',
    ).toMatch(/inherits\s*:\s*false/);
  });

  test('every scrollport the composer re-clamps compensates a real inset rule', () => {
    expect(
      [...new Set(COMPOSER_INSET_RULES.map((rule) => rule.scrollport))].toSorted(),
      'a member of `DOCUMENT_SCROLLPORT_SELECTORS` compensates no globals.css inset rule, so the ' +
        'composer re-clamps an element that reserves no room for it. That member is either dead ' +
        'weight reading as coverage its surface does not have, or the surface lost its inset rule',
    ).toEqual([...DOCUMENT_SCROLLPORT_SELECTORS].toSorted());
  });

  test('the conflict surface, enumerated as a literal rather than through the record, reserves the composer height', () => {
    expect(
      composerInsetOffset(css, `${CONFLICT_SCROLLPORT_SELECTOR} diffs-container`),
      `\`${CONFLICT_SCROLLPORT_SELECTOR}\` reaches \`documentScrollports\` as a bare literal, so ` +
        'nothing else ties it to the inset it exists to compensate. Renaming this prelude leaves ' +
        'the composer clamping a scrollport that reserves no room, and every other test green',
    ).not.toBeNull();
  });

  test('an inset nested in an at-rule inside a style rule is attributed to that rule', () => {
    expect(
      insetBearingSelectors(
        `.new-surface { @media (min-width: 40rem) { padding-bottom: ${INSET_VALUE}, 0px); } }`,
      ),
      'skipping every `@`-prefixed prelude rather than descending through it attributes this ' +
        'inset to nothing and returns an empty list, which reads exactly like a stylesheet that ' +
        'reserves nothing. A surface that takes its inset only under a media query would then ' +
        'never reach `documentScrollports` and nothing here would say so. The shape is reachable: ' +
        'globals.css already nests `@starting-style` inside a style rule, and Tailwind v4 flattens ' +
        'that nesting through Lightning CSS at build time',
    ).toEqual(['.new-surface']);
  });

  test('an inset nested in a @supports probe inside a style rule is attributed to that rule', () => {
    expect(
      insetBearingSelectors(
        `.probed-surface { @supports (height: 1lh) { padding-bottom: ${INSET_VALUE}, 0px); } }`,
      ),
      'the @supports spelling of the nesting above has to resolve to the same owning selector, ' +
        'otherwise the fix covers one at-rule keyword rather than the class',
    ).toEqual(['.probed-surface']);
  });

  test('a style rule nested inside an at-rule is still attributed to the style rule', () => {
    expect(
      insetBearingSelectors(
        `@media (min-width: 40rem) { .outer-nested { padding-bottom: ${INSET_VALUE}, 0px); } }`,
      ),
      'outer nesting was already handled and has to stay handled: the selector, not the media ' +
        'query wrapping it, is what the composer clamps',
    ).toEqual(['.outer-nested']);
  });

  test('a declaration with no style rule anywhere above it is attributed to no selector', () => {
    expect(
      insetBearingSelectors(`@media (min-width: 40rem) { padding-bottom: ${INSET_VALUE}, 0px); }`),
      'an at-rule that carries the declaration directly has no selector to name, so it cannot ' +
        'produce a scrollport row. Reporting the at-rule prelude as a selector would put ' +
        '`@media (min-width: 40rem)` into a table of things the composer re-clamps',
    ).toEqual([]);
  });
});
