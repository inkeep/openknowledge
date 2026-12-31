import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { cleanup } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { ScrollPreservingContainer } from '@/components/EditorActivityPool';
import { MermaidResourceLoadError } from '@/lib/mermaid-renderer';
import { preferMotion } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { startHeadingLanding } from '../heading-landing';
import { startLanding } from '../landing-controller';
import { layOutEveryBlock } from '../lay-out-every-block.test-helper';
import { __resetScrollRestoreCoordination } from '../scroll-restore-coordination';
import { setEditorDocument, setEditorPath } from './doc-context';
import { sharedExtensions } from './shared';

const held = vi.hoisted(() => {
  const diagrams: Record<'asked' | 'loaded', PromiseWithResolvers<void>>[] = [];
  let asks = 0;
  const diagram = (index: number) =>
    (diagrams[index] ??= { asked: Promise.withResolvers(), loaded: Promise.withResolvers() });
  return {
    diagram,
    nextAsked: () => diagram(asks++),
    reset: () => {
      diagrams.length = 0;
      asks = 0;
    },
  };
});
vi.mock('@/lib/mermaid-renderer', async (importOriginal) => {
  const renderer = {
    initialize: () => {},
    render: async (id: string) => ({
      svg: `<svg id="${id}" width="200" height="1200" viewBox="0 0 200 1200"><g><text>Tall</text></g></svg>`,
    }),
  };
  return {
    ...(await importOriginal<typeof import('@/lib/mermaid-renderer')>()),
    loadMermaidInstance: async () => renderer,
    loadMermaid: async () => {
      const { asked, loaded } = held.nextAsked();
      asked.resolve();
      await loaded.promise;
      return renderer;
    },
  };
});

withAppStylesheet();

const DOC = 'notes/field-guide';
const manager = new MarkdownManager({ extensions: coreExtensions });

const paragraphs = (label: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${label} ${index + 1}.`).join('\n\n');

const longDiagram = (label: string) =>
  [
    '```mermaid',
    'stateDiagram-v2',
    ...Array.from({ length: 90 }, (_, index) => `${label}${index} --> ${label}${index + 1}`),
    '```',
  ].join('\n');

const guide = (diagrams: readonly string[], bodyLength = 8) =>
  [
    '# Field guide',
    'First claim[^1].',
    ...diagrams,
    '## Linked heading',
    paragraphs('Body', bodyLength),
    '[^1]: The first definition.',
    'The same claim again[^1].',
    paragraphs('Closing', 30),
  ].join('\n\n');

const ONE_DIAGRAM = guide([longDiagram('Step')]);
const HEADING_FAR_FROM_FOOTNOTE = guide([longDiagram('Step')], 30);
const NO_DIAGRAM = guide([], 30);

let created: PromiseWithResolvers<Editor>;
let shown: Editor;
let restedOnFootnote: boolean[];
let watching: AbortController;

function Guide({ source, editable }: { source: string; editable: boolean }) {
  const editor = useEditor({
    editable,
    extensions: sharedExtensions,
    content: manager.parse(source),
    onCreate: ({ editor: ready }) => {
      setEditorPath(ready, DOC);
      setEditorDocument(ready, new Y.Doc());
      created.resolve(ready);
    },
  });
  return (
    <div style={{ height: 500 }}>
      <ScrollPreservingContainer isActive documentPath={DOC} mode="wysiwyg">
        <div className="tiptap-editor">
          <EditorContent editor={editor} className="tiptap-editor-portal-content" />
        </div>
      </ScrollPreservingContainer>
    </div>
  );
}

beforeEach(async () => {
  created = Promise.withResolvers();
  restedOnFootnote = [];
  watching = new AbortController();
  await page.viewport(900, 600);
});

afterEach(() => {
  watching.abort();
  cleanup();
  held.reset();
  __resetScrollRestoreCoordination();
});

function pane(): HTMLElement {
  const element = page.getByTestId('editor-scroll-container').element();
  if (!(element instanceof HTMLElement)) throw new Error('the page has no document pane');
  return element;
}

function inPane(selector: string): HTMLElement {
  const element = pane().querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`the page has no ${selector}`);
  return element;
}

function definitionInView(): boolean {
  const { top, bottom } = pane().getBoundingClientRect();
  const definition = inPane('#fn-1').getBoundingClientRect().top;
  return Math.round(definition - top) >= 0 && definition < bottom;
}

function twoFrames(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

function restsOnFootnote(expected: boolean): Promise<void> {
  return expect
    .element(page.getByTestId('editor-scroll-container'))
    .toSatisfy(() => restedOnFootnote.at(-1) === expected);
}

async function restsElsewhere(): Promise<void> {
  await restsOnFootnote(false);
  await twoFrames();
}

function backAtTheTop(): Promise<void> {
  return expect.element(page.getByTestId('editor-scroll-container')).toHaveProperty('scrollTop', 0);
}

const references = page.getByRole('link', { name: '[1]', exact: true });

async function openPage(source: string, editable = true): Promise<void> {
  renderWithI18n(<Guide source={source} editable={editable} />);
  shown = await created.promise;
  await expect.element(references.first()).toBeVisible();
  pane().addEventListener('scrollend', () => restedOnFootnote.push(definitionInView()), {
    signal: watching.signal,
  });
}

async function openGuide(source: string, editable = true): Promise<void> {
  await openPage(source, editable);
  await held.diagram(0).asked.promise;
}

async function openFootnote(): Promise<void> {
  await references.first().click();
  await restsOnFootnote(true);
}

function clickReferenceInOneTask(): void {
  references
    .first()
    .element()
    .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

function heightOfDiagrams(): number {
  return [...pane().querySelectorAll('[data-component-type="mermaid"]')].reduce(
    (height, shown) => height + shown.getBoundingClientRect().height,
    0,
  );
}

async function growsPastTheView(change: () => Promise<void>): Promise<void> {
  const height = heightOfDiagrams();
  await change();
  expect(heightOfDiagrams() - height).toBeGreaterThan(pane().clientHeight);
  await twoFrames();
}

async function draw(index: number): Promise<void> {
  await held.diagram(index).asked.promise;
  held.diagram(index).loaded.resolve();
}

async function failToLoad(index: number): Promise<void> {
  await held.diagram(index).asked.promise;
  held
    .diagram(index)
    .loaded.reject(new MermaidResourceLoadError('Diagram layout resource unavailable'));
}

function diagramsSettled(): Promise<void> {
  return expect
    .element(page.elementLocator(inPane('.ProseMirror')))
    .toSatisfy((shown: Element) => shown.querySelector('.mermaid-rendering') === null);
}

function diagramFailsToLoad(): Promise<void> {
  return growsPastTheView(async () => {
    await failToLoad(0);
    await diagramsSettled();
  });
}

test.each([
  {
    change: 'two diagrams above it draw in turn',
    diagrams: ['First', 'Second'],
    settle: async () => {
      await draw(0);
      await expect
        .element(page.getByRole('toolbar', { name: 'Mermaid diagram controls' }))
        .toBeInTheDocument();
      await draw(1);
    },
  },
  {
    change: 'the diagram above it fails to load',
    diagrams: ['Step'],
    settle: () => failToLoad(0),
  },
])(
  'where the browser does not hold the place, an open footnote stays in view when $change',
  async ({ diagrams, settle }) => {
    await preferMotion('reduce');
    await openGuide(guide(diagrams.map(longDiagram)));
    pane().style.overflowAnchor = 'none';
    await openFootnote();
    await growsPastTheView(async () => {
      await settle();
      await diagramsSettled();
    });
    expect(definitionInView()).toBe(true);
  },
);

test('a footnote opened without a pointer while the page still lands on a linked heading stays in view when the diagram above both fails to load', async () => {
  await preferMotion('reduce');
  await openGuide(HEADING_FAR_FROM_FOOTNOTE);
  const { landing } = startHeadingLanding(
    DOC,
    inPane('h2'),
    pane(),
    inPane('.ProseMirror'),
    'deep-link',
  );
  expect(landing).not.toBeNull();
  expect(definitionInView(), 'the heading and the footnote do not share a view').toBe(false);
  clickReferenceInOneTask();
  await restsOnFootnote(true);
  await diagramFailsToLoad();
  expect(definitionInView()).toBe(true);
});

test('following a footnote and its back arrow leaves the keyboard on the page', async () => {
  await preferMotion('reduce');
  await openPage(NO_DIAGRAM);
  await openFootnote();
  expect(document.activeElement).toBe(pane());

  await page.getByText('The first definition.').click();
  expect(document.activeElement).toBe(inPane('.ProseMirror'));
  await userEvent.click(inPane('.footnote-backref'));
  expect(document.activeElement).toBe(pane());
});

test('a viewer who follows a footnote back with Enter keeps the keyboard on its arrow', async () => {
  await preferMotion('reduce');
  await openPage(NO_DIAGRAM, false);
  await openFootnote();
  const arrow = inPane('.footnote-backref');
  arrow.focus();
  expect(document.activeElement).toBe(arrow);

  await userEvent.keyboard('{Enter}');
  await restsElsewhere();
  expect(document.activeElement).toBe(arrow);
});

test('a reader who scrolls away from a footnote is not taken back when the diagram above it changes height', async () => {
  await preferMotion('reduce');
  await openGuide(ONE_DIAGRAM);
  await openFootnote();
  await userEvent.wheel(page.getByTestId('editor-scroll-container'), {
    delta: { y: -pane().scrollHeight },
  });
  await backAtTheTop();
  await diagramFailsToLoad();
  expect(pane().scrollTop).toBe(0);
});

test('a viewer who leaves with the Home key, on the way to a footnote or once there, stays at the top', async () => {
  await openGuide(ONE_DIAGRAM, false);
  const left = new Promise<void>((resolve) => {
    pane().addEventListener('scroll', () => resolve(userEvent.keyboard('{Home}')), { once: true });
  });
  await references.first().click();
  await left;
  await backAtTheTop();

  await preferMotion('reduce');
  await openFootnote();
  await userEvent.keyboard('{Home}');
  await backAtTheTop();
  await diagramFailsToLoad();
  expect(pane().scrollTop).toBe(0);
});

test('a page that has followed an edit elsewhere is not taken back to the footnote when the diagram above it changes height', async () => {
  await preferMotion('reduce');
  await openGuide(ONE_DIAGRAM);
  await openFootnote();
  startLanding({
    documentPath: DOC,
    container: pane(),
    measureTarget: () => ({ top: 0, height: 40 }),
    placement: 'top',
    intent: 'toggle',
    grade: 'exact',
    landedMode: 'wysiwyg',
  }).cancel('superseded');
  expect(pane().scrollTop).toBe(0);
  await diagramFailsToLoad();
  expect(pane().scrollTop).toBe(0);
});

function onlyScrollendTells(afterStart?: (target: Element) => void): void {
  const { scrollIntoView, scrollTo } = Element.prototype;
  const spies = [
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
      this: Element,
      ...args
    ) {
      scrollIntoView.apply(this, args);
      afterStart?.(this);
    }),
    vi.spyOn(Element.prototype, 'scrollTo').mockImplementation(function (
      this: Element,
      ...args: unknown[]
    ) {
      Reflect.apply(scrollTo, this, args);
      afterStart?.(this);
    }),
  ];
  onTestFinished(() => {
    for (const spy of spies) spy.mockRestore();
  });
}

function tellScrollendOnlyAwayFromFootnote(): void {
  const holdOnFootnote = (event: Event) => {
    if (definitionInView()) event.stopImmediatePropagation();
  };
  window.addEventListener('scrollend', holdOnFootnote, true);
  onTestFinished(() => window.removeEventListener('scrollend', holdOnFootnote, true));
}

function addAbove(label: string): void {
  shown.commands.insertContentAt(0, manager.parse(paragraphs(label, 20)).content ?? []);
}

test.each([
  { told: 'by the scroll itself', arrange: () => {} },
  { told: 'by scrollend only', arrange: onlyScrollendTells },
])(
  'told $told, the page rests on a footnote when text is added above it on the way, and again while the page corrects itself',
  async ({ arrange }) => {
    arrange();
    layOutEveryBlock();
    await openPage(NO_DIAGRAM);
    pane().style.overflowAnchor = 'none';
    pane().addEventListener('click', () => addAbove('Added first'), { once: true });
    pane().addEventListener(
      'scrollend',
      () => pane().addEventListener('scroll', () => addAbove('Added next'), { once: true }),
      { once: true, signal: watching.signal },
    );
    await references.first().click();
    await restsOnFootnote(true);
    expect(
      restedOnFootnote.slice(0, 2),
      'the first scroll and the first correction both missed the footnote',
    ).toEqual([false, false]);
  },
);

test.each([
  { does: 'presses Home', leave: () => userEvent.keyboard('{Home}') },
  {
    does: 'clicks the page and is taken elsewhere',
    leave: async () => {
      await userEvent.click(page.getByText('Closing 2.', { exact: true }));
      await twoFrames();
      pane().scrollTo({ top: 0 });
    },
  },
])(
  'told by scrollend only, a viewer who $does before the scroll to a footnote is over stays there',
  async ({ leave }) => {
    onlyScrollendTells();
    await openPage(NO_DIAGRAM, false);
    tellScrollendOnlyAwayFromFootnote();
    await references.first().click();
    await expect
      .element(page.getByTestId('editor-scroll-container'))
      .toSatisfy(() => definitionInView());
    await preferMotion('reduce');
    await leave();
    await backAtTheTop();
    await restsElsewhere();
    expect(pane().scrollTop).toBe(0);
  },
);

test('told by scrollend only, a correction that is cut short is taken up again', async () => {
  await openPage(NO_DIAGRAM);
  const scroller = pane();
  const definition = inPane('#fn-1');
  const stops: number[] = [];
  onlyScrollendTells((target) => {
    if (stops.length === 2 || (target !== definition && target !== scroller)) return;
    scroller.scrollBy({ top: 40, behavior: 'instant' });
    stops.push(scroller.scrollTop);
  });
  await references.first().click();
  await restsOnFootnote(true);
  expect(stops).toHaveLength(2);
  expect(restedOnFootnote.slice(0, 2)).toEqual([false, false]);
});

test('told by scrollend only, a page already at the footnote does not go back to it after a later scroll', async () => {
  onlyScrollendTells();
  await preferMotion('reduce');
  await openPage(NO_DIAGRAM);
  await references.first().click();
  await restsOnFootnote(true);
  await references.last().click();
  pane().scrollTo({ top: pane().scrollHeight });
  await restsElsewhere();
  const { scrollHeight, clientHeight, scrollTop } = pane();
  expect(scrollHeight - clientHeight - scrollTop).toBeLessThan(1);
});

test('a jump follows the same footnote when the editor redraws a longer page on the way', async () => {
  await openPage(NO_DIAGRAM);
  pane().addEventListener(
    'click',
    () =>
      shown.commands.setContent(
        manager.parse(`Claim[^1].\n\n${paragraphs('New', 80)}\n\n[^1]: The first definition.`),
      ),
    { once: true },
  );
  clickReferenceInOneTask();
  await restsOnFootnote(true);
});
