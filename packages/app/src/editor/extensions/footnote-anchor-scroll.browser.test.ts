import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import {
  __resetScrollRestoreCoordination,
  registerLandingScrollOwner,
  scrollSuppressionHolder,
} from '@/editor/scroll-restore-coordination';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { setEditorDocument, setEditorPath } from './doc-context';
import { FootnoteAnchorScroll } from './footnote-anchor-scroll';
import { sharedExtensions } from './shared';

const FILLER = Array.from({ length: 40 }, (_, line) => `Filler ${line}`).join('\n\n');
const manager = new MarkdownManager({ extensions: sharedExtensions });

async function setReducedMotion(value: '' | 'reduce'): Promise<void> {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
}

beforeEach(() => setReducedMotion('reduce'));
afterEach(() => setReducedMotion(''));
afterEach(() => __resetScrollRestoreCoordination());

function mountInPane(markdown: string) {
  const pane = document.createElement('div');
  pane.style.cssText = 'height:300px;overflow:auto';
  document.body.append(pane);
  const editor = new Editor({
    element: pane,
    extensions: sharedExtensions,
    content: manager.parse(markdown),
  });
  onTestFinished(() => {
    editor.destroy();
    pane.remove();
  });
  const isShown = (element: Element) => {
    const { top, bottom } = element.getBoundingClientRect();
    const frame = pane.getBoundingClientRect();
    return bottom > frame.top && top < frame.bottom;
  };
  const find = (selector: string, index = 0) => {
    const element = editor.view.dom.querySelectorAll<HTMLElement>(selector)[index];
    if (!element) throw new Error(`no ${selector} at ${index}`);
    return element;
  };
  return { editor, isShown, find };
}

const CITED_TWICE = `First use[^note].\n\n${FILLER}\n\nSecond use[^note].\n\n${FILLER}\n\n[^note]: The note.\n`;

async function followSecondCitation(page: ReturnType<typeof mountInPane>) {
  await userEvent.click(page.find('.footnote-ref-link', 1));
  await expect.poll(() => page.isShown(page.find('.footnote-def'))).toBe(true);
}

test('the back arrow of a footnote returns to the citation the reader came from', async () => {
  const page = mountInPane(CITED_TWICE);
  await followSecondCitation(page);

  await userEvent.click(page.find('.footnote-backref'));

  await expect.poll(() => page.isShown(page.find('.footnote-ref', 1))).toBe(true);
  expect(page.isShown(page.find('.footnote-ref', 0))).toBe(false);
});

test.each([
  [
    'deleted',
    ({ editor }: ReturnType<typeof mountInPane>) => {
      const citations: number[] = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'footnoteReference') citations.push(pos);
      });
      editor.commands.deleteRange({ from: citations[1], to: citations[1] + 1 });
    },
  ],
  [
    'hidden, as in a tab that is not shown',
    () => {
      const style = document.head.appendChild(document.createElement('style'));
      style.textContent = 'p:nth-last-child(1 of :has(.footnote-ref)) { display: none; }';
      onTestFinished(() => style.remove());
    },
  ],
])(
  'the back arrow returns to the first citation once the followed one is %s',
  async (_state, lose) => {
    const page = mountInPane(CITED_TWICE);
    await followSecondCitation(page);
    lose(page);

    await userEvent.click(page.find('.footnote-backref'));

    await expect.poll(() => page.isShown(page.find('.footnote-ref'))).toBe(true);
  },
);

test('the back arrow of another footnote goes to its own citation', async () => {
  const page = mountInPane(`Other[^other].\n\n${CITED_TWICE}\n[^other]: Another note.\n`);
  await userEvent.click(page.find('.footnote-ref-link', 2));
  await expect.poll(() => page.isShown(page.find('#fn-note'))).toBe(true);

  await userEvent.click(page.find('#fn-other .footnote-backref'));

  await expect.poll(() => page.isShown(page.find('#fnref-other'))).toBe(true);
});

test('the back arrow stays in its own page when another open page has the same label', async () => {
  const otherPage = mountInPane(CITED_TWICE);
  const page = mountInPane(CITED_TWICE);
  page.find('.footnote-def').scrollIntoView({ block: 'center' });
  otherPage.find('.footnote-def').scrollIntoView({ block: 'center' });

  await userEvent.click(page.find('.footnote-backref'));

  await expect.poll(() => page.isShown(page.find('.footnote-ref'))).toBe(true);
  expect(otherPage.isShown(otherPage.find('.footnote-ref'))).toBe(false);
});

test('a footnote number clicked in the open page takes its scrolling over from a scroll that is still settling', () => {
  const host = document.createElement('div');
  host.className = DOCUMENT_SCROLL_HOST_CLASS;
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [...coreExtensions, FootnoteAnchorScroll],
    content: getSharedMarkdownManager().parse('Claim[^1].\n\n[^1]: The note.'),
  });
  const page = new Y.Doc();
  setEditorPath(editor, 'notes');
  setEditorDocument(editor, page);
  onTestFinished(() => {
    editor.destroy();
    page.destroy();
    host.remove();
  });
  const superseded = vi.fn();
  registerLandingScrollOwner('notes', { yieldsToNavigation: true, supersede: superseded });
  const reference = editor.view.dom.querySelector<HTMLElement>('a[href="#fn-1"]');

  (reference ?? expect.unreachable('the page shows its footnote number')).click();

  expect(scrollSuppressionHolder('notes')).toBe('navigation');
  expect(superseded).toHaveBeenCalledOnce();
});
