import { createTargetNamespace, MarkdownManager } from '@inkeep/openknowledge-core';
import { commentLeafText } from '@inkeep/openknowledge-core/comments/leaf-text';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Editor, EditorContent } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { sharedExtensions } from '@/editor/extensions/shared';
import { toWikiLinkSlug } from '@/editor/extensions/wiki-link-helpers';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '@/editor/page-list-cache';
import { switchBrainScope } from '@/lib/brain-scope';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { applyTheme, THEMES, type Theme } from '../../tests/foundation/color-contrast.test-helper';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  rgba,
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import { commentColor } from './anchor-layers';
import { emitOpenThread, getOpenThread } from './thread-bus';
import {
  setV1CommentDraftRange,
  V1CommentAnchorLayer,
  V1CommentAnchors,
} from './v1-anchor-decorations';
import type { CommentsResult } from './v1-client';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads: vi.fn<() => Promise<CommentsResult<readonly CommentThread[]>>>(),
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads,
}));

const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et073';
const PAGES = createTargetNamespace('document', ['notes.md']);

const FORMULA = String.raw`\phantom{h}\textcolor{gray}{g}`;

const MARKDOWN = [
  'Plain covered words and plain open words.',
  '',
  'Read the [outside covered half and outside open half](https://example.com/a) today.',
  '',
  'Read the [inside covered half and inside open half](./notes.md) today.',
  '',
  'Read [[notes]] today.',
  '',
  'Read the [missing covered half and missing open half](./gone.md) today.',
  '',
  'Read [[lost]] today.',
  '',
  'Filed under #project today.',
  '',
  '> Quoted covered words and quoted open words.',
  '',
  '> Quoted [nested covered half and nested open half](https://example.com/b) link.',
  '',
  '- [x] Finished covered words and finished open words',
  '',
  `Solve $${FORMULA}$ and $v$ today.`,
  '',
  '###### Smallest covered words and smallest open words',
].join('\n');

const RECOLORED = [
  ['a link to another site', 'outside covered half'],
  ['a link to a page', 'inside covered half'],
  ['a wiki link', 'notes'],
  ['a link to a missing page', 'missing covered half'],
  ['a wiki link to a missing page', 'lost'],
  ['a tag', '#project'],
  ['a quote', 'Quoted covered words'],
  ['a link in a quote', 'nested covered half'],
  ['a finished task', 'Finished covered words'],
  ['the smallest heading', 'Smallest covered words'],
] as const;
const COVERED = ['Plain covered words', ...RECOLORED.map(([, text]) => text)];
const OPEN = [
  'plain open words',
  'outside open half',
  'inside open half',
  'missing open half',
  'quoted open words',
  'nested open half',
  'finished open words',
  'smallest open words',
];
const STATES = ['resting', 'open', 'draft'] as const;

function thread(quote: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: quote,
    documentId: DOC_ID,
    target: { kind: 'text', quote, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'principal-other', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [],
  };
}

beforeEach(() => {
  switchBrainScope({ brainPath: `/projects/${crypto.randomUUID()}` });
  setPageListCache({
    pages: PAGES,
    folderPaths: createTargetNamespace('folder', []),
    pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
  });
});

afterEach(() => {
  act(() => emitOpenThread(null));
  cleanup();
  applyTheme('light');
  delete document.documentElement.dataset.colorTheme;
  __resetPageListCacheForTests();
  listCommentThreads.mockReset();
  switchBrainScope({ brainPath: null });
});

async function mountCommented(quotes: readonly string[]): Promise<Editor> {
  listCommentThreads.mockResolvedValue({ ok: true, value: quotes.map(thread) });
  const editor = new Editor({
    extensions: [...sharedExtensions, V1CommentAnchors],
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(MARKDOWN),
  });
  onTestFinished(() => editor.destroy());
  renderWithI18n(
    <div className="bg-background">
      <EditorContent editor={editor} />
      <V1CommentAnchorLayer editor={editor} docId={DOC_ID} />
    </div>,
  );
  await waitFor(() => {
    expect(textElement(editor, 'Smallest covered words')).toBeVisible();
    for (const missing of ['missing covered half', 'lost'])
      expect(textElement(editor, missing).dataset.resolutionState).toBe('unresolved');
    for (const quote of quotes)
      expect(highlightOver(editor, quote)?.dataset.commentThread).toBe(quote);
  });
  return editor;
}

function textElement(editor: Editor, text: string): HTMLElement {
  const innermost = [...editor.view.dom.querySelectorAll<HTMLElement>('*')]
    .filter((element) => element.textContent?.includes(text))
    .at(-1);
  if (innermost === undefined) throw new Error(`the page shows no text "${text}"`);
  return innermost;
}

function highlightOver(editor: Editor, text: string): HTMLElement | null {
  return textElement(editor, text).closest<HTMLElement>('[data-comment-text]');
}

function rangeOf(editor: Editor, text: string): { from: number; to: number } {
  let range: { from: number; to: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.isInline && !node.isText && commentLeafText(node) === text) {
      range ??= { from: pos, to: pos + node.nodeSize };
    }
    const at = node.isText ? (node.text ?? '').indexOf(text) : -1;
    if (at !== -1) range ??= { from: pos + at, to: pos + at + text.length };
  });
  if (range === null) throw new Error(`the document holds no text "${text}"`);
  return range;
}

async function show(state: (typeof STATES)[number], text: string): Promise<HTMLElement> {
  const editor = await mountCommented(state === 'draft' ? [] : [text]);
  if (state === 'open') act(() => emitOpenThread(text));
  if (state === 'draft') setV1CommentDraftRange(editor, rangeOf(editor, text));
  const fill = commentColor(state === 'resting' ? 0.12 : 0.28);
  await waitFor(() => expect(highlightOver(editor, text)?.getAttribute('style')).toContain(fill));
  await settleAnimations();
  return textElement(editor, text);
}

function colorOf(editor: Editor, text: string): string {
  return fillOf(textElement(editor, text));
}

function fillOf(element: Element): string {
  const [red, green, blue, alpha] = rgba(getComputedStyle(element).webkitTextFillColor);
  return [red, green, blue, alpha].map((channel) => Math.round(channel * 255)).join(' ');
}

describe.each(THEMES)('commented text in the default %s theme', (theme: Theme) => {
  beforeEach(() => applyTheme(theme));

  test.each(
    RECOLORED.flatMap(([kind, text]) => STATES.map((state) => [kind, state, text] as const)),
  )('%s reads at 4.5:1 (%s comment)', async (_kind, state, text) => {
    const covered = await show(state, text);
    expect(textMeasurement(covered).ratio).toBeGreaterThanOrEqual(4.5);
  });

  test('a tag without a comment reads at 4.5:1 under the pointer too', async () => {
    const tag = textElement(await mountCommented([]), '#project');
    onTestFinished(() => userEvent.unhover(document.body));
    await userEvent.hover(tag);
    await settleAnimations();
    expect(tag.matches(':hover')).toBe(true);
    expect(textMeasurement(tag).ratio).toBeGreaterThanOrEqual(4.5);
  });

  test('body text and the uncovered letters keep their color', async () => {
    const editor = await mountCommented([]);
    await settleAnimations();
    const before = new Map(COVERED.map((text) => [text, colorOf(editor, text)]));
    const openBefore = OPEN.map((text) => colorOf(editor, text));
    cleanup();

    const commented = await mountCommented(COVERED);
    await settleAnimations();
    expect(COVERED.filter((text) => colorOf(commented, text) !== before.get(text)).sort()).toEqual(
      RECOLORED.map(([, text]) => text).sort(),
    );
    expect(OPEN.map((text) => colorOf(commented, text))).toEqual(openBefore);
  });

  test('a formula keeps its hidden part hidden and its colored letter in its color', async () => {
    const editor = await mountCommented([FORMULA]);
    const letter = (text: string) => {
      const drawn = [
        ...editor.view.dom.querySelectorAll('[data-comment-text] .katex-html .mathnormal'),
      ].find((element) => element.textContent === text);
      if (drawn === undefined) throw new Error(`the commented formula draws no "${text}"`);
      return drawn;
    };
    await waitFor(() => letter('g'));
    await settleAnimations();
    expect(fillOf(letter('h'))).toBe('0 0 0 0');
    expect(fillOf(letter('g'))).toBe('128 128 128 255');
  });
});

test.each([true, false])(
  'formula clicks toggle a comment and dismiss it elsewhere (editable %s)',
  async (editable) => {
    const editor = await mountCommented([FORMULA]);
    editor.setEditable(editable);
    const glyph = (text: string) => screen.findByText(text, { selector: '.katex-html span' });
    const commented = await glyph('g');
    await userEvent.click(commented);
    expect(getOpenThread()).toBe(FORMULA);
    expect(screen.queryByRole('dialog', { name: 'Inline Math Properties' }) !== null).toBe(
      editable,
    );
    await userEvent.click(commented);
    expect(getOpenThread()).toBeNull();
    await userEvent.click(commented);
    expect(getOpenThread()).toBe(FORMULA);
    await userEvent.click(await glyph('v'));
    expect(getOpenThread()).toBeNull();
  },
);

test('another color theme keeps its own text colors under a comment', async () => {
  applyTheme('dark');
  document.documentElement.dataset.colorTheme = 'dracula';
  const editor = await mountCommented(COVERED);
  await settleAnimations();
  for (const [covered, open] of [
    ['Plain covered words', 'plain open words'],
    ['outside covered half', 'outside open half'],
    ['inside covered half', 'inside open half'],
    ['missing covered half', 'missing open half'],
    ['Quoted covered words', 'quoted open words'],
    ['nested covered half', 'nested open half'],
    ['Finished covered words', 'finished open words'],
    ['Smallest covered words', 'smallest open words'],
  ]) {
    expect(colorOf(editor, covered), covered).toBe(colorOf(editor, open));
  }
});

test.each(THEMES)(
  'forced colors (%s) distinguish the open comment from another on the same line',
  async (theme) => {
    const other = 'Plain covered words';
    const open = 'plain open words';
    const editor = await mountCommented([other, open]);
    act(() => emitOpenThread(open));
    await emulateForcedColors(theme);

    const line = (text: string) => getComputedStyle(textElement(editor, text));
    expect.soft(line(open).borderBottomWidth).not.toBe('0px');
    expect.soft(line(other).borderBottomWidth).not.toBe('0px');
    expect.soft(line(open).borderBottomStyle).not.toBe(line(other).borderBottomStyle);
  },
);

test.each(THEMES)(
  'a Find result on commented words remains readable in forced colors (%s)',
  async (theme) => {
    const quote = 'plain open words';
    const editor = await mountCommented([quote]);
    act(() => emitOpenThread(quote));
    await emulateForcedColors(theme);
    editor.commands.setFindQuery(quote);
    const hit = textMeasurement(textElement(editor, quote));
    expect(hit.background).not.toEqual(textMeasurement(editor.view.dom).background);
    expect(hit.ratio).toBeGreaterThanOrEqual(4.5);
  },
);
