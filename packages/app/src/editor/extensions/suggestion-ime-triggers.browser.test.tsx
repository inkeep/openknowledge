import { cleanup } from '@testing-library/react';
import { Editor, type Extensions, type TiptapEditorHTMLElement } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { CommentMentionInput } from '@/comments/CommentMentionInput';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { composerMentionExtensions } from '../composer-mention/composer-mention';
import { sharedExtensions } from './shared';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
  __resetDocumentListInflightForTests();
  vi.unstubAllGlobals();
});

function serveOnePageAndOneTag(): void {
  __resetDocumentListInflightForTests();
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: 'alpha.md',
        title: 'Alpha',
        docExt: '.md',
        size: 1,
        modified: '2026-01-01T00:00:00.000Z',
      },
    ]),
  );
  stubApiRoutes({
    '/v1/brains/local/tags': () =>
      Response.json({ items: [{ name: 'alpha', count: 3, isLeaf: true }], nextCursor: null }),
  });
}

interface Field {
  readonly box: Element;
  written(): readonly string[];
}

function editorWith(extensions: Extensions): Field {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  });
  renderWithI18n(<EditorContent editor={editor} />);
  onTestFinished(() => {
    cleanup();
    editor.destroy();
  });
  return {
    box: editor.view.dom,
    written: () => {
      const block = editor.state.doc.firstChild;
      const parts = [`${block?.type.name}:`];
      block?.forEach((node) => {
        const kind = node.isText ? node.marks[0]?.type.name : node.type.name;
        parts.push(kind === undefined ? (node.text ?? '') : `<${kind}>${node.text ?? ''}`);
      });
      return parts;
    },
  };
}

const visualEditor = () => editorWith(sharedExtensions);

const chatBox = () =>
  editorWith(
    composerMentionExtensions({
      slashCommands: [
        { name: 'review', description: 'Review the current diff' },
        { name: 'create_plan', description: 'Draft an implementation plan' },
      ],
    }),
  );

function commentBox(): Field {
  let draft: readonly string[] = [];
  renderWithI18n(
    <CommentMentionInput
      ariaLabel="Add a comment"
      placeholder="Add a comment"
      value=""
      mentions={[]}
      audience="private"
      agents={[]}
      onChange={(next) => {
        draft = [
          next.body,
          ...next.mentions.map((mention) =>
            'kind' in mention ? `${mention.kind} at ${mention.start} to ${mention.end}` : 'person',
          ),
        ];
      }}
      onSubmit={() => {}}
    />,
  );
  return {
    box: page.getByRole('textbox', { name: 'Add a comment' }).element(),
    written: () => draft,
  };
}

async function expectNoMenu(): Promise<void> {
  await new Promise((done) => setTimeout(done));
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  expect(document.querySelector('[data-suggestion-popup]')).toBeNull();
}

const compose = (text: string, caret = text.length) =>
  cdp().send('Input.imeSetComposition', { text, selectionStart: caret, selectionEnd: caret });
const commit = (text: string) => cdp().send('Input.insertText', { text });

const KEY_CODE_OF_AN_INPUT_METHOD = 229;

async function pressForTheInputMethod(key: string): Promise<void> {
  const press = { key, code: key, windowsVirtualKeyCode: KEY_CODE_OF_AN_INPUT_METHOD };
  await cdp().send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...press });
  await cdp().send('Input.dispatchKeyEvent', { type: 'keyUp', ...press });
}

const highlightedOption = () => page.getByRole('option', { selected: true }).query()?.textContent;

function countChanges(box: Element): () => number {
  const { editor } = box as TiptapEditorHTMLElement;
  if (editor === undefined) return expect.unreachable('the box belongs to an editor');
  let changes = 0;
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) changes += 1;
  });
  return () => changes;
}

test.each([
  {
    menu: 'a file in the chat box',
    field: chatBox,
    glued: true,
    trigger: '\uff20',
    query: 'alp',
    options: 1,
    becomes: ['paragraph:', 'x\uff20\u3000', '<composerMention>', ' '],
  },
  {
    menu: 'a command that starts a chat message',
    field: chatBox,
    glued: false,
    trigger: '\uff0f',
    query: 'rev',
    options: 1,
    becomes: ['paragraph:', '<composerCommand>', ' '],
  },
  {
    menu: 'a command later in a chat message',
    field: chatBox,
    glued: true,
    trigger: '\uff0f',
    query: 'rev',
    options: 1,
    becomes: ['paragraph:', 'x\uff0f\u3000/review '],
  },
  {
    menu: 'a file in a comment',
    field: commentBox,
    glued: true,
    trigger: '\uff20',
    query: 'alp',
    options: 1,
    becomes: ['x\uff20\u3000Alpha', 'file at 3 to 8'],
  },
  {
    menu: 'a file in the page',
    field: visualEditor,
    glued: true,
    trigger: '\uff20',
    query: 'alp',
    options: 1,
    becomes: ['paragraph:', 'x\uff20\u3000', '<link>Alpha', ' '],
  },
  {
    menu: 'a block in the page',
    field: visualEditor,
    glued: true,
    trigger: '\uff0f',
    query: 'heading1',
    options: 1,
    becomes: ['heading:', 'x\uff0f\u3000'],
  },
  {
    menu: 'a tag in the page',
    field: visualEditor,
    glued: true,
    trigger: '#',
    query: 'alp',
    options: 2,
    becomes: ['paragraph:', 'x#\u3000', '<tag>', ' '],
  },
  {
    menu: 'a wiki link in the page',
    field: visualEditor,
    glued: false,
    trigger: '[[',
    query: 'alp',
    options: 2,
    becomes: ['paragraph:', '<wikiLink>'],
  },
])(
  'picking $menu with an input method: no menu inside a word or while the trigger is being composed, the list follows the query as it is, arrows, Tab and Enter pick nothing until it is done, and Enter then replaces both in one change, so nothing can come between',
  async ({ field, glued, trigger, query, options, becomes }) => {
    serveOnePageAndOneTag();
    const { box, written } = field();
    let composing = false;
    box.addEventListener('compositionstart', () => {
      composing = true;
    });
    box.addEventListener('compositionend', () => {
      composing = false;
    });
    await userEvent.click(box);
    if (glued) {
      await commit(`x${trigger}`);
      await expectNoMenu();
      await commit('\u3000');
    }

    await compose(trigger);
    expect(composing).toBe(true);
    await expectNoMenu();

    await commit(trigger);
    await expect.element(page.getByRole('option').first()).toBeVisible();

    await compose(query);
    expect(composing).toBe(true);
    await expect.poll(() => page.getByRole('option').elements()).toHaveLength(options);
    const highlighted = highlightedOption();
    expect(highlighted).toBeTruthy();
    const changesWhileComposing = countChanges(box);
    for (const key of ['ArrowDown', 'Tab', 'Enter']) await pressForTheInputMethod(key);
    expect(changesWhileComposing()).toBe(0);
    expect(composing).toBe(true);
    expect(highlightedOption()).toBe(highlighted);
    await commit(query);
    const changes = countChanges(box);
    await userEvent.keyboard('{Enter}');

    await expect.poll(written).toEqual(becomes);
    expect(changes()).toBe(1);
  },
);

test('a name composed with an input method opens its menu when it is done, also when the cursor moved inside it meanwhile', async () => {
  serveOnePageAndOneTag();
  const { box } = visualEditor();
  await userEvent.click(box);

  await compose('@al');
  await compose('@al', 2);
  await compose('@al');
  await expectNoMenu();
  await commit('@al');

  await expect.element(page.getByRole('option').first()).toBeVisible();
});
