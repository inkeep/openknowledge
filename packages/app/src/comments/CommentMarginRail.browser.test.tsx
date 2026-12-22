import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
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
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentMarginRail } from './CommentMarginRail';
import { setCommentsAvailable } from './provider';
import { emitOpenThread, getOpenThread } from './thread-bus';
import { type CommentsResult, listCommentThreads } from './v1-client';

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

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3302');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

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
  dir,
  width = 380,
  rightMargin,
  clipped = false,
  properties,
  onEditor,
}: {
  source: string;
  docId: string;
  dir: 'ltr' | 'rtl';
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
      dir={dir}
      lang={dir === 'rtl' ? 'ar' : 'en'}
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
          {editor && <CommentMarginRail editor={editor} docId={docId} documentPath={docId} />}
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

async function emulatePointer(pointer: 'fine' | 'coarse'): Promise<void> {
  if (pointer === 'fine') return;
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(width < 40rem) and (pointer: coarse)').matches).toBe(true);
}

test.each([
  { pointer: 'fine', dir: 'ltr' },
  { pointer: 'fine', dir: 'rtl' },
  { pointer: 'coarse', dir: 'ltr' },
  { pointer: 'coarse', dir: 'rtl' },
] as const)(
  'a comment marker on an image leaves every control of the selected image chrome clickable in a narrow $dir pane with a $pointer pointer',
  async ({ pointer, dir }) => {
    await emulatePointer(pointer);
    const docId = `narrow-${crypto.randomUUID()}`;
    const thread: CommentThread = {
      brainId: BRAIN_ID,
      id: 'image-thread',
      documentId: docId,
      target: { kind: 'text', quote: 'Architecture diagram', prefix: null, suffix: null },
      visibility: 'shared',
      createdBy: { id: 'comment-author', name: '', image: null, email: '' },
      actor: null,
      status: 'open',
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
      path: null,
      passage: null,
      messages: [],
    };
    const listed = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    vi.mocked(listCommentThreads).mockReturnValue(listed.promise);
    let editor: Editor | undefined;
    renderWithI18n(
      <EditorPane
        source={'Intro.\n\n<img src="diagram.png" alt="Architecture diagram" />\n\nAfter.\n'}
        docId={docId}
        dir={dir}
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
    await act(async () => listed.resolve({ ok: true, value: [thread] }));

    const marker = page.getByRole('button', { name: 'Open comment' });
    await expect.element(marker).toBeVisible();
    const chrome = document.querySelector<HTMLElement>(SELECTED_CHROME);
    if (chrome === null) throw new Error('the selected image shows no chrome');
    const markerBox = marker.element().getBoundingClientRect();
    const chromeBox = chrome.getBoundingClientRect();
    expect(markerBox.top < chromeBox.bottom && markerBox.bottom > chromeBox.top).toBe(true);
    expect(chrome.querySelectorAll('button, a').length).toBeGreaterThan(0);
    expect(coveredControls(chrome)).toEqual([]);
  },
);

function noteThread(
  docId: string,
  paragraph: number,
  body = `Note on paragraph ${paragraph}`,
): CommentThread {
  const threadId = `thread-${paragraph}`;
  return {
    brainId: BRAIN_ID,
    id: threadId,
    documentId: docId,
    target: { kind: 'text', quote: `Paragraph ${paragraph} body`, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'comment-author', name: '', image: null, email: '' },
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
        createdBy: { id: 'comment-author', name: 'Jane Doe', image: null, email: '' },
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
  paragraphs: readonly (number | { readonly paragraph: number; readonly body: string })[],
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
        : noteThread(docId, note.paragraph, note.body),
    ),
  });
  let editor: Editor | undefined;
  renderWithI18n(
    <EditorPane
      source={source}
      docId={docId}
      dir="ltr"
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

test('comments that share a line become one count that steps through them', async () => {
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
  renderWithI18n(
    <EditorPane
      source={'Paragraph 1 body.\n\nParagraph 2 body.\n\nParagraph 3 body.\n'}
      docId={docId}
      dir="ltr"
      onEditor={() => {}}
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
});

test('a long document counts what is off screen and jumps to the nearest comment below', async () => {
  const scroller = await renderLongDocument([2, 40, 45, 58]);

  const below = page.getByRole('button', { name: '3 comments below' });
  await expect.element(below).toBeVisible();
  expect(scroller.scrollTop).toBe(0);

  await below.click();

  expect(getOpenThread()).toBe('thread-40');
  await expect.poll(() => scroller.scrollTop).toBeGreaterThan(0);
  await expect.element(page.getByRole('button', { name: /comments? above/ })).toBeVisible();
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

test('the scrub track stays inside the pane when the pane shrinks around a scroller that keeps its height', async () => {
  const scroller = await renderLongDocument([2, 30, 58], WIDE_PANE, undefined, true);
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
});

test('the scrub track follows the scroller into a new pane after the old one leaves the page layout', async () => {
  const scroller = await renderLongDocument([2, 30, 58], WIDE_PANE, undefined, true);
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeVisible();
  const oldPane = scroller.parentElement;
  if (oldPane === null) throw new Error('the scroller has no pane');
  await afterObserverRecompute();
  const newPane = document.createElement('div');
  newPane.style.cssText = `position: fixed; top: 40px; left: 0; width: ${WIDE_PANE}px; height: 400px; overflow: clip;`;
  document.body.append(newPane);
  onTestFinished(() => {
    oldPane.prepend(scroller);
    oldPane.style.display = '';
    newPane.remove();
  });

  newPane.append(scroller);
  oldPane.style.display = 'none';

  await expect
    .poll(() => {
      const box = track.element().getBoundingClientRect();
      const paneBox = newPane.getBoundingClientRect();
      return box.top >= paneBox.top && box.bottom <= paneBox.bottom && box.height > 300;
    })
    .toBe(true);
});

test('in a pane that clips its scroller, the jump to the next comment below brings it into the visible part', async () => {
  const commented = [2, 6, 7, 8, 9, 10, 11, 12, 13, 14];
  const scroller = await renderLongDocument(commented, WIDE_PANE, undefined, true);
  const pane = scroller.parentElement;
  if (pane === null) throw new Error('the scroller has no pane');
  pane.style.height = '300px';
  const below = page.getByRole('button', { name: /comments? below/ });
  await expect.element(below).toBeVisible();
  const paneBottom = pane.getBoundingClientRect().bottom;
  const number = commented.find(
    (n) => paragraph(scroller, n).getBoundingClientRect().top > paneBottom,
  );
  if (number === undefined) throw new Error('no commented paragraph starts below the pane');
  expect(paragraph(scroller, number).getBoundingClientRect().bottom).toBeLessThan(
    scroller.getBoundingClientRect().bottom - 220,
  );

  await below.click();

  expect(getOpenThread()).toBe(`thread-${number}`);
  await expect
    .poll(() => paragraph(scroller, number).getBoundingClientRect().bottom)
    .toBeLessThanOrEqual(pane.getBoundingClientRect().bottom);
});

test('a pane too short for both jump buttons and a marker shows no comment rail', async () => {
  const scroller = await renderLongDocument([2, 30, 58]);
  const below = page.getByRole('button', { name: /comments? below/ });
  await expect.element(below).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Open comment' })).toBeVisible();
  const pane = scroller.parentElement;
  if (pane === null) throw new Error('the scroller has no pane');

  pane.style.height = '80px';

  await expect.element(below).not.toBeInTheDocument();
  expect(
    page.getByRole('button', { name: /comments? above|Open comment/ }).elements(),
  ).toHaveLength(0);
});

test('the scrub track previews the nearest comment and opens it on release', async () => {
  await renderLongDocument([2, 30, 58], WIDE_PANE);
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeInTheDocument();
  const { height, width } = track.element().getBoundingClientRect();
  const nearLastComment = { x: width / 2, y: height * (58 / 60) };

  await track.hover({ position: nearLastComment });
  await expect.element(page.getByText('Note on paragraph 58')).toBeVisible();

  await track.click({ position: nearLastComment });
  expect(getOpenThread()).toBe('thread-58');
});

test('in a local brain, the preview names a mentioned agent alone, as the thread does', async () => {
  await renderLongDocument(
    [{ paragraph: 30, body: 'Ask <@a:codex-acp> to check this' }],
    WIDE_PANE,
  );
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeInTheDocument();
  const { height, width } = track.element().getBoundingClientRect();

  await track.hover({ position: { x: width / 2, y: height * (30 / 60) } });

  await expect.element(page.getByText('Ask Codex to check this')).toBeVisible();
  expect(document.body.textContent).not.toContain("Jane Doe's Codex");
});

test('the preview of a comment you wrote reads You, as your thread does', async () => {
  viewer.principal = { id: 'comment-author' };
  await renderLongDocument([30], WIDE_PANE);
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeInTheDocument();
  const { height, width } = track.element().getBoundingClientRect();

  await track.hover({ position: { x: width / 2, y: height * (30 / 60) } });

  await expect.element(page.getByText('Note on paragraph 30')).toBeVisible();
  await expect.element(page.getByText('You', { exact: true })).toBeVisible();
  expect(document.body.textContent).not.toContain('Jane Doe');
});

test("the preview of a teammate's comment keeps the teammate's name", async () => {
  viewer.principal = { id: 'someone-else' };
  await renderLongDocument([30], WIDE_PANE);
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeInTheDocument();
  const { height, width } = track.element().getBoundingClientRect();

  await track.hover({ position: { x: width / 2, y: height * (30 / 60) } });

  await expect.element(page.getByText('Note on paragraph 30')).toBeVisible();
  await expect.element(page.getByText('Jane Doe', { exact: true })).toBeVisible();
  expect(page.getByText('You', { exact: true }).elements()).toHaveLength(0);
});

test('the preview names your registered agent as your thread does', async () => {
  viewer.principal = { id: 'comment-author' };
  viewer.agents = [{ id: 'gemini', name: 'Gemini CLI' }];
  await renderLongDocument([{ paragraph: 30, body: 'Ask <@a:gemini> to check this' }], WIDE_PANE);
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeInTheDocument();
  const { height, width } = track.element().getBoundingClientRect();

  await track.hover({ position: { x: width / 2, y: height * (30 / 60) } });

  await expect.element(page.getByText('Ask Gemini CLI to check this')).toBeVisible();
});

test('the scrub track picks up a pointer a few pixels in from its marks', async () => {
  const scroller = await renderLongDocument([2, 30, 58], WIDE_PANE);
  const track = page.getByTestId('comment-scrub-track');
  await expect.element(track).toBeInTheDocument();
  const marks = track.element().getBoundingClientRect();
  const pane = scroller.getBoundingClientRect();

  await page.elementLocator(scroller).hover({
    position: {
      x: marks.right - 12 - pane.left,
      y: marks.top + marks.height * (30 / 60) - pane.top,
    },
    force: true,
  });

  await expect.element(page.getByText('Note on paragraph 30')).toBeVisible();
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

test('a marker follows its line when the content above it changes height', async () => {
  await renderLongDocument([5]);
  const marker = page.getByRole('button', { name: 'Open comment' });
  await expect.element(marker).toBeVisible();
  const centerOf = () => {
    const box = marker.element().getBoundingClientRect();
    return box.top + box.height / 2;
  };
  const before = centerOf();
  const taller = document.createElement('style');
  taller.textContent =
    '[data-editor-pane-id="rail"] .ProseMirror > p:first-child { padding-bottom: 80px; }';
  document.head.append(taller);
  onTestFinished(() => taller.remove());

  await expect.poll(centerOf).toBeGreaterThan(before + 60);
});

test('a comment marker in a narrow pane stays clear of the text and the resting scrollbar', async () => {
  const scroller = await renderLongDocument([2, 30, 58]);
  const marker = page.getByRole('button', { name: 'Open comment' });
  await expect.element(marker).toBeVisible();
  const paragraph = [...scroller.querySelectorAll('p')].find((element) =>
    element.textContent?.startsWith('Paragraph 2 '),
  );
  if (paragraph === undefined) throw new Error('paragraph 2 is not rendered');
  const textRight = paragraph.getBoundingClientRect().right;
  expect(scroller.getBoundingClientRect().right - textRight).toBe(40);

  const markerBox = marker.element().getBoundingClientRect();
  expect(markerBox.left).toBeGreaterThanOrEqual(textRight);
  expect(markerBox.right).toBeLessThanOrEqual(
    scroller.getBoundingClientRect().right - RESTING_OVERLAY_SCROLLBAR_REACH,
  );
  expect(railPointsOnScrollbar(scroller, RESTING_OVERLAY_SCROLLBAR_REACH)).toEqual([]);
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

test.each([
  { pane: 'narrow', width: undefined },
  { pane: 'wide', width: WIDE_PANE },
])(
  'in a $pane pane, a marker moves in the same frame as its line and scrolling changes nothing in the page until a comment enters or leaves',
  async ({ width }) => {
    const scroller = await renderLongDocument([8, 58], width);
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
      await afterObserverRecompute();
    }

    expect(scroller.scrollTop).toBe(100);
    expect(Math.max(...drift)).toBeLessThan(1);
    expect(changes.map((change) => change.type)).toEqual([]);

    scroller.scrollTop = scroller.scrollHeight;
    await expect.poll(() => markerOf(58)).not.toBeNull();
    expect(markerOf(8)).toBeNull();
    expect(changes.length).toBeGreaterThan(0);
  },
);

test('a marker scrolled toward either end of the pane stops clear of the jump buttons in the same frame', async () => {
  const scroller = await renderLongDocument([2, 20, 58]);
  const above = page.getByRole('button', { name: '1 comment above' });
  const below = page.getByRole('button', { name: '1 comment below' });
  const pane = scroller.getBoundingClientRect();
  const lineAt = (y: number) => {
    scroller.scrollTop += paragraph(scroller, 20).getBoundingClientRect().top - pane.top - y;
  };
  lineAt(pane.height / 2);
  await expect.element(above).toBeVisible();
  await expect.element(below).toBeVisible();
  await expect.poll(() => markerOf(20)).not.toBeNull();
  await afterObserverRecompute();
  const markerBox = () => {
    const marker = markerOf(20);
    if (marker === null) throw new Error('the comment on paragraph 20 has no marker');
    return marker.getBoundingClientRect();
  };

  lineAt(2);
  expect(markerBox().top).toBeGreaterThanOrEqual(above.element().getBoundingClientRect().bottom);

  lineAt(pane.height - 4);
  expect(markerBox().bottom).toBeLessThanOrEqual(below.element().getBoundingClientRect().top);
});

test('comments on the last lines add no scroll room below the document', async () => {
  const commented = await renderLongDocument([59, 60]);
  await expect.element(page.getByRole('button', { name: '2 comments below' })).toBeVisible();
  const editorBottom = () => {
    const body = commented.querySelector('.ProseMirror');
    if (body === null) throw new Error('the editor is not rendered');
    return body.getBoundingClientRect().bottom;
  };

  commented.scrollTop = commented.scrollHeight;
  await expect.poll(() => markerOf(60)).not.toBeNull();
  await afterObserverRecompute();
  commented.scrollTop = commented.scrollHeight;

  expect(Math.abs(editorBottom() - commented.getBoundingClientRect().bottom)).toBeLessThan(1);
});

test('comments that share a count beside a jump button separate as they scroll away from it', async () => {
  const scroller = await renderLongDocument([2, 20, 21, 58], WIDE_PANE);
  const pane = scroller.getBoundingClientRect();
  const nearBottom = pane.height - 45;
  const lineAt = (y: number) => {
    scroller.scrollTop += paragraph(scroller, 20).getBoundingClientRect().top - pane.top - y;
  };
  lineAt(pane.height / 2);
  await expect.poll(() => markerOf(20)).not.toBeNull();
  await afterObserverRecompute();

  lineAt(nearBottom);
  await expect.element(page.getByRole('button', { name: '2 comments here' })).toBeVisible();

  lineAt(nearBottom - 60);
  await expect
    .element(page.getByRole('button', { name: '2 comments here' }))
    .not.toBeInTheDocument();
  expect(markerOf(20)).not.toBeNull();
  expect(markerOf(21)).not.toBeNull();
  await expect.element(page.getByRole('button', { name: '1 comment above' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: '1 comment below' })).toBeVisible();
});

test('jump buttons follow a document moved to another pane of the same size without a scroll', async () => {
  const scroller = await renderLongDocument([30]);
  const below = page.getByRole('button', { name: '1 comment below' });
  await expect.element(below).toBeVisible();
  await afterObserverRecompute();
  const fromPaneEdge = () =>
    scroller.getBoundingClientRect().right - below.element().getBoundingClientRect().right;
  const resting = fromPaneEdge();
  const pane = scroller.parentElement;
  const oldParent = pane?.parentElement;
  if (!pane || !oldParent) throw new Error('the scroller has no pane');
  const newParent = document.createElement('div');
  newParent.style.cssText = 'position: fixed; top: 0; left: 20px;';
  document.body.append(newParent);
  try {
    newParent.append(pane);

    expect(scroller.scrollTop).toBe(0);
    expect(Math.abs(fromPaneEdge() - resting)).toBeGreaterThan(1);
    await expect.poll(() => Math.abs(fromPaneEdge() - resting)).toBeLessThan(1);
  } finally {
    oldParent.append(pane);
    newParent.remove();
  }
});

test('adding the first property of a page updates the count of comments below without a scroll', async () => {
  const scroller = await renderLongDocument([8]);
  await expect.poll(() => markerOf(8)).not.toBeNull();
  await afterObserverRecompute();
  const panel = document.createElement('section');
  panel.dataset.testid = 'property-panel';
  panel.style.height = '600px';
  onTestFinished(() => panel.remove());

  scroller.prepend(panel);

  await expect.element(page.getByRole('button', { name: '1 comment below' })).toBeVisible();
  expect(scroller.scrollTop).toBe(0);
});

test('jump buttons follow a document moved to another pane of the same size on the next scroll', async () => {
  const scroller = await renderLongDocument([30]);
  const below = page.getByRole('button', { name: '1 comment below' });
  await expect.element(below).toBeVisible();
  await afterObserverRecompute();
  const fromPaneEdge = () =>
    scroller.getBoundingClientRect().right - below.element().getBoundingClientRect().right;
  const resting = fromPaneEdge();
  const pane = document.querySelector<HTMLElement>('[data-editor-pane-id="rail"]');
  if (pane === null) throw new Error('the pane is not rendered');
  pane.style.marginInlineStart = '20px';

  scroller.scrollTop = 10;

  await expect.poll(() => Math.abs(fromPaneEdge() - resting)).toBeLessThan(1);
});

function middleOf(element: Element): number {
  const box = element.getBoundingClientRect();
  return box.top + box.height / 2;
}

function requireMarker(threadId: string): HTMLElement {
  const marker = document.querySelector<HTMLElement>(`button[data-comment-thread~="${threadId}"]`);
  if (marker === null) throw new Error(`${threadId} has no marker`);
  return marker;
}

test('a property marker stays beside its row when rows are reordered or added without a scroll', async () => {
  const docId = `properties-${crypto.randomUUID()}`;
  vi.mocked(listCommentThreads).mockResolvedValue({
    ok: true,
    value: [
      { ...noteThread(docId, 1), id: 'owner', target: { kind: 'property', key: 'owner' } },
      noteThread(docId, 2),
    ],
  });
  const row = (key: string) => (
    <div key={key} data-testid="property-row" data-key={key} style={{ height: 40 }}>
      {key}
    </div>
  );
  renderWithI18n(
    <EditorPane
      source={'Paragraph 1 body.\n\nParagraph 2 body.\n\nParagraph 3 body.\n'}
      docId={docId}
      dir="ltr"
      properties={
        <section data-testid="property-panel">
          <div>{['owner', 'status', 'team'].map(row)}</div>
        </section>
      }
      onEditor={() => {}}
    />,
  );
  const ownerRow = document.querySelector('[data-key="owner"]');
  const rows = ownerRow?.parentElement;
  if (!ownerRow || !rows) throw new Error('the properties are not rendered');
  const drift = () => Math.abs(middleOf(requireMarker('owner')) - middleOf(ownerRow));
  await expect.poll(() => markerOf(2)).not.toBeNull();
  await afterObserverRecompute();
  expect(drift()).toBeLessThan(1);

  rows.append(ownerRow);
  await expect.poll(drift).toBeLessThan(1);

  const added = document.createElement('div');
  added.style.height = '40px';
  rows.append(added);
  await expect.poll(drift).toBeLessThan(1);
});

test('a comment in a frozen table header keeps its marker beside the header while the rows scroll, and loses it with the table', async () => {
  const docId = `table-${crypto.randomUUID()}`;
  vi.mocked(listCommentThreads).mockResolvedValue({
    ok: true,
    value: [
      {
        ...noteThread(docId, 1),
        id: 'header',
        target: { kind: 'text', quote: 'Station', prefix: null, suffix: null },
      },
    ],
  });
  const lines = (count: number, text: string) =>
    Array.from({ length: count }, (_, index) => `${text} ${index + 1}`);
  const source = [
    ...lines(4, 'Intro'),
    ['| Station |', '| --- |', ...lines(30, 'Row').map((cell) => `| ${cell} |`)].join('\n'),
    ...lines(40, 'Outro'),
  ].join('\n\n');
  renderWithI18n(<EditorPane source={source} docId={docId} dir="ltr" onEditor={() => {}} />);
  await expect.element(page.getByRole('button', { name: 'Open comment' })).toBeVisible();
  const scroller = document.querySelector<HTMLElement>('[data-testid="editor-scroll-container"]');
  const header = scroller?.querySelector('th');
  const table = scroller?.querySelector('table');
  if (!scroller || !header || !table) throw new Error('the table is not rendered');
  await afterObserverRecompute();
  const paneTop = scroller.getBoundingClientRect().top;
  const markerFromHeader = () => middleOf(requireMarker('header')) - middleOf(header);
  const resting = markerFromHeader();
  const tableTop = table.getBoundingClientRect().top - paneTop;

  for (const past of [100, 200, 300]) {
    scroller.scrollTop = tableTop + past;
    await afterObserverRecompute();
    expect(Math.abs(header.getBoundingClientRect().top - paneTop)).toBeLessThan(1);
    expect(Math.abs(markerFromHeader() - resting)).toBeLessThan(6);
  }
  expect(page.getByRole('button', { name: '1 comment above' }).elements()).toHaveLength(0);

  scroller.scrollTop = tableTop + table.getBoundingClientRect().height + 50;
  await expect.element(page.getByRole('button', { name: '1 comment above' })).toBeVisible();
  expect(document.querySelector('button[data-comment-thread~="header"]')).toBeNull();
});

async function renderTallHeaderTable() {
  const docId = `tall-header-${crypto.randomUUID()}`;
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
  renderWithI18n(<EditorPane source={source} docId={docId} dir="ltr" onEditor={() => {}} />);
  await expect.poll(() => document.querySelector('[data-comment-thread~="header"]')).not.toBeNull();
  const scroller = document.querySelector<HTMLElement>('[data-testid="editor-scroll-container"]');
  const header = scroller?.querySelector('th');
  const table = scroller?.querySelector('table');
  if (!scroller || !header || !table) throw new Error('the table is not rendered');
  await afterObserverRecompute();
  return {
    scroller,
    header,
    tableTop: table.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
    travel: table.getBoundingClientRect().height - header.getBoundingClientRect().height,
  };
}

test('a marker on the last line of a tall frozen header leaves with the header when the table ends', async () => {
  const { scroller, header, tableTop, travel } = await renderTallHeaderTable();
  const markerFromHeader = () =>
    requireMarker('header').getBoundingClientRect().top - header.getBoundingClientRect().top;
  const resting = markerFromHeader();
  expect(resting).toBeGreaterThan(80);

  for (const past of [-40, 0, 15, 30]) {
    scroller.scrollTop = tableTop + travel + past;
    await afterObserverRecompute();
    expect(Math.abs(markerFromHeader() - resting)).toBeLessThan(2);
  }
});

test('measuring again under a frozen header keeps the header marker and drops the marker of a row that scrolled away', async () => {
  const { scroller, header, tableTop } = await renderTallHeaderTable();
  const markerFromHeader = () =>
    requireMarker('header').getBoundingClientRect().top - header.getBoundingClientRect().top;
  const resting = markerFromHeader();
  requireMarker('body');

  scroller.scrollTop = tableTop + 400;
  await afterObserverRecompute();
  window.dispatchEvent(new Event('resize'));
  await afterObserverRecompute();

  expect(Math.abs(markerFromHeader() - resting)).toBeLessThan(2);
  expect(document.querySelector('[data-comment-thread~="body"]')).toBeNull();
  await expect.element(page.getByRole('button', { name: '1 comment above' })).toBeVisible();
});
