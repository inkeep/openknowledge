import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import type { Content, JSONContent } from '@tiptap/core';
import { Editor } from '@tiptap/core';
import { NodeSelection, type Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { fileEntryPathIconToSvgString } from '@/components/file-entry-icon';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { ComposerMentionInput, type ComposerMentionInputHandle } from './ComposerMentionInput';
import {
  dispatchClipboardEvent,
  mountClipboardEditor,
} from './clipboard/clipboard-editor.test-helper';
import { isLastCopiedMarkdown } from './clipboard/own-clipboard-text';
import {
  composerMentionExtensions,
  composerMentionSuggestionKey,
  isComposerEmpty,
  serializeComposerContent,
} from './composer-mention/composer-mention';

withAppStylesheet();

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

function listPages(...pages: { documentPath: string; title: string }[]): void {
  __resetDocumentListInflightForTests();
  listBrainEntries.mockResolvedValue(
    listingOf(
      pages.map(({ documentPath, title }) => ({
        kind: 'document',
        documentPath,
        title,
        docExt: '.md',
        size: 1,
        modified: '2026-01-01T00:00:00.000Z',
      })),
    ),
  );
}

function makeEditor(content?: Content) {
  return new Editor({ extensions: composerMentionExtensions(), content });
}

function paragraph(...inline: Content[]) {
  return { type: 'doc', content: [{ type: 'paragraph', content: inline }] } as Content;
}

function mentionNode(path: string, label = path): Content {
  return { type: 'composerMention', attrs: { path, label } };
}

function getComposerEditor(box: HTMLElement): Editor {
  return (box as unknown as { editor: Editor }).editor;
}

async function waitForSelectableItem(editor: Editor): Promise<void> {
  await expect.poll(() => editor.view.dom.hasAttribute('aria-activedescendant')).toBe(true);
}

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
  __resetDocumentListInflightForTests();
});

describe('serializeComposerContent / isComposerEmpty', () => {
  test('an empty editor is empty and serializes to nothing', () => {
    const editor = makeEditor();
    try {
      expect(isComposerEmpty(editor)).toBe(true);
      expect(serializeComposerContent(editor)).toEqual({
        instruction: '',
        mentions: [],
        attachments: [],
      });
    } finally {
      editor.destroy();
    }
  });

  test('a chip serializes inline as @path and rides the mentions list', () => {
    const editor = makeEditor(
      paragraph({ type: 'text', text: 'summarize ' }, mentionNode('notes.md', 'Notes'), {
        type: 'text',
        text: ' please',
      }),
    );
    try {
      const { instruction, mentions } = serializeComposerContent(editor);
      expect(instruction).toBe('summarize @notes.md please');
      expect(mentions).toEqual(['notes.md']);
      expect(isComposerEmpty(editor)).toBe(false);
    } finally {
      editor.destroy();
    }
  });

  test('mentions keep the order they were first made in, each once', () => {
    const editor = makeEditor(
      paragraph(
        mentionNode('specs/b.md'),
        { type: 'text', text: ' vs ' },
        mentionNode('specs/a.md'),
        { type: 'text', text: ' vs ' },
        mentionNode('specs/b.md'),
      ),
    );
    try {
      const { instruction, mentions } = serializeComposerContent(editor);
      expect(instruction).toBe('@specs/b.md vs @specs/a.md vs @specs/b.md');
      expect(mentions).toEqual(['specs/b.md', 'specs/a.md']);
    } finally {
      editor.destroy();
    }
  });

  test('a picked command pill serializes to /name and counts as content on EVERY surface', () => {
    const editor = makeEditor(
      paragraph(
        { type: 'composerCommand', attrs: { name: 'review', description: '', hint: '' } },
        { type: 'text', text: ' the diff' },
      ),
    );
    try {
      expect(serializeComposerContent(editor)).toEqual({
        instruction: '/review the diff',
        mentions: [],
        attachments: [],
      });
      expect(isComposerEmpty(editor)).toBe(false);
    } finally {
      editor.destroy();
    }
  });
});

describe('ComposerMentionInput (component)', () => {
  test('Enter submits once, including when held, and Shift+Enter does not', () => {
    const onSubmit = vi.fn(() => {});
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={onSubmit}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Ask AI' });

    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(0);

    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.keyDown(box, { key: 'Enter', repeat: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  test('focusEnd places the caret at the end of the draft', () => {
    const ref = createRef<ComposerMentionInputHandle>();
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ref={ref}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
        initialDoc={paragraph({ type: 'text', text: 'draft text' }) as JSONContent}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Ask AI' });
    const editor = getComposerEditor(box);
    ref.current?.focusEnd();
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
  });

  test('appendText fills an empty field, mapping newlines to paragraphs', () => {
    const ref = createRef<ComposerMentionInputHandle>();
    const onEmptyChange = vi.fn((_isEmpty: boolean) => {});
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ref={ref}
        ariaLabel="Message Claude"
        onEmptyChange={onEmptyChange}
        onSubmit={() => {}}
      />,
    );
    ref.current?.appendText('line one\nline two');
    expect(ref.current?.getContent().instruction).toBe('line one\nline two');
    expect(onEmptyChange).toHaveBeenLastCalledWith(false);
  });

  test('appendText joins after existing content with a blank line, chips intact', () => {
    const ref = createRef<ComposerMentionInputHandle>();
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ref={ref}
        ariaLabel="Message Claude"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
        initialDoc={
          paragraph(
            { type: 'text', text: 'look at ' },
            mentionNode('notes.md', 'Notes'),
          ) as JSONContent
        }
      />,
    );
    ref.current?.appendText('rescued queue text');
    const { instruction, mentions } = ref.current?.getContent() ?? {
      instruction: '',
      mentions: [],
    };
    expect(instruction).toBe('look at @notes.md\n\nrescued queue text');
    expect(mentions).toEqual(['notes.md']);
  });

  test('points the textbox at its description and drops the reference when it is cleared', () => {
    const { rerender } = render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Message Claude"
        ariaDescribedBy="hint-a hint-b"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Message Claude' });
    expect(box.getAttribute('aria-describedby')).toBe('hint-a hint-b');

    rerender(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Message Claude"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(box.hasAttribute('aria-describedby')).toBe(false);

    rerender(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Message Claude"
        ariaDescribedBy="hint-a"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(box.getAttribute('aria-describedby')).toBe('hint-a');
  });

  test('disabled turns off editing but keeps content, placeholder, and the handle', () => {
    const ref = createRef<ComposerMentionInputHandle>();
    const { rerender } = render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ref={ref}
        ariaLabel="Message Claude"
        placeholder="Resuming the chat"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
        disabled
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Message Claude' });
    expect(box.getAttribute('contenteditable')).toBe('false');
    expect(box.getAttribute('aria-disabled')).toBe('true');
    expect(box.querySelector('[data-placeholder="Resuming the chat"]')).not.toBeNull();
    ref.current?.appendText('kept');
    expect(ref.current?.getContent().instruction).toBe('kept');

    rerender(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ref={ref}
        ariaLabel="Message Claude"
        placeholder="Resuming the chat"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(box.getAttribute('contenteditable')).toBe('true');
    expect(box.getAttribute('aria-disabled')).toBeNull();
    expect(ref.current?.getContent().instruction).toBe('kept');
  });

  test('mounting emits no onContentChange — only an edit mirrors into the draft', () => {
    const onContentChange = vi.fn(() => {});
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onContentChange={onContentChange}
        onSubmit={() => {}}
      />,
    );
    expect(onContentChange).not.toHaveBeenCalled();
  });

  test('a placeholder adds the data-placeholder hint while the field is empty', () => {
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Describe"
        placeholder="A wiki"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Describe' });
    expect(box.querySelector('[data-placeholder="A wiki"]')).not.toBeNull();
  });

  test('an inline @-mention chip exposes a leading icon-button that removes the node', async () => {
    const ref = createRef<ComposerMentionInputHandle>();
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ref={ref}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
        initialDoc={paragraph(mentionNode('notes.md', 'Notes')) as JSONContent}
      />,
    );
    const removeBtn = screen.getByRole('button', { name: /Remove Notes/i });
    const chip = removeBtn.closest('[data-composer-mention]');
    expect.assert(chip);
    expect(chip.getAttribute('title')).toBe('Notes');
    const label = screen.getByText('Notes');
    expect(chip.contains(label)).toBe(true);
    expect(chip.querySelectorAll('button')).toHaveLength(1);
    const buttonBox = removeBtn.getBoundingClientRect();
    expect(buttonBox.width).toBeGreaterThan(0);
    expect(buttonBox.right).toBeLessThanOrEqual(label.getBoundingClientRect().left);
    const restIcon = removeBtn.querySelector('.composer-mention-glyph-icon');
    const hoverIcon = removeBtn.querySelector('.composer-mention-glyph-x');
    expect(restIcon?.querySelector('svg')).not.toBeNull();
    expect(hoverIcon?.querySelector('svg')).not.toBeNull();
    expect(restIcon?.textContent).not.toContain('@');
    expect(hoverIcon?.textContent).not.toContain('×');
    const restSvg = restIcon?.querySelector('svg');
    expect(restSvg?.getAttribute('fill')).toBe('currentColor');
    expect(ref.current?.getContent().mentions).toEqual(['notes.md']);

    await userEvent.click(removeBtn);
    expect(ref.current?.getContent().mentions).toEqual([]);
    expect(screen.queryByRole('button', { name: /Remove Notes/i })).toBeNull();
  });

  test('the inline chip resting glyph is the type-aware file-entry icon for the path', () => {
    const ref = createRef<ComposerMentionInputHandle>();
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ref={ref}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
        initialDoc={
          paragraph(
            mentionNode('specs/foo', 'foo'),
            { type: 'text', text: ' ' },
            mentionNode('notes.md', 'Notes'),
            { type: 'text', text: ' ' },
            mentionNode('clips/demo.mp4', 'Demo'),
          ) as JSONContent
        }
      />,
    );
    const normalizeSvg = (markup: string | undefined) => {
      const host = document.createElement('div');
      host.innerHTML = markup ?? '';
      return host.querySelector('svg')?.outerHTML;
    };
    const folderBtn = screen.getByRole('button', { name: /Remove foo from context/i });
    const folderSvg = folderBtn
      .querySelector('.composer-mention-glyph-icon')
      ?.querySelector('svg')?.outerHTML;
    expect(folderSvg).toBeDefined();
    expect(folderSvg).toBe(normalizeSvg(fileEntryPathIconToSvgString('specs/foo')));

    const pageBtn = screen.getByRole('button', { name: /Remove Notes from context/i });
    const pageSvg = pageBtn
      .querySelector('.composer-mention-glyph-icon')
      ?.querySelector('svg')?.outerHTML;
    expect(pageSvg).toBeDefined();
    expect(pageSvg).toBe(normalizeSvg(fileEntryPathIconToSvgString('notes.md')));

    const videoBtn = screen.getByRole('button', { name: /Remove Demo from context/i });
    const videoSvg = videoBtn
      .querySelector('.composer-mention-glyph-icon')
      ?.querySelector('svg')?.outerHTML;
    expect(videoSvg).toBeDefined();
    expect(videoSvg).toBe(normalizeSvg(fileEntryPathIconToSvgString('clips/demo.mp4')));

    expect(folderSvg).not.toBe(pageSvg);
  });
});

describe('ComposerMentionInput — Enter defers to the @-mention popup', () => {
  beforeEach(() => {
    listPages({ documentPath: 'foo.md', title: 'Foo' });
  });

  function isSuggestionActive(editor: Editor): boolean {
    const state = composerMentionSuggestionKey.getState(editor.state) as
      | { active: boolean }
      | undefined;
    return state?.active ?? false;
  }

  test('Enter over an open @-popup with NO selectable item submits — never splits', async () => {
    const onSubmit = vi.fn(() => {});
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={onSubmit}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Ask AI' });
    const editor = getComposerEditor(box);

    editor.commands.insertContent('@zzz');
    expect(isSuggestionActive(editor)).toBe(true);
    await screen.findByText('No matching docs');
    expect(editor.view.dom.hasAttribute('aria-controls')).toBe(false);

    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(editor.state.doc.childCount).toBe(1);
  });

  test('Enter submits nothing from the moment the popup holds a selectable item, and submits again once it closes', async () => {
    const onSubmit = vi.fn(() => {});
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={onSubmit}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Ask AI' });
    const editor = getComposerEditor(box);

    const selectable = new Promise((resolve) =>
      new MutationObserver(resolve).observe(editor.view.dom, {
        attributeFilter: ['aria-controls'],
      }),
    );

    editor.commands.insertContent('@foo');
    expect(isSuggestionActive(editor)).toBe(true);
    await selectable;
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(0);

    editor.commands.clearContent(true);
    expect(isSuggestionActive(editor)).toBe(false);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  test('Escape defers to the open @-popup and does not fire onEscape', () => {
    const onEscape = vi.fn(() => {});
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
        onEscape={onEscape}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Ask AI' });
    const editor = getComposerEditor(box);

    editor.commands.insertContent('@foo');
    expect(isSuggestionActive(editor)).toBe(true);
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(onEscape).toHaveBeenCalledTimes(0);

    editor.commands.clearContent(true);
    expect(isSuggestionActive(editor)).toBe(false);
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});

async function openAskBox(): Promise<HTMLElement> {
  render(
    <ComposerMentionInput
      ariaLabel="Ask"
      attachmentDrop={{ kind: 'host' }}
      onEmptyChange={() => {}}
      onSubmit={() => {}}
    />,
  );
  const box = screen.getByRole('textbox', { name: 'Ask' });
  await userEvent.click(box);
  return box;
}

function clipboardEvent(type: 'copy' | 'cut' | 'paste', flavors: Record<string, string> = {}) {
  const clipboardData = new DataTransfer();
  for (const [flavor, value] of Object.entries(flavors)) clipboardData.setData(flavor, value);
  return new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true });
}

test.each<[string, string, Record<string, string>]>([
  ['text with Windows line ends', '', { 'text/plain': 'one\r\n\r\n\r\n  two' }],
  [
    'formatted text with Shift held',
    '{Shift>}',
    { 'text/plain': 'one\n\n\n  two', 'text/html': '<p>one</p><p>two</p>' },
  ],
  [
    'code from a website',
    '',
    { 'text/plain': 'one\n\n\n  two', 'text/html': '<pre><code>one\n\n\n  two</code></pre>' },
  ],
  [
    'code about a chip',
    '',
    {
      'text/plain': 'one\n\n\n  two',
      'text/html': '<pre><code>one\n\n\n  two &lt;span data-composer-mention="a"&gt;</code></pre>',
    },
  ],
])('a paste of %s keeps its blank lines', async (_what, held, flavors) => {
  const box = await openAskBox();
  if (held) await userEvent.keyboard(held);

  box.dispatchEvent(clipboardEvent('paste', flavors));
  if (held) await userEvent.keyboard('{/Shift}');

  expect(serializeComposerContent(getComposerEditor(box)).instruction).toBe('one\n\n\n  two');
});

test('pasted cells of a table stay apart', async () => {
  const box = await openAskBox();

  box.dispatchEvent(
    clipboardEvent('paste', {
      'text/plain': 'Item\tPrice\nPears\t12.50',
      'text/html':
        '<table><tr><td>Item</td><td>Price</td></tr><tr><td>Pears</td><td>12.50</td></tr></table>',
    }),
  );

  const { instruction } = serializeComposerContent(getComposerEditor(box));
  expect(instruction).toBe('Item\tPrice\nPears\t12.50');
});

test('a line triple-clicked on a website joins the sentence it is pasted into', async () => {
  const box = await openAskBox();
  await userEvent.keyboard('We saw ');

  box.dispatchEvent(
    clipboardEvent('paste', {
      'text/plain': 'red roses\n\n',
      'text/html': '<p>red roses</p><br class="Apple-interchange-newline">',
    }),
  );
  await userEvent.keyboard(' today.');

  const { instruction } = serializeComposerContent(getComposerEditor(box));
  expect(instruction).toBe('We saw red roses today.');
});

test('a word copied in another tab stays in the sentence too, with no page open beside the box', async () => {
  const box = await openAskBox();
  const otherTab = new BroadcastChannel('ok-visual-editor-copy');
  onTestFinished(() => otherTab.close());
  otherTab.postMessage({ kind: 'copied', markdown: '**roster**\n', copiedAt: Date.now() });
  await expect.poll(() => isLastCopiedMarkdown('**roster**\n')).toBe(true);
  await userEvent.keyboard('Find ');

  box.dispatchEvent(clipboardEvent('paste', { 'text/plain': '**roster**\n' }));
  await userEvent.keyboard('.csv');

  const { instruction } = serializeComposerContent(getComposerEditor(box));
  expect(instruction).toBe('Find **roster**.csv');
});

const wordsOnPage =
  (words: string) =>
  ({ doc }: Editor['state']): Selection => {
    const from = doc.textContent.indexOf(words);
    const places: number[] = [];
    doc.descendants((node, pos) => {
      if (node.isText) for (let i = 0; i < node.nodeSize; i++) places.push(pos + i);
    });
    return TextSelection.create(doc, places[from], places[from + words.length - 1] + 1);
  };

const lineWithItsEnd = ({ doc }: Editor['state']): Selection =>
  TextSelection.create(doc, 1, doc.child(0).nodeSize + 1);

const firstBlock = ({ doc }: Editor['state']): Selection => NodeSelection.create(doc, 0);

const lastColumn = ({ doc }: Editor['state']): Selection => {
  const cells: number[] = [];
  doc.descendants(({ type }, pos) => {
    if (type.spec.tableRole === 'cell' || type.spec.tableRole === 'header_cell') cells.push(pos);
  });
  return CellSelection.create(doc, cells[1], cells[3]);
};

test.each<[string, string, (state: Editor['state']) => Selection, string]>([
  ['a bold word', 'Use the file **roster** now.\n', wordsOnPage('roster'), 'Find **roster**.csv'],
  [
    'a plain word and its blanks',
    'Meet Lee at West Gate.\n',
    wordsOnPage(' Lee '),
    'Find  Lee .csv',
  ],
  [
    'a bold word and the blank before it',
    'Bring **two** large bags.\n',
    wordsOnPage(' two'),
    'Find  **two**.csv',
  ],
  [
    'a bold word and the two blanks before it',
    'Bring&#x20;&#x20;**two** bags.\n',
    wordsOnPage('  two'),
    'Find   **two**.csv',
  ],
  [
    'a line with a link and its end',
    'See [the plan](./plan.md).\n\nLast\n',
    lineWithItsEnd,
    'Find See [the plan](./plan.md)..csv',
  ],
  ['a to-do', '- [x] Buy **pears**\n', wordsOnPage('Buy pears'), 'Find - [x] Buy **pears**.csv'],
  ['a picture', '![Bay](./bay.png)\n\nLast\n', firstBlock, 'Find ![Bay](./bay.png).csv'],
  [
    'a block of code, on lines of its own,',
    '```js\nfoo()\n```\n',
    firstBlock,
    'Find ```js\nfoo()\n```\n.csv',
  ],
  [
    'a column with an empty cell at its end',
    '| a | b |\n| - | - |\n| c |   |\n',
    lastColumn,
    'Find b\n.csv',
  ],
])(
  '%s copied from a page stays as it is in the sentence it is pasted into',
  async (_what, source, mark, asked) => {
    const editor = await mountClipboardEditor(source);
    editor.view.dispatch(editor.state.tr.setSelection(mark(editor.state)));
    const copied = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', copied);
    const box = await openAskBox();
    await userEvent.keyboard('Find ');

    box.dispatchEvent(
      clipboardEvent('paste', {
        'text/plain': copied.getData('text/plain'),
        'text/html': copied.getData('text/html'),
      }),
    );
    await userEvent.keyboard('.csv');

    expect(serializeComposerContent(getComposerEditor(box)).instruction).toBe(asked);
  },
);

test('a line moved within the box stays a line of its own', async () => {
  const box = await openAskBox();
  const editor = getComposerEditor(box);
  await userEvent.keyboard('First{Shift>}{Enter}{/Shift}Second{Shift>}{Enter}{/Shift}Third');
  editor.commands.setTextSelection({ from: 1, to: 1 + 'First\n'.length });
  const cut = clipboardEvent('cut');
  box.dispatchEvent(cut);
  editor.commands.setTextSelection(1 + 'Second\n'.length);

  box.dispatchEvent(
    clipboardEvent('paste', {
      'text/plain': cut.clipboardData?.getData('text/plain') ?? '',
      'text/html': cut.clipboardData?.getData('text/html') ?? '',
    }),
  );

  const { instruction } = serializeComposerContent(editor);
  expect(instruction).toBe('Second\nFirst\nThird');
});

test.each<[string, string, Content]>([
  ['mentions', '@notes/plan.md', mentionNode('notes/plan.md')],
  ['commands', '/review', { type: 'composerCommand', attrs: { name: 'review' } }],
])(
  'lines and %s copied out of the box read as they stand in it, and come back as they were',
  async (_what, chip, node) => {
    const box = await openAskBox();
    const editor = getComposerEditor(box);
    editor.commands.insertContent([node, { type: 'text', text: ' first' }] as Content);
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}second');
    box.dispatchEvent(clipboardEvent('paste', { 'text/plain': '\nthird\n\nlast' }));
    const written = editor.getJSON();

    editor.commands.selectAll();
    const copy = clipboardEvent('copy');
    box.dispatchEvent(copy);
    const plain = copy.clipboardData?.getData('text/plain') ?? '';
    expect(plain).toBe(`${chip} first\nsecond\nthird\n\nlast`);

    const html = copy.clipboardData?.getData('text/html') ?? '';
    editor.commands.clearContent();
    box.dispatchEvent(clipboardEvent('paste', { 'text/plain': plain, 'text/html': html }));
    expect(editor.getJSON()).toEqual(written);
  },
);

test('a pasted mention shows the path it stands for', async () => {
  const box = await openAskBox();

  box.dispatchEvent(
    clipboardEvent('paste', {
      'text/plain': '@notes/plan.md',
      'text/html':
        '<span data-composer-mention="notes/plan.md" path="notes/plan.md" label="Plan">@Plan</span>',
    }),
  );

  expect(serializeComposerContent(getComposerEditor(box)).mentions).toEqual(['notes/plan.md']);
  expect(box.textContent).toBe('notes/plan.md');
});

test('Escape leaves the field when its host has no use for the key', async () => {
  render(
    <ComposerMentionInput
      attachmentDrop={{ kind: 'host' }}
      ariaLabel="Ask AI"
      onEmptyChange={() => {}}
      onSubmit={() => {}}
    />,
  );
  const box = screen.getByRole('textbox', { name: 'Ask AI' });
  await userEvent.click(box);
  expect(document.activeElement).toBe(box);

  await userEvent.keyboard('{Escape}');

  expect(document.activeElement).not.toBe(box);
});

describe('ComposerMentionInput — redo keys', () => {
  test('with Caps Lock on and nothing to redo, Redo keeps what was typed', async () => {
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Ask AI' });
    await userEvent.click(box);
    await userEvent.keyboard('Plan the garden');

    await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');

    expect(box.textContent).toBe('Plan the garden');
  });
});

describe('ComposerMentionInput — Enter during IME composition', () => {
  test('neither guard half lets a composition Enter submit; a plain Enter does', () => {
    const onSubmit = vi.fn(() => {});
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={onSubmit}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Ask AI' });
    const editor = getComposerEditor(box);

    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(onSubmit).toHaveBeenCalledTimes(0);

    Object.defineProperty(editor.view, 'composing', { get: () => true, configurable: true });
    try {
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(onSubmit).toHaveBeenCalledTimes(0);
    } finally {
      Reflect.deleteProperty(editor.view, 'composing');
    }

    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe('ComposerMentionInput — setText round-trips the text it was given', () => {
  test('newlines survive, and angle brackets are not parsed as markup', () => {
    const ref = createRef<ComposerMentionInputHandle>();
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ref={ref}
        ariaLabel="Ask AI"
        onSubmit={() => {}}
        onEmptyChange={() => {}}
      />,
    );

    const seeded = 'first line\nsecond <b>line</b>\n\nfourth line';
    act(() => ref.current?.setText(seeded));

    expect(ref.current?.getContent().instruction).toBe(seeded);
  });

  test('seeding announces emptiness, the way appending does', () => {
    const onEmptyChange = vi.fn((_isEmpty: boolean) => {});
    const ref = createRef<ComposerMentionInputHandle>();
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ref={ref}
        ariaLabel="Ask AI"
        onSubmit={() => {}}
        onEmptyChange={onEmptyChange}
      />,
    );

    onEmptyChange.mockClear();
    act(() => ref.current?.setText('some words'));
    expect(onEmptyChange).toHaveBeenCalledWith(false);

    onEmptyChange.mockClear();
    act(() => ref.current?.setText(''));
    expect(onEmptyChange).toHaveBeenCalledWith(true);
  });
});

describe('ComposerMentionInput — what the @ popup lists first', () => {
  beforeEach(() => {
    listPages(
      { documentPath: 'foo.md', title: 'Foo' },
      { documentPath: 'bar.md', title: 'Bar' },
      { documentPath: 'baz.md', title: 'Baz' },
    );
  });

  test('the open doc leads, then what the chat attached, then the rest', async () => {
    render(
      <ComposerMentionInput
        attachmentDrop={{ kind: 'host' }}
        ariaLabel="Ask AI"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
        mentionRecency={{ currentPath: 'bar.md', recentPaths: ['baz.md'] }}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Ask AI' });
    const editor = getComposerEditor(box);

    await act(async () => {
      editor.commands.insertContent('@');
    });
    await waitForSelectableItem(editor);

    const rows = [...document.querySelectorAll('[role="option"]')].map(
      (row) => row.textContent ?? '',
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('bar.md');
    expect(rows[1]).toContain('baz.md');
    expect(rows[2]).toContain('foo.md');
  });
});
