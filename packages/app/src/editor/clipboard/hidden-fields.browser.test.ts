import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorView as SourceView } from '@codemirror/view';
import type { Editor } from '@tiptap/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { sourceModeSetup } from '../source-mode-setup';
import { getEditorContentMarkdownManager } from '../utils/md-singleton';
import { mountClipboardEditor } from './clipboard-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME, OK_INTERNAL_TEXT_MIME } from './comment-scrub';
import { createSourceClipboardExtension } from './source-clipboard';

vi.mock('@/lib/brain-listing', () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));

const SOURCE = '<Steps>\n\nfirst words\n\nlast\n\n</Steps>';

async function openBox(source: string): Promise<{ editor: Editor; box: SourceView }> {
  const editor = await mountClipboardEditor('');
  editor.commands.setContent(getEditorContentMarkdownManager().parse(source));
  const findBox = () => {
    const shown = editor.view.dom.querySelector<HTMLElement>('.raw-mdx-fallback-cm .cm-editor');
    return shown && SourceView.findFromDOM(shown);
  };
  await vi.waitFor(() => expect(findBox()).not.toBeNull(), { timeout: 20_000 });
  const box = findBox();
  if (!box) throw new Error('The source box did not open');
  box.focus();
  return { editor, box };
}

function select(box: SourceView, words: string): void {
  const anchor = box.state.doc.toString().indexOf(words);
  box.dispatch({ selection: { anchor, head: anchor + words.length } });
}

function placeOf(view: SourceView, words: string): { x: number; y: number } {
  const at = view.coordsAtPos(view.state.doc.toString().indexOf(words));
  if (!at) throw new Error(`"${words}" is not drawn`);
  const { left, top } = view.contentDOM.getBoundingClientRect();
  return { x: at.left - left, y: (at.top + at.bottom) / 2 - top };
}

function send(box: SourceView, kind: 'copy' | 'cut' | 'paste', clipboardData: DataTransfer): void {
  box.contentDOM.dispatchEvent(
    new ClipboardEvent(kind, { clipboardData, bubbles: true, cancelable: true }),
  );
}

function sendDrag(
  box: SourceView,
  kind: 'dragstart' | 'dragover' | 'drop',
  dataTransfer: DataTransfer,
  position: number,
): boolean {
  const at = box.coordsAtPos(position);
  if (!at) throw new Error(`Position ${position} is not drawn`);
  return box.contentDOM.dispatchEvent(
    new DragEvent(kind, {
      dataTransfer,
      bubbles: true,
      cancelable: true,
      clientX: at.left,
      clientY: (at.top + at.bottom) / 2,
    }),
  );
}

function take(box: SourceView, how: 'copy' | 'cut' | 'dragstart'): DataTransfer {
  const transfer = new DataTransfer();
  if (how === 'dragstart') sendDrag(box, how, transfer, box.state.selection.main.from);
  else send(box, how, transfer);
  return transfer;
}

describe('the source of a component that OpenKnowledge does not know, in a hidden note', () => {
  const HIDDEN = `%%\n\n${SOURCE}\n\n%%`;

  test.each(['copy', 'cut', 'dragstart'] as const)(
    'uses only the custom text format on %s',
    async (how) => {
      const { box } = await openBox(HIDDEN);
      select(box, 'first words');

      const taken = take(box, how);

      expect([...taken.types]).toEqual([OK_INTERNAL_TEXT_MIME]);
      expect(taken.getData(OK_INTERNAL_TEXT_MIME)).toBe('first words');
    },
  );

  test('can be cut and pasted, and dragged, inside its box', async () => {
    const { editor, box } = await openBox(HIDDEN);
    select(box, 'first ');
    const cut = take(box, 'cut');
    expect(box.state.doc.toString()).toBe(SOURCE.replace('first ', ''));

    select(box, 'last');
    send(box, 'paste', cut);
    expect(box.state.doc.toString()).toBe('<Steps>\n\nwords\n\nfirst \n\n</Steps>');

    select(box, 'words');
    const dragged = take(box, 'dragstart');
    expect(sendDrag(box, 'dragover', dragged, 0), 'the box takes the drop').toBe(false);
    sendDrag(box, 'drop', dragged, box.state.doc.toString().indexOf('first ') + 'first '.length);

    expect(box.state.doc.toString()).toBe('<Steps>\n\n\n\nfirst words\n\n</Steps>');
    expect(editor.state.doc.textContent).toBe(box.state.doc.toString());
  });

  test.each([
    ['a sentence', 'Run here'],
    ['code', '```\nRun here\n```'],
  ])('can be dragged into %s in the Markdown view', async (_place, source) => {
    const { box } = await openBox(HIDDEN);
    const markdownView = new SourceView({
      doc: source,
      extensions: [
        sourceModeSetup,
        markdown({ base: markdownLanguage }),
        createSourceClipboardExtension(),
      ],
      parent: document.body.insertBefore(document.createElement('div'), document.body.firstChild),
    });
    onTestFinished(() => markdownView.destroy());
    select(box, 'first words');

    await userEvent.dragAndDrop(box.contentDOM, markdownView.contentDOM, {
      sourcePosition: placeOf(box, 'words'),
      targetPosition: placeOf(markdownView, 'here'),
      steps: 100,
    });

    expect(markdownView.state.doc.toString()).toBe(source.replace('here', 'first wordshere'));
  });
});

describe('the title of a component in a hidden note', () => {
  async function openTitle(source: string): Promise<{ field: HTMLElement; words: () => string }> {
    const editor = await mountClipboardEditor(source);
    const findField = () =>
      editor.view.dom.querySelector<HTMLElement>('.callout-title[contenteditable]');
    await expect.poll(findField).not.toBeNull();
    const field = findField();
    if (!field) throw new Error('The title is no field');
    field.focus();
    return { field, words: () => field.textContent ?? '' };
  }

  function sendTo(field: HTMLElement, kind: string, clipboardData = new DataTransfer()) {
    const event = new ClipboardEvent(kind, { clipboardData, bubbles: true, cancelable: true });
    field.dispatchEvent(event);
    return { clipboardData, isLeftToBrowser: !event.defaultPrevented };
  }

  const CALLOUT = '<Callout type="note" title="Secret plan">\n\nbody\n\n</Callout>';

  test.each(['copy', 'cut'])(
    'uses only the custom text format on %s, and can be pasted',
    async (kind) => {
      const { field, words } = await openTitle(`%%\n\n${CALLOUT}\n\n%%`);
      document.getSelection()?.selectAllChildren(field);

      const { clipboardData: taken, isLeftToBrowser } = sendTo(field, kind);

      expect(isLeftToBrowser, 'the browser copies nothing of its own').toBe(false);
      expect([...taken.types]).toEqual([OK_INTERNAL_TEXT_MIME]);
      expect(words()).toBe(kind === 'cut' ? '' : 'Secret plan');
      document.getSelection()?.selectAllChildren(field);
      document.getSelection()?.collapseToEnd();
      sendTo(field, 'paste', taken);
      expect(words()).toBe(kind === 'cut' ? 'Secret plan' : 'Secret planSecret plan');
    },
  );

  test('takes nothing of a whole hidden note', async () => {
    const { field, words } = await openTitle(CALLOUT);
    document.getSelection()?.selectAllChildren(field);
    document.getSelection()?.collapseToEnd();
    const clipboard = new DataTransfer();
    clipboard.setData(OK_INTERNAL_CLIPBOARD_MIME, '%%hidden note%%');

    sendTo(field, 'paste', clipboard);

    expect(words()).toBe('Secret plan');
  });

  test('is left to the browser when the note is not hidden', async () => {
    const { field } = await openTitle(CALLOUT);
    document.getSelection()?.selectAllChildren(field);

    expect(sendTo(field, 'copy').isLeftToBrowser).toBe(true);
  });
});

test.each([
  ['takes the words of a piece of a hidden note', OK_INTERNAL_TEXT_MIME, 'OrangeFirstSun'],
  ['takes nothing of a whole hidden note', OK_INTERNAL_CLIPBOARD_MIME, 'Orange'],
])('a field of the app, such as a label or Find, %s', async (_what, format, value) => {
  await mountClipboardEditor('');
  const field = document.body.appendChild(document.createElement('input'));
  onTestFinished(() => field.remove());
  field.value = 'Orange';
  field.focus();
  const clipboardData = new DataTransfer();
  clipboardData.setData(format, 'FirstSun');

  field.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );

  expect(field.value).toBe(value);
});

test('source that is not hidden is copied for other apps', async () => {
  const { box } = await openBox(SOURCE);
  select(box, 'first words');

  expect(take(box, 'copy').getData('text/plain')).toBe('first words');
  expect(take(box, 'dragstart').getData('text/plain')).toBe('first words');
});
