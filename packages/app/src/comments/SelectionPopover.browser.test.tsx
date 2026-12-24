import { act, cleanup, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { useRef } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { publishAskComposerHeight } from '@/editor/ask-composer-inset';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { sharedExtensions } from '@/editor/extensions/shared';
import {
  __resetPaneVisibilityStoreForTests,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SelectionPopover } from './SelectionPopover';

const ASK_BAR_PX = 120;
const passage = 'The passage';

afterEach(() => {
  cleanup();
  publishAskComposerHeight(null);
  __resetPaneVisibilityStoreForTests();
});

function rows(count: number): string {
  return `<tr><td>Filler</td></tr>`.repeat(count);
}

function pageWith(content: string) {
  const pane = document.createElement('div');
  pane.className = DOCUMENT_SCROLL_HOST_CLASS;
  Object.assign(pane.style, {
    position: 'fixed',
    inset: '40px auto auto 40px',
    width: '600px',
    height: '420px',
    overflow: 'auto',
  });
  document.body.append(pane);
  const editor = new Editor({ element: pane, extensions: sharedExtensions, content });
  onTestFinished(() => {
    editor.destroy();
    pane.remove();
  });
  let span = { from: 0, to: 0 };
  editor.state.doc.descendants((node, pos) => {
    if (node.text === passage) span = { from: pos, to: pos + passage.length };
  });
  const { node } = editor.view.domAtPos(span.from);
  const text =
    (node instanceof HTMLElement ? node : node.parentElement) ?? expect.unreachable('no text');
  text.scrollIntoView({ block: 'center' });
  return { editor, pane, span, text };
}

function openBox({ editor, span }: Pick<ReturnType<typeof pageWith>, 'editor' | 'span'>) {
  const onEscape = vi.fn();
  const onPressAway = vi.fn();
  function Box() {
    const box = useRef<HTMLDivElement>(null);
    const field = useRef<HTMLTextAreaElement>(null);
    return (
      <SelectionPopover
        editor={editor}
        span={span}
        boxRef={box}
        inputRef={{
          current: {
            focus: () => field.current?.focus(),
            focusEnd: () => {},
            insertEmoji: () => {},
          },
        }}
        onEscape={onEscape}
        onPressAway={onPressAway}
        className="w-80"
        aria-label="Note"
        data-testid="box"
      >
        <textarea ref={field} aria-label="Note text" className="h-16" />
      </SelectionPopover>
    );
  }
  renderWithI18n(<Box />);
  return { onEscape, onPressAway };
}

function boxRect(): DOMRect {
  return page.getByRole('dialog', { name: 'Note' }).element().getBoundingClientRect();
}

async function scrollBy(pane: HTMLElement, distance: number): Promise<void> {
  const scrolled = Promise.withResolvers<Event>();
  pane.addEventListener('scroll', scrolled.resolve, { once: true });
  pane.scrollTop += distance;
  await scrolled.promise;
  await new Promise((painted) =>
    requestAnimationFrame(() => requestAnimationFrame(() => painted(null))),
  );
}

async function openingMotionEnds(): Promise<void> {
  const dialog = page.getByRole('dialog', { name: 'Note' });
  await expect.element(dialog).toBeVisible();
  await Promise.all(
    dialog
      .element()
      .getAnimations()
      .map((motion) => motion.finished),
  );
}

test('the box stays under a pinned table header and above the Ask AI bar as the page scrolls', async () => {
  const tablePage = pageWith(
    `<table><tbody><tr><th>Header</th></tr>${rows(30)}<tr><td>${passage}</td></tr>${rows(30)}</tbody></table>`,
  );
  const { pane, text } = tablePage;
  openBox(tablePage);
  await openingMotionEnds();
  expect(boxRect().top).toBeGreaterThan(text.getBoundingClientRect().top);
  const headerHeight =
    pane.querySelector('tr')?.getBoundingClientRect().height ?? expect.unreachable('no header');
  const visible = pane.getBoundingClientRect();
  const passageTop = text.getBoundingClientRect().top;

  publishAskComposerHeight(ASK_BAR_PX);
  await scrollBy(pane, passageTop - (visible.bottom - ASK_BAR_PX));
  expect(boxRect().bottom).toBeLessThanOrEqual(visible.bottom - ASK_BAR_PX + 0.5);

  await scrollBy(pane, visible.height);
  expect(text.getBoundingClientRect().bottom).toBeLessThan(visible.top);
  expect(boxRect().top).toBeGreaterThanOrEqual(visible.top + headerHeight - 0.5);
  expect(boxRect().bottom).toBeLessThanOrEqual(visible.bottom - ASK_BAR_PX + 0.5);
});

test('the box opens clear of a formatting bar under the selection, and moves up once the bar goes', async () => {
  const shortPage = pageWith(`<p>${passage}</p>`);
  const bar = document.createElement('div');
  bar.dataset.testid = 'bubble-menu-bar';
  Object.assign(bar.style, {
    position: 'fixed',
    left: '40px',
    top: `${shortPage.text.getBoundingClientRect().bottom + 8}px`,
    width: '300px',
    height: '60px',
  });
  document.body.append(bar);
  onTestFinished(() => bar.remove());
  openBox(shortPage);

  await openingMotionEnds();
  expect(boxRect().top).toBeGreaterThanOrEqual(bar.getBoundingClientRect().bottom);

  const barTop = bar.getBoundingClientRect().top;
  bar.style.visibility = 'hidden';
  await waitFor(() => expect(boxRect().top).toBeLessThanOrEqual(barTop + 0.5));
});

test('a press in a suggestion menu outside the box is not a press away from it', async () => {
  const menu = document.createElement('div');
  menu.dataset.suggestionPopup = 'comment-mention';
  menu.innerHTML = '<button type="button">Dana Scully</button>';
  const elsewhere = document.createElement('button');
  elsewhere.textContent = 'Elsewhere';
  Object.assign(menu.style, { position: 'fixed', right: '0', bottom: '0', zIndex: '100' });
  Object.assign(elsewhere.style, { position: 'fixed', right: '0', top: '0' });
  document.body.append(menu, elsewhere);
  onTestFinished(() => {
    menu.remove();
    elsewhere.remove();
  });
  const { onPressAway } = openBox(pageWith(`<p>${passage}</p>`));
  await expect.element(page.getByRole('dialog', { name: 'Note' })).toBeVisible();

  await userEvent.click(page.getByRole('button', { name: 'Dana Scully' }));
  expect(onPressAway).not.toHaveBeenCalled();

  await userEvent.click(page.getByRole('button', { name: 'Elsewhere' }));
  expect(onPressAway).toHaveBeenCalledOnce();
});

test('focus that leaves for the page does not close the box, and focus that falls on the box goes to its text', async () => {
  const shortPage = pageWith(`<p>${passage}</p>`);
  const { text } = shortPage;
  const { onEscape, onPressAway } = openBox(shortPage);
  const field = page.getByRole('textbox', { name: 'Note text' });
  await userEvent.fill(field, 'Half a thought');

  await userEvent.click(text, { button: 'right', position: { x: 1, y: 1 } });
  await expect.element(field).not.toHaveFocus();
  expect(onEscape).not.toHaveBeenCalled();
  expect(onPressAway).not.toHaveBeenCalled();
  await expect.element(field).toHaveValue('Half a thought');

  await userEvent.click(page.getByRole('dialog', { name: 'Note' }), { position: { x: 4, y: 2 } });
  await expect.element(field).toHaveFocus();
});

function showEditorPane(onScreen: boolean): void {
  act(() =>
    paneVisibilityStore.publish({
      editor: { open: onScreen, onScreen },
      agents: null,
      terminal: null,
    }),
  );
}

test('Escape goes to what covers the editor while the box is hidden behind it, and to the box once it shows again', async () => {
  const { onEscape } = openBox(pageWith(`<p>${passage}</p>`));
  const dialog = page.getByRole('dialog', { name: 'Note' });
  await expect.element(dialog).toBeVisible();
  const cover = vi.fn((event: KeyboardEvent) => event.defaultPrevented);
  window.addEventListener('keydown', cover);
  onTestFinished(() => window.removeEventListener('keydown', cover));

  showEditorPane(false);
  await expect.element(page.getByTestId('box')).not.toBeVisible();
  await userEvent.keyboard('{Escape}');
  expect(onEscape).not.toHaveBeenCalled();
  expect(cover).toHaveReturnedWith(false);

  showEditorPane(true);
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard('{Escape}');
  expect(onEscape).toHaveBeenCalledOnce();
});
