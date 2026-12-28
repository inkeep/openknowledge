import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { findQuoteRange } from '@inkeep/openknowledge-core/comments/anchor-search';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import type { CSSProperties, ReactNode } from 'react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { cdp, commands, page } from 'vitest/browser';
import { FrozenTableHeaders } from '@/editor/extensions/frozen-table-headers';
import { JsxComponent } from '@/editor/extensions/jsx-component';
import { SelectionStatePlugin } from '@/editor/extensions/selection-state-plugin';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { closeTimelineDiff, openTimelineDiff } from '@/lib/timeline-diff-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentMarginRail } from './CommentMarginRail';
import { propertyRowPlace } from './property-address';
import { setCommentsAvailable } from './provider';
import { emitOpenThread, getActiveThread, getOpenThread } from './thread-bus';
import { type CommentsResult, listCommentThreads } from './v1-client';
import { currentCommentsScope, refreshCommentThreads } from './v1-store';

const viewer = vi.hoisted(() => ({
  principal: null as { id: string } | null,
  agents: [] as { id: string; name: string }[],
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useOptionalDocumentContext: () =>
    viewer.principal === null ? null : { principal: viewer.principal },
}));
vi.mock('./use-mentionable-agents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-mentionable-agents')>()),
  useMentionableAgents: () => viewer.agents,
}));

vi.mock(import('./v1-client'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, listCommentThreads: vi.fn(actual.listCommentThreads) };
});

const parsedBrainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3302');
if (parsedBrainId === undefined) throw new Error('the fixture brain id was refused');
const BRAIN_ID = parsedBrainId;

const manager = new MarkdownManager({ extensions: sharedExtensions });
const extensions = [
  ...sharedExtensions.map((extension) =>
    extension.name === 'jsxComponent' ? JsxComponent : extension,
  ),
  SelectionStatePlugin,
  FrozenTableHeaders,
];

const SELECTED_CHROME = '.jsx-component-wrapper[data-selected="true"] > .jsx-component-chrome';

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(() => {
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: null,
  });
  setCommentsAvailable(true);
});

afterEach(() => {
  viewer.principal = null;
  viewer.agents = [];
  setCommentsAvailable(false);
  switchBrainScope({ brainPath: null });
  vi.mocked(listCommentThreads).mockReset();
});

function EditorPane({
  source,
  docId,
  width = 380,
  rightMargin,
  clipped = false,
  properties,
  onEditor,
}: {
  source: string;
  docId: string;
  width?: number;
  rightMargin?: number;
  clipped?: boolean;
  properties?: ReactNode;
  onEditor: (editor: Editor) => void;
}) {
  const editor = useEditor({
    extensions,
    content: manager.parse(source),
    immediatelyRender: false,
    onCreate: ({ editor: created }) => onEditor(created),
  });
  return (
    <section
      data-editor-pane-id="rail"
      dir="ltr"
      lang="en"
      className={clipped ? 'h-[600px] overflow-clip' : 'h-[600px]'}
      style={{ width }}
    >
      <div
        data-testid="editor-scroll-container"
        className={clipped ? 'h-[600px] shrink-0 overflow-y-auto' : 'h-full overflow-y-auto'}
      >
        {properties}
        <div
          className="tiptap-editor"
          style={
            rightMargin === undefined
              ? undefined
              : ({ '--margin-right-width': `${rightMargin}px` } as CSSProperties)
          }
        >
          <EditorContent editor={editor} className="tiptap-editor-portal-content" />
          {editor && (
            <CommentMarginRail editor={editor} docId={docId} documentPath={`${docId}.md`} />
          )}
        </div>
      </div>
    </section>
  );
}

function coveredControls(chrome: HTMLElement): string[] {
  return [...chrome.querySelectorAll<HTMLElement>('button, a')]
    .filter((control) => {
      const box = control.getBoundingClientRect();
      const y = box.top + box.height / 2;
      return [box.left + 2, box.left + box.width / 2, box.right - 2].some((x) => {
        const hit = document.elementFromPoint(x, y);
        return hit === null || !control.contains(hit);
      });
    })
    .map((control) => control.getAttribute('aria-label') ?? control.outerHTML);
}

async function emulateTouch(): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(width < 40rem) and (pointer: coarse)').matches).toBe(true);
}

test('a comment marker on an image leaves every control of the selected image clickable in a pane as narrow as a phone, in both directions, for a mouse and a finger', async () => {
  const docId = `narrow-${crypto.randomUUID()}`;
  const listed = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  vi.mocked(listCommentThreads).mockReturnValue(listed.promise);
  let editor: Editor | undefined;
  renderWithI18n(
    <EditorPane
      source={'Intro.\n\n<img src="diagram.png" alt="Architecture diagram" />\n\nAfter.\n'}
      docId={docId}
      width={window.innerWidth}
      onEditor={(created) => {
        editor = created;
      }}
    />,
  );
  await waitFor(() => expect(editor).toBeDefined());
  if (editor === undefined) throw new Error('the editor did not mount');
  const mounted = editor;
  act(() => {
    mounted.commands.setNodeSelection(mounted.state.doc.child(0).nodeSize);
  });
  await waitFor(() => expect(document.querySelector(SELECTED_CHROME)).not.toBeNull());
  await act(async () =>
    listed.resolve({
      ok: true,
      value: [
        {
          ...noteThread(docId, 1),
          target: { kind: 'text', quote: 'Architecture diagram', prefix: null, suffix: null },
        },
      ],
    }),
  );
  const marker = page.getByRole('button', { name: 'Open comment' });
  await expect.element(marker).toBeVisible();
  const chrome = document.querySelector<HTMLElement>(SELECTED_CHROME);
  const pane = document.querySelector<HTMLElement>('[data-editor-pane-id="rail"]');
  if (chrome === null || pane === null) throw new Error('the selected image shows no chrome');
  expect(chrome.querySelectorAll('button, a').length).toBeGreaterThan(0);

  for (const pointer of ['mouse', 'finger']) {
    if (pointer === 'finger') await emulateTouch();
    for (const [dir, lang] of [
      ['ltr', 'en'],
      ['rtl', 'ar'],
    ] as const) {
      Object.assign(pane, { dir, lang });
      window.dispatchEvent(new Event('resize'));
      await afterObserverRecompute();
      const markerBox = marker.element().getBoundingClientRect();
      const chromeBox = chrome.getBoundingClientRect();
      expect(
        markerBox.top < chromeBox.bottom && markerBox.bottom > chromeBox.top,
        `the marker is level with the controls: ${pointer}, ${dir}`,
      ).toBe(true);
      expect(coveredControls(chrome), `covered controls: ${pointer}, ${dir}`).toEqual([]);
    }
  }
});

const YOU = { id: 'comment-author', name: 'Jane Doe', image: null, email: '' };
const TEAMMATE = { id: 'someone-else', name: 'Sam Lee', image: null, email: '' };

function noteThread(
  docId: string,
  paragraph: number,
  body = `Note on paragraph ${paragraph}`,
  author = YOU,
): CommentThread {
  const threadId = `thread-${paragraph}`;
  return {
    brainId: BRAIN_ID,
    id: threadId,
    documentId: docId,
    target: { kind: 'text', quote: `Paragraph ${paragraph} body`, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: author,
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: BRAIN_ID,
        documentId: docId,
        id: `message-${paragraph}`,
        threadId,
        createdBy: author,
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body,
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

const WIDE_PANE = 720;

async function renderLongDocument(
  paragraphs: readonly (
    | number
    | { readonly paragraph: number; readonly body: string; readonly author: typeof YOU }
  )[],
  width?: number,
  rightMargin?: number,
  clipped?: boolean,
) {
  onTestFinished(() => emitOpenThread(null));
  if (width !== undefined && width > innerWidth) {
    const { innerWidth: restoreWidth, innerHeight: restoreHeight } = window;
    onTestFinished(() => page.viewport(restoreWidth, restoreHeight));
    await page.viewport(width + 80, Math.max(restoreHeight, 700));
  }
  const docId = `long-${crypto.randomUUID()}`;
  const source = Array.from(
    { length: 60 },
    (_, index) => `Paragraph ${index + 1} body with enough words to fill a line of the page.`,
  ).join('\n\n');
  vi.mocked(listCommentThreads).mockResolvedValue({
    ok: true,
    value: paragraphs.map((note) =>
      typeof note === 'number'
        ? noteThread(docId, note)
        : noteThread(docId, note.paragraph, note.body, note.author),
    ),
  });
  let editor: Editor | undefined;
  renderWithI18n(
    <EditorPane
      source={source}
      docId={docId}
      width={width}
      rightMargin={rightMargin}
      clipped={clipped}
      onEditor={(created) => {
        editor = created;
      }}
    />,
  );
  await waitFor(() => expect(editor).toBeDefined());
  const scroller = document.querySelector<HTMLElement>('[data-editor-pane-id="rail"] > div');
  if (scroller === null) throw new Error('the pane has no scroller');
  return scroller;
}

test('comments that share a line become one count that steps through them, and one on several passages has its marker at the first', async () => {
  const docId = `shared-line-${crypto.randomUUID()}`;
  onTestFinished(() => emitOpenThread(null));
  const quote = 'Paragraph 2 body';
  const threads = ['first', 'second', 'third'].map((name) => {
    const note = noteThread(docId, 2);
    return {
      ...note,
      id: name,
      target: { kind: 'text' as const, quote, prefix: null, suffix: null },
      messages: note.messages.map((message) => ({ ...message, threadId: name })),
    };
  });
  vi.mocked(listCommentThreads).mockResolvedValue({ ok: true, value: threads });
  let editor: Editor | undefined;
  const view = renderWithI18n(
    <EditorPane
      source={'Paragraph 1 body.\n\nParagraph 2 body.\n\nParagraph 3 body.\n'}
      docId={docId}
      onEditor={(created) => {
        editor = created;
      }}
    />,
  );

  const count = page.getByRole('button', { name: '3 comments here' });
  await expect.element(count).toBeVisible();
  expect(page.getByRole('button', { name: 'Open comment' }).elements()).toHaveLength(0);

  const opened: (string | null)[] = [];
  for (let press = 0; press < 4; press += 1) {
    await count.click();
    opened.push(getOpenThread());
  }
  expect(opened).toEqual(['first', 'second', 'third', 'first']);

  act(() => {
    if (editor === undefined) throw new Error('the editor did not mount');
    for (const passage of ['Paragraph 1', 'Paragraph 3']) {
      const range = findQuoteRange(editor.state.doc, passage);
      if (range === null) throw new Error(`${passage} is not in the document`);
      editor.chain().setTextSelection(range).setCommentThread('third').run();
    }
  });
  await expect
    .poll(markersInOrder, { message: 'the third thread is now first on the page' })
    .toEqual(['third first second']);

  await count.hover();
  expect(getActiveThread()).toBe('third');
  view.unmount();
  expect(getActiveThread(), 'a marker that goes away lets go of its passage').toBe('first');
});

test('a long document counts what is off screen and jumps to the nearest comment below, or above', async () => {
  const scroller = await renderLongDocument([2, 40, 45, 58]);

  const below = page.getByRole('button', { name: '3 comments below' });
  await expect.element(below).toBeVisible();
  expect(scroller.scrollTop).toBe(0);

  await below.click();

  expect(getOpenThread()).toBe('thread-40');
  await expect.poll(() => scroller.scrollTop).toBeGreaterThan(0);
  await expect.element(page.getByRole('button', { name: /comments? above/ })).toBeVisible();

  await page.elementLocator(scroller).wheel({ delta: { y: 100_000 } });
  await expect
    .poll(() => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)
    .toBeLessThan(1);
  await page.getByRole('button', { name: '3 comments above' }).click();
  expect(getOpenThread()).toBe('thread-45');
});

async function afterObserverRecompute(): Promise<void> {
  for (let frame = 0; frame < 3; frame += 1) await new Promise(requestAnimationFrame);
}

function paragraph(scroller: HTMLElement, number: number): HTMLElement {
  const found = [...scroller.querySelectorAll<HTMLElement>('p')].find((node) =>
    node.textContent?.startsWith(`Paragraph ${number} body`),
  );
  if (found === undefined) throw new Error(`paragraph ${number} is not rendered`);
  return found;
}

test('in a pane that clips its scroller, the comment rail keeps to the visible part, also after the pane shrinks or the document moves to another', async () => {
  const commented = [2, 6, 7, 8, 9, 10, 11, 12, 13, 14, 58];
  const scroller = await renderLongDocument(commented, WIDE_PANE, undefined, true);
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeVisible();
  const pane = scroller.parentElement;
  if (pane === null) throw new Error('the scroller has no pane');
  await afterObserverRecompute();

  pane.style.height = '300px';
  await expect
    .poll(() => track.element().getBoundingClientRect().bottom)
    .toBeLessThanOrEqual(pane.getBoundingClientRect().bottom);
  expect(track.element().getBoundingClientRect().height).toBeGreaterThan(250);
  expect(scroller.getBoundingClientRect().height).toBe(600);

  const paneBottom = pane.getBoundingClientRect().bottom;
  const number = commented.find(
    (n) => paragraph(scroller, n).getBoundingClientRect().top > paneBottom,
  );
  if (number === undefined) throw new Error('no commented paragraph starts below the pane');
  expect(paragraph(scroller, number).getBoundingClientRect().bottom).toBeLessThan(
    scroller.getBoundingClientRect().bottom - 220,
  );
  await page.getByRole('button', { name: /comments? below/ }).click();
  expect(getOpenThread()).toBe(`thread-${number}`);
  await expect
    .poll(() => paragraph(scroller, number).getBoundingClientRect().bottom, {
      message: 'the next comment below comes into the visible part',
    })
    .toBeLessThanOrEqual(paneBottom);

  const newPane = document.createElement('div');
  newPane.style.cssText = `position: fixed; top: 40px; left: 0; width: ${WIDE_PANE}px; height: 400px; overflow: clip;`;
  document.body.append(newPane);
  onTestFinished(() => {
    pane.prepend(scroller);
    pane.style.display = '';
    newPane.remove();
  });
  newPane.append(scroller);
  pane.style.display = 'none';
  await expect
    .poll(
      () => {
        const box = track.element().getBoundingClientRect();
        const paneBox = newPane.getBoundingClientRect();
        return box.top >= paneBox.top && box.bottom <= paneBox.bottom && box.height > 300;
      },
      { message: 'the track follows its document into another pane' },
    )
    .toBe(true);
});

test('the scrub track previews the nearest comment as its thread names it, and opens it on release', async () => {
  viewer.principal = { id: YOU.id };
  viewer.agents = [
    { id: 'gemini', name: 'Gemini CLI' },
    { id: 'codex-acp', name: 'My Codex' },
  ];
  const scroller = await renderLongDocument(
    [
      { paragraph: 30, body: 'Ask <@a:gemini> to check this', author: YOU },
      { paragraph: 58, body: 'Ask <@a:codex-acp> to check that', author: TEAMMATE },
    ],
    WIDE_PANE,
  );
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeInTheDocument();
  const marks = track.element().getBoundingClientRect();
  const pane = scroller.getBoundingClientRect();
  const byline = (name: string) => page.getByText(name, { exact: true });

  await page.elementLocator(scroller).hover({
    position: {
      x: marks.right - 12 - pane.left,
      y: marks.top + marks.height * (30 / 60) - pane.top,
    },
    force: true,
  });
  await expect.element(page.getByText('Ask Gemini CLI to check this')).toBeVisible();
  await expect.element(byline('You')).toBeVisible();
  expect(document.body.textContent).not.toContain(YOU.name);

  const nearLastComment = { x: marks.width / 2, y: marks.height * (57 / 60) };
  await track.hover({ position: nearLastComment });
  await expect.element(page.getByText('Ask Codex to check that')).toBeVisible();
  await expect.element(byline(TEAMMATE.name)).toBeVisible();
  expect(byline('You').elements()).toEqual([]);

  await track.click({ position: nearLastComment });
  expect(getOpenThread()).toBe('thread-58');
});

test('the scrub track at its narrowest keeps its marks off the markers beside it and still opens a comment', async () => {
  await renderLongDocument([2, 30, 58], undefined, 50);
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeInTheDocument();
  const box = track.element().getBoundingClientRect();
  expect(box.width).toBe(6);
  const nearMiddleComment = { x: box.width / 2, y: box.height * (30 / 60) };

  await track.hover({ position: nearMiddleComment });
  await expect.element(page.getByText('Note on paragraph 30')).toBeVisible();
  await Promise.all(
    track
      .element()
      .getAnimations({ subtree: true })
      .map((animation) => animation.finished),
  );

  const intoMarkers: string[] = [];
  for (let y = Math.ceil(box.top); y < box.bottom; y += 1) {
    for (const inset of [1, 2, 3, 4]) {
      const hit = document.elementFromPoint(box.left - inset, y);
      if (hit !== null && track.element().contains(hit)) {
        intoMarkers.push(`${inset}px left of the track at ${Math.round(y - box.top)}px down`);
      }
    }
  }
  expect(intoMarkers).toEqual([]);

  await track.click({ position: nearMiddleComment });
  expect(getOpenThread()).toBe('thread-30');
});

const OVERLAY_SCROLLBAR_REACH = 16;
const RESTING_OVERLAY_SCROLLBAR_REACH = 12;

function railPointsOnScrollbar(scroller: HTMLElement, reach: number): string[] {
  const box = scroller.getBoundingClientRect();
  const covered: string[] = [];
  for (let row = 1; row <= 9; row += 1) {
    const y = box.top + (box.height * row) / 10;
    for (let inset = 1; inset <= reach; inset += 1) {
      const hit = document.elementFromPoint(box.right - inset, y);
      if (
        hit === null ||
        !scroller.contains(hit) ||
        hit.closest('button[data-comment-thread]') !== null
      ) {
        covered.push(`${inset}px from the edge at ${Math.round(y - box.top)}px down`);
      }
    }
  }
  return covered;
}

test('a pointer at the right edge of a long document with comments reaches its scrollbar, not the comment track', async () => {
  const scroller = await renderLongDocument([2, 30, 58], WIDE_PANE);
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeInTheDocument();
  expect(scroller.offsetWidth - scroller.clientWidth).toBe(0);
  const box = scroller.getBoundingClientRect();

  expect(railPointsOnScrollbar(scroller, OVERLAY_SCROLLBAR_REACH)).toEqual([]);

  const nearMiddleComment = track.element().getBoundingClientRect().height * (30 / 60);
  await track.hover({ position: { x: 3, y: nearMiddleComment } });
  await expect.element(page.getByText('Note on paragraph 30')).toBeVisible();
  await page
    .elementLocator(scroller)
    .hover({ position: { x: box.width - 3, y: nearMiddleComment }, force: true });
  await expect.element(page.getByText('Note on paragraph 30')).not.toBeInTheDocument();
});

test('a marker follows its line when what is above it changes height, without a scroll', async () => {
  const scroller = await renderLongDocument([5]);
  const marker = page.getByRole('button', { name: 'Open comment' });
  await expect.element(marker).toBeVisible();
  await afterObserverRecompute();
  const centerOf = () => middleOf(marker.element());
  const before = centerOf();
  const taller = document.createElement('style');
  taller.textContent =
    '[data-editor-pane-id="rail"] .ProseMirror > p:first-child { padding-bottom: 80px; }';
  document.head.append(taller);
  onTestFinished(() => taller.remove());
  await expect
    .poll(centerOf, { message: 'after the text above grew' })
    .toBeGreaterThan(before + 60);

  const panel = document.createElement('section');
  panel.dataset.testid = 'property-panel';
  panel.style.height = '600px';
  onTestFinished(() => panel.remove());
  scroller.prepend(panel);
  await expect.element(page.getByRole('button', { name: '1 comment below' })).toBeVisible();
  expect(scroller.scrollTop).toBe(0);
});

test('a comment marker in a narrow pane stays clear of the text and the resting scrollbar, and the rail goes when the pane is too short for it', async () => {
  const scroller = await renderLongDocument([2, 30, 58]);
  const marker = page.getByRole('button', { name: 'Open comment' });
  await expect.element(marker).toBeVisible();
  const textRight = paragraph(scroller, 2).getBoundingClientRect().right;

  const markerBox = marker.element().getBoundingClientRect();
  expect(markerBox.left).toBeGreaterThanOrEqual(textRight);
  expect(markerBox.right).toBeLessThanOrEqual(
    scroller.getBoundingClientRect().right - RESTING_OVERLAY_SCROLLBAR_REACH,
  );
  expect(railPointsOnScrollbar(scroller, RESTING_OVERLAY_SCROLLBAR_REACH)).toEqual([]);

  const below = page.getByRole('button', { name: /comments? below/ });
  await expect.element(below).toBeVisible();
  const pane = scroller.parentElement;
  if (pane === null) throw new Error('the scroller has no pane');
  pane.style.height = '80px';
  await expect.element(below).not.toBeInTheDocument();
  expect(
    page.getByRole('button', { name: /comments? above|Open comment/ }).elements(),
  ).toHaveLength(0);
});

function markerOf(number: number): HTMLElement | null {
  return document.querySelector<HTMLElement>(`button[data-comment-thread~="thread-${number}"]`);
}

function markerOffset(scroller: HTMLElement, number: number): number {
  const marker = markerOf(number);
  if (marker === null) throw new Error(`the comment on paragraph ${number} has no marker`);
  return (
    marker.getBoundingClientRect().top - paragraph(scroller, number).getBoundingClientRect().top
  );
}

test('a marker moves in the same frame as its line, scrolling changes nothing in the page until a comment enters or leaves, and comments on the last lines add no scroll room', async () => {
  const scroller = await renderLongDocument([8, 59, 60], WIDE_PANE);
  await expect.poll(() => markerOf(8)).not.toBeNull();
  await afterObserverRecompute();
  const resting = markerOffset(scroller, 8);
  const changes: MutationRecord[] = [];
  const observer = new MutationObserver((records) => changes.push(...records));
  onTestFinished(() => observer.disconnect());
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });

  const drift: number[] = [];
  for (let step = 1; step <= 10; step += 1) {
    scroller.scrollTop = step * 10;
    drift.push(Math.abs(markerOffset(scroller, 8) - resting));
    await new Promise(requestAnimationFrame);
  }
  await afterObserverRecompute();

  expect(scroller.scrollTop).toBe(100);
  expect(Math.max(...drift)).toBeLessThan(1);
  expect(changes.map((change) => change.type)).toEqual([]);

  scroller.scrollTop = scroller.scrollHeight;
  await expect.poll(() => markerOf(60)).not.toBeNull();
  expect(markerOf(8)).toBeNull();
  expect(changes.length).toBeGreaterThan(0);

  await afterObserverRecompute();
  scroller.scrollTop = scroller.scrollHeight;
  const text = scroller.querySelector('.ProseMirror');
  if (text === null) throw new Error('the editor is not rendered');
  expect(
    Math.abs(text.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom),
    'the room below the last line',
  ).toBeLessThan(1);
});

test('near either end of the pane a marker stops clear of the jump buttons in the same frame, sharing a count there with the comment beside it', async () => {
  const scroller = await renderLongDocument([2, 20, 21, 58], WIDE_PANE);
  const above = page.getByRole('button', { name: '1 comment above' });
  const below = page.getByRole('button', { name: '1 comment below' });
  const together = page.getByRole('button', { name: '2 comments here' });
  const pane = scroller.getBoundingClientRect();
  const lineAt = (y: number) => {
    scroller.scrollTop += paragraph(scroller, 20).getBoundingClientRect().top - pane.top - y;
  };
  lineAt(pane.height / 2);
  await expect.element(above).toBeVisible();
  await expect.element(below).toBeVisible();
  await expect.poll(() => markerOf(20)).not.toBeNull();
  await afterObserverRecompute();

  lineAt(2);
  expect(requireMarker('thread-20').getBoundingClientRect().top).toBeGreaterThanOrEqual(
    above.element().getBoundingClientRect().bottom,
  );
  lineAt(pane.height - 4);
  expect(requireMarker('thread-20').getBoundingClientRect().bottom).toBeLessThanOrEqual(
    below.element().getBoundingClientRect().top,
  );

  const nearBottom = pane.height - 45;
  lineAt(nearBottom);
  await expect.element(together).toBeVisible();
  lineAt(nearBottom - 60);
  await expect.element(together).not.toBeInTheDocument();
  requireMarker('thread-20');
  requireMarker('thread-21');
  await expect.element(above).toBeVisible();
  await expect.element(below).toBeVisible();
});

test('jump buttons follow a pane that moves with its document: at once into another place in the page, on the next scroll otherwise', async () => {
  const scroller = await renderLongDocument([30]);
  const below = page.getByRole('button', { name: '1 comment below' });
  await expect.element(below).toBeVisible();
  await afterObserverRecompute();
  const fromPaneEdge = () =>
    scroller.getBoundingClientRect().right - below.element().getBoundingClientRect().right;
  const resting = fromPaneEdge();
  const drift = () => Math.abs(fromPaneEdge() - resting);
  const pane = scroller.parentElement;
  const oldParent = pane?.parentElement;
  if (!pane || !oldParent) throw new Error('the scroller has no pane');
  const newParent = document.createElement('div');
  newParent.style.cssText = 'position: fixed; top: 0; left: 20px;';
  document.body.append(newParent);
  try {
    newParent.append(pane);
    expect(scroller.scrollTop).toBe(0);
    expect(drift()).toBeGreaterThan(1);
    await expect.poll(drift, { message: 'after the move alone' }).toBeLessThan(1);

    newParent.style.left = '4px';
    expect(drift()).toBeGreaterThan(1);
    scroller.scrollTop = 10;
    await expect
      .poll(drift, { message: 'after a move nothing reports, and a scroll' })
      .toBeLessThan(1);
  } finally {
    oldParent.append(pane);
    newParent.remove();
  }
});

function middleOf(element: Element): number {
  const box = element.getBoundingClientRect();
  return box.top + box.height / 2;
}

function markersInOrder(): (string | undefined)[] {
  return [...document.querySelectorAll<HTMLElement>('button[data-comment-thread]')].map(
    (marker) => marker.dataset.commentThread,
  );
}

function requireMarker(threadId: string): HTMLElement {
  const marker = document.querySelector<HTMLElement>(`button[data-comment-thread~="${threadId}"]`);
  if (marker === null) throw new Error(`${threadId} has no marker`);
  return marker;
}

test('a property marker stays beside its own row in its own pane, a nested one too, when rows are dragged, reordered or added, and a property with no row shows none', async () => {
  const docId = `properties-${crypto.randomUUID()}`;
  const onProperty = (id: string, key = id, ...path: string[]): CommentThread => ({
    ...noteThread(docId, 1),
    id,
    target: { kind: 'property', key, path },
  });
  vi.mocked(listCommentThreads).mockResolvedValue({
    ok: true,
    value: [
      onProperty('owner', 'team', 'owner'),
      onProperty('collapsed'),
      onProperty('gone'),
      noteThread(docId, 2),
    ],
  });
  const row = (key: string, ...place: string[]) => (
    <div
      data-testid="property-row"
      data-key={key}
      data-property-place={propertyRowPlace(place.length > 0 ? place : [key])}
      style={{ height: 40 }}
    >
      {key}
    </div>
  );
  renderWithI18n(
    <>
      <div style={{ position: 'fixed', top: 400, left: 0 }}>{row('owner', 'team', 'owner')}</div>
      <EditorPane
        source={'Paragraph 1 body.\n\nParagraph 2 body.\n\nParagraph 3 body.\n'}
        docId={docId}
        properties={
          <section data-testid="property-panel">
            <div>
              {row('namesake', 'owner')}
              {row('team')}
              {row('owner', 'team', 'owner')}
              {row('owners')}
            </div>
            <div hidden>{row('collapsed')}</div>
          </section>
        }
        onEditor={() => {}}
      />
    </>,
  );
  const ownerRow = document.querySelector<HTMLElement>(
    '[data-testid="property-panel"] [data-key="owner"]',
  );
  const rows = ownerRow?.parentElement;
  if (!ownerRow || !rows) throw new Error('the properties are not rendered');
  const fromRow = () => middleOf(ownerRow) - middleOf(requireMarker('owner'));
  const drift = () => Math.abs(fromRow());
  await expect.poll(() => markerOf(2)).not.toBeNull();
  await afterObserverRecompute();
  expect(drift()).toBeLessThan(1);
  expect(markersInOrder(), 'only the shown row and the paragraph have markers').toEqual([
    'owner',
    'thread-2',
  ]);
  expect(page.getByRole('button', { name: /comments? (above|below)/ }).elements()).toEqual([]);

  const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
  requireMarker('owner').click();
  expect(scrolled).toHaveBeenCalledOnce();
  expect(scrolled.mock.contexts[0], 'its marker brings the row of its own pane').toBe(ownerRow);
  scrolled.mockRestore();

  ownerRow.style.transform = 'translate3d(0, 13px, 0)';
  window.dispatchEvent(new Event('resize'));
  await afterObserverRecompute();
  expect(Math.abs(fromRow() - 13), 'the marker keeps the place a dragged row left').toBeLessThan(1);
  ownerRow.style.transform = '';

  rows.append(ownerRow);
  await expect.poll(drift, { message: 'after the row moved to the end' }).toBeLessThan(1);

  const added = document.createElement('div');
  added.style.height = '40px';
  rows.prepend(added);
  await expect.poll(drift, { message: 'after a row was added above it' }).toBeLessThan(1);
});

test('a comment in a frozen table header keeps its marker beside its line while the rows scroll, leaves with the table, and lets go of rows that scrolled away', async () => {
  const docId = `table-${crypto.randomUUID()}`;
  const comment = (id: string, quote: string): CommentThread => ({
    ...noteThread(docId, 1),
    id,
    target: { kind: 'text', quote, prefix: null, suffix: null },
  });
  vi.mocked(listCommentThreads).mockResolvedValue({
    ok: true,
    value: [comment('header', 'Station'), comment('body', 'Row 3 cell')],
  });
  const lines = (count: number, text: string) =>
    Array.from({ length: count }, (_, index) => `${text} ${index + 1} cell`);
  const source = [
    ...lines(4, 'Intro'),
    [
      '| one<br>two<br>three<br>four<br>five<br>Station |',
      '| --- |',
      ...lines(30, 'Row').map((cell) => `| ${cell} |`),
    ].join('\n'),
    ...lines(40, 'Outro'),
  ].join('\n\n');
  renderWithI18n(<EditorPane source={source} docId={docId} onEditor={() => {}} />);
  await expect.poll(() => document.querySelector('[data-comment-thread~="header"]')).not.toBeNull();
  const scroller = document.querySelector<HTMLElement>('[data-testid="editor-scroll-container"]');
  const header = scroller?.querySelector('th');
  const table = scroller?.querySelector('table');
  if (!scroller || !header || !table) throw new Error('the table is not rendered');
  await afterObserverRecompute();
  const paneTop = scroller.getBoundingClientRect().top;
  const markerFromHeader = () =>
    requireMarker('header').getBoundingClientRect().top - header.getBoundingClientRect().top;
  const resting = markerFromHeader();
  expect(resting, 'the comment is on the last line of a tall header').toBeGreaterThan(80);
  requireMarker('body');
  const tableTop = table.getBoundingClientRect().top - paneTop;
  const tableHeight = table.getBoundingClientRect().height;
  const travel = tableHeight - header.getBoundingClientRect().height;
  const scrolledTo = async (top: number) => {
    scroller.scrollTop = top;
    await afterObserverRecompute();
  };

  for (const past of [100, 400]) {
    await scrolledTo(tableTop + past);
    expect(Math.abs(header.getBoundingClientRect().top - paneTop)).toBeLessThan(1);
    expect(Math.abs(markerFromHeader() - resting), `${past}px into the rows`).toBeLessThan(2);
  }
  window.dispatchEvent(new Event('resize'));
  await afterObserverRecompute();
  expect(Math.abs(markerFromHeader() - resting), 'measured again while frozen').toBeLessThan(2);
  expect(document.querySelector('[data-comment-thread~="body"]')).toBeNull();
  await expect.element(page.getByRole('button', { name: '1 comment above' })).toBeVisible();

  for (const past of [-40, 0, 15, 30]) {
    await scrolledTo(tableTop + travel + past);
    expect(
      Math.abs(markerFromHeader() - resting),
      `${past}px past the last row's place under the header`,
    ).toBeLessThan(2);
  }

  await scrolledTo(tableTop + tableHeight + 50);
  await expect.element(page.getByRole('button', { name: '2 comments above' })).toBeVisible();
  expect(document.querySelector('[data-comment-thread~="header"]')).toBeNull();
});

test('the margin follows live comments but stays hidden while Timeline covers this page', async () => {
  const docId = crypto.randomUUID();
  const marker = page.getByRole('button', { name: 'Open comment' });
  const first = noteThread(docId, 1);
  vi.mocked(listCommentThreads).mockResolvedValue({ ok: true, value: [first] });
  renderWithI18n(
    <EditorPane
      source={'Paragraph 1 body.\n\nBetween.\n\nParagraph 2 body.'}
      docId={docId}
      onEditor={() => {}}
    />,
  );
  await expect.element(marker).toBeVisible();
  onTestFinished(closeTimelineDiff);
  const show = (documentPath: string, version: string) =>
    act(() =>
      openTimelineDiff({
        documentPath,
        version,
        parentVersion: null,
        laterEdits: 0,
        authorLabel: 'Editor',
        timestamp: first.createdAt,
      }),
    );
  show('other.md', 'a'.repeat(40));
  expect(marker.element()).toBeVisible();
  show(`${docId}.md`, 'b'.repeat(40));
  expect(marker.query()).toBeNull();
  vi.mocked(listCommentThreads).mockResolvedValue({
    ok: true,
    value: [first, noteThread(docId, 2, 'Another note', TEAMMATE)],
  });
  await act(async () => {
    await refreshCommentThreads(currentCommentsScope(docId));
  });
  show(`${docId}.md`, 'c'.repeat(40));
  expect(marker.elements()).toHaveLength(0);
  act(closeTimelineDiff);
  await expect.poll(() => marker.elements()).toHaveLength(2);
});
