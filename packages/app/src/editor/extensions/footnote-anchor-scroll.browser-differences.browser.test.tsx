import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { cleanup } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ScrollPreservingContainer } from '@/components/EditorActivityPool';
import { preferMotion } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { __resetScrollRestoreCoordination } from '../scroll-restore-coordination';
import { setEditorPath } from './doc-context';
import { sharedExtensions } from './shared';

withAppStylesheet();

const DOC = 'notes/field-guide';
const manager = new MarkdownManager({ extensions: coreExtensions });

const paragraphs = (label: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${label} ${index + 1}.`).join('\n\n');

const GUIDE = [
  'First claim[^1].',
  paragraphs('Body', 30),
  '[^1]: The first definition.',
  'The same claim again[^1].',
  paragraphs('Closing', 30),
].join('\n\n');

let editor: Editor;

function Guide({ editable }: { editable: boolean }) {
  const shown = useEditor({
    editable,
    extensions: sharedExtensions,
    content: manager.parse(GUIDE),
    onCreate: ({ editor: created }) => {
      setEditorPath(created, DOC);
      editor = created;
    },
  });
  return (
    <div style={{ height: 500 }}>
      <ScrollPreservingContainer isActive documentPath={DOC} mode="wysiwyg">
        <div className="tiptap-editor">
          <EditorContent editor={shown} className="tiptap-editor-portal-content" />
        </div>
      </ScrollPreservingContainer>
    </div>
  );
}

let restedOnFootnote: boolean[];

beforeEach(async () => {
  restedOnFootnote = [];
  await page.viewport(900, 600);
});

afterEach(() => {
  cleanup();
  __resetScrollRestoreCoordination();
});

function pane(): HTMLElement {
  const element = page.getByTestId('editor-scroll-container').element();
  if (!(element instanceof HTMLElement)) throw new Error('the page has no document pane');
  return element;
}

function definitionInView(): boolean {
  const definition = pane().querySelector('#fn-1');
  if (definition === null) throw new Error('the page has no footnote');
  const { top, bottom } = pane().getBoundingClientRect();
  const definitionTop = definition.getBoundingClientRect().top;
  return Math.round(definitionTop - top) >= 0 && definitionTop < bottom;
}

const references = page.getByRole('link', { name: '[1]', exact: true });

function restsOnFootnote(expected: boolean): Promise<void> {
  return expect
    .element(page.getByTestId('editor-scroll-container'))
    .toSatisfy(() => restedOnFootnote.at(-1) === expected);
}

async function restsElsewhere(): Promise<void> {
  await restsOnFootnote(false);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

async function openGuide(editable = true): Promise<void> {
  renderWithI18n(<Guide editable={editable} />);
  await expect.element(references.first()).toBeVisible();
  pane().addEventListener('scrollend', () => restedOnFootnote.push(definitionInView()));
}

function onlyScrollendTells(): void {
  const { scrollIntoView, scrollTo } = Element.prototype;
  const spies = [
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
      this: Element,
      ...args
    ) {
      scrollIntoView.apply(this, args);
    }),
    vi.spyOn(Element.prototype, 'scrollTo').mockImplementation(function (
      this: Element,
      ...args: unknown[]
    ) {
      Reflect.apply(scrollTo, this, args);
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
  editor.commands.insertContentAt(0, manager.parse(paragraphs(label, 20)).content ?? []);
}

test.each([
  { told: 'by the scroll itself', arrange: () => {} },
  { told: 'by scrollend only', arrange: onlyScrollendTells },
])(
  'told $told, the page rests on a footnote when text is added above it on the way, and again while the page corrects itself',
  async ({ arrange }) => {
    arrange();
    await openGuide();
    pane().style.overflowAnchor = 'none';
    pane().addEventListener('click', () => addAbove('Added first'), { once: true });
    pane().addEventListener(
      'scrollend',
      () => pane().addEventListener('scroll', () => addAbove('Added next'), { once: true }),
      { once: true },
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
      pane().scrollTo({ top: 0 });
    },
  },
])(
  'told by scrollend only, a viewer who $does before the scroll to a footnote is over stays there',
  async ({ leave }) => {
    onlyScrollendTells();
    await openGuide(false);
    tellScrollendOnlyAwayFromFootnote();
    await references.first().click();
    await expect
      .element(page.getByTestId('editor-scroll-container'))
      .toSatisfy(() => definitionInView());
    await preferMotion('reduce');
    await leave();
    await restsElsewhere();
    expect(pane().scrollTop).toBe(0);
  },
);

test('told by scrollend only, a correction that is cut short is taken up again', async () => {
  onlyScrollendTells();
  await openGuide();
  const stops: number[] = [];
  pane().addEventListener('scroll', () => {
    const { scrollTop } = pane();
    if (stops.length === 2 || scrollTop < (stops.at(-1) ?? 0) + 40) return;
    stops.push(scrollTop);
    pane().scrollTo({ top: scrollTop + 1, behavior: 'instant' });
  });
  await references.first().click();
  await restsOnFootnote(true);
  expect(stops).toHaveLength(2);
});

test('told by scrollend only, a page already at the footnote does not go back to it after a later scroll', async () => {
  onlyScrollendTells();
  await preferMotion('reduce');
  await openGuide();
  await references.first().click();
  await restsOnFootnote(true);
  await references.last().click();
  pane().scrollTo({ top: pane().scrollHeight });
  await restsElsewhere();
  const { scrollHeight, clientHeight, scrollTop } = pane();
  expect(scrollHeight - clientHeight - scrollTop).toBeLessThan(1);
});
