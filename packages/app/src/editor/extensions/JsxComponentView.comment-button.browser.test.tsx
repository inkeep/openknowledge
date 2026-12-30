import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Editor, JSONContent } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { StrictMode, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { listCommentDrafts } from '@/comments/comment-draft-repository';
import { emitOpenThread, emitStartComment } from '@/comments/thread-bus';
import { V1CommentSelectionAffordance } from '@/comments/V1CommentSelectionAffordance';
import { V1CommentAnchorLayer, V1CommentAnchors } from '@/comments/v1-anchor-decorations';
import { listCommentThreads } from '@/comments/v1-client';
import {
  captureCommentSelection,
  commentTextTarget,
  registerPendingCommentAnchor,
} from '@/comments/v1-lifecycle';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { buildMediaJsxNodeData } from '../image-upload';
import { createChildNode } from '../slash-command/component-items';
import { mediaSrcOfAssetPath } from '../utils/media-src.ts';
import { JsxComponent } from './jsx-component';
import { SelectionStatePlugin } from './selection-state-plugin';
import { SourceDirtyObserver } from './source-dirty-observer';

vi.mock(import('@/editor/DocumentContext'), async (importOriginal) => ({
  ...(await importOriginal()),
  useOptionalDocumentContext: () =>
    ({ principal: { id: 'comment-author' } }) as ReturnType<
      typeof import('@/editor/DocumentContext').useOptionalDocumentContext
    >,
}));
vi.mock(import('@/comments/comment-draft-repository'), { spy: true });
vi.mock(import('@/comments/v1-client'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, listCommentThreads: vi.fn(actual.listCommentThreads) };
});
vi.mock(import('@/comments/v1-lifecycle'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, registerPendingCommentAnchor: vi.fn(actual.registerPendingCommentAnchor) };
});

type Surface = 'browser' | 'cloud-desktop' | 'cloud-desktop-note';

function openOn(surface: Surface): void {
  if (surface === 'browser') return;
  const brainId = parseCloudBrainId('0195ca00-0000-7000-8000-0000000000d1');
  const server = parseCloudServer('https://cloud.example');
  if (brainId === undefined || server === undefined) throw new Error('a fixture value was refused');
  setBrainRuntime(true);
  (window as { okDesktop?: unknown }).okDesktop = {
    windowKind: surface === 'cloud-desktop-note' ? 'note' : 'main',
    config: { mcpLauncher: 'cloud' },
    agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
  };
  enterBrain({
    brain: { host: 'cloud', account: { server, accountId: 'ada' }, workspaceId: 'w-1', brainId },
    name: 'Cloud brain',
  });
}

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

beforeEach(() => {
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: null,
  });
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      '/v1/brains/local/comments'
      ? Promise.resolve(
          Response.json({
            items: [],
            nextCursor: null,
          } satisfies PublicApiOutputs['brains']['comments']['list']),
        )
      : beneath(input, init),
  );
});

afterEach(() => {
  delete (window as { okDesktop?: unknown }).okDesktop;
  switchBrainScope({ brainPath: null });
  setBrainRuntime(false);
  vi.mocked(registerPendingCommentAnchor).mockClear();
  vi.unstubAllGlobals();
});

const manager = new MarkdownManager({ extensions: sharedExtensions });
const extensions = [
  V1CommentAnchors,
  ...sharedExtensions.map((extension) =>
    extension.name === 'jsxComponent' ? JsxComponent : extension,
  ),
  SourceDirtyObserver,
  SelectionStatePlugin,
];

function Host({
  source,
  onEditor,
  editable,
  docId,
}: {
  source: string;
  onEditor: (editor: Editor) => void;
  editable: boolean;
  docId: string;
}) {
  const editor = useEditor({
    extensions,
    editable,
    content: manager.parse(source),
    immediatelyRender: false,
    onCreate: ({ editor: createdEditor }) => onEditor(createdEditor),
  });
  const [target] = useState(() => document.createElement('div'));
  useEffect(() => {
    document.body.appendChild(target);
    return () => target.remove();
  }, [target]);
  return (
    <>
      {createPortal(<EditorContent editor={editor} />, target)}
      {editor && <V1CommentAnchorLayer editor={editor} docId={docId} />}
      {editor && (
        <V1CommentSelectionAffordance
          editor={editor}
          documentPath={docId}
          docId={docId}
          shortcutEnabled={false}
        />
      )}
    </>
  );
}

async function mountEditor(
  source: string,
  {
    editable = true,
    surface = 'browser',
    insert,
    docId = 'doc_01m7p56r9wf3jtg6dpvx1et013',
  }: { editable?: boolean; surface?: Surface; insert?: JSONContent; docId?: string } = {},
): Promise<Editor> {
  openOn(surface);
  let editor: Editor | undefined;
  renderWithI18n(
    <StrictMode>
      <Host
        source={source}
        editable={editable}
        docId={docId}
        onEditor={(value) => {
          editor = value;
        }}
      />
    </StrictMode>,
  );
  await waitFor(() => expect(editor).toBeDefined());
  if (!editor) throw new Error('editor not mounted');
  if (insert) {
    const mounted = editor;
    act(() => {
      mounted.commands.insertContentAt(mounted.state.doc.child(0).nodeSize, insert);
    });
  }
  await waitFor(() => expect(document.querySelector('.jsx-component-wrapper')).not.toBeNull());
  return editor;
}

function commentButton(): HTMLButtonElement {
  const button = screen.getByTestId('jsx-component-ask-ai-btn');
  if (!(button instanceof HTMLButtonElement)) throw new Error('not a button');
  return button;
}

const IMAGE = 'Intro.\n\n<img src="diagram.png" alt="Architecture diagram" />\n\nAfter.\n';

describe('the comment button on a component', () => {
  test('is on a component that can be quoted, and selects it after a position shift', async () => {
    const source =
      'Before.\n\n<Callout title="Note">\nBody.\n</Callout>\n\n<Math formula="x^2" />\n\nAfter.\n';
    const editor = await mountEditor(source, { insert: createChildNode('Math') });
    const target = editor.state.doc.child(3);
    const button = commentButton();
    expect(button).toHaveAccessibleName('Comment on this Math');

    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('Shifted ', 1));
      fireEvent.click(button);
    });

    expect(editor.state.doc.nodeAt(editor.state.selection.from)).toBe(target);
  });

  test.each([
    { surface: 'cloud-desktop', name: 'Comment or ask AI about this Math' },
    { surface: 'cloud-desktop-note', name: 'Comment on this Math' },
  ] as const)('reads "$name" on $surface', async ({ surface, name }) => {
    await mountEditor('<Math formula="x^2" />\n', { surface });
    expect(commentButton()).toHaveAccessibleName(name);
  });

  test('comments on an image: rings it, quotes its alt text and waits for no mark in the text', async () => {
    const editor = await mountEditor(IMAGE);
    const node = document.querySelector<HTMLElement>('.node-jsxComponent');
    const image = document.querySelector<HTMLElement>('.jsx-component-wrapper .ok-image-slot');
    if (node === null || image === null) throw new Error('image not rendered');
    expect(getComputedStyle(image).outlineStyle).toBe('none');

    act(() => {
      fireEvent.click(commentButton());
    });
    const composer = page.getByRole('textbox', { name: 'Add a comment' });
    await expect.element(composer).toHaveFocus();
    await waitFor(() => expect(getComputedStyle(image).outlineStyle).toBe('solid'));
    expect(getComputedStyle(node).backgroundColor).toBe('rgba(0, 0, 0, 0)');

    await userEvent.keyboard('Check the labels');
    const { from, to } = editor.state.selection;
    const captured = captureCommentSelection(editor, { from, to });
    if (!captured) throw new Error('nothing to quote');
    expect(commentTextTarget(editor, captured)).toMatchObject({ quote: 'Architecture diagram' });
    await userEvent.click(page.getByRole('button', { name: 'Add Comment (Enter)' }));
    await expect.element(composer).not.toBeInTheDocument();
    expect(registerPendingCommentAnchor).not.toHaveBeenCalled();
  });

  test.each([
    { on: 'image', other: 'paragraph' },
    { on: 'paragraph', other: 'image' },
  ] as const)(
    'keeps an unsent comment on the $on off the $other with the same words',
    async ({ on, other }) => {
      const words = 'Architecture diagram';
      const editor = await mountEditor(
        `${words}\n\n<img src="diagram.png" alt="${words}" />\n\nAfter.\n`,
        { docId: `same-words-${on}` },
      );
      const imageAt = editor.state.doc.child(0).nodeSize;
      const composer = page.getByRole('textbox', { name: 'Add a comment' });
      const open = async (place: 'image' | 'paragraph') => {
        vi.mocked(listCommentDrafts).mockClear();
        act(() => {
          if (place === 'image') editor.commands.setNodeSelection(imageAt);
          else editor.commands.setTextSelection({ from: 1, to: 1 + words.length });
          emitStartComment(editor);
        });
        await expect.element(composer).toHaveFocus();
        await expect
          .poll(() => vi.mocked(listCommentDrafts).mock.settledResults.map(({ type }) => type))
          .toContain('fulfilled');
      };
      const leave = async () => {
        await userEvent.keyboard('{Escape}');
        await expect.element(composer).not.toBeInTheDocument();
      };
      await open(on);
      await userEvent.keyboard('Only here');
      await expect.element(composer).toHaveTextContent('Only here');
      await leave();
      await open(other);
      expect(composer.element().textContent).toBe('');
      await leave();
      await open(on);
      await expect.element(composer).toHaveTextContent('Only here');
    },
  );

  test('quotes an image without alt text by its file name, as loaded and as just inserted', async () => {
    const editor = await mountEditor('Intro.\n\n<img src="photos/diagram.png" />\n', {
      insert: buildMediaJsxNodeData('jsx-img', mediaSrcOfAssetPath('assets/team chart.png')),
    });
    const quotes: (string | undefined)[] = [];
    act(() => {
      editor.state.doc.forEach((node, from) => {
        if (node.attrs.componentName === 'img')
          quotes.push(captureCommentSelection(editor, { from, to: from + node.nodeSize })?.text);
      });
    });
    expect(quotes).toEqual(['team chart.png', 'diagram.png']);
  });

  test('highlights an image with a one-letter alt that a posted comment quotes', async () => {
    const docId = generateResourceId('document');
    const thread: CommentThread = {
      brainId: BRAIN_ID,
      id: 'posted-thread',
      documentId: docId,
      path: null,
      passage: null,
      target: { kind: 'text', quote: 'a', prefix: null, suffix: null },
      visibility: 'shared',
      createdBy: { id: 'comment-author', name: '', image: null, email: '' },
      actor: null,
      status: 'open',
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
      messages: [],
    };
    vi.mocked(listCommentThreads).mockResolvedValueOnce({ ok: true, value: [thread] });

    await mountEditor('Intro.\n\n<img src="diagram.png" alt="a" />\n\nAfter.\n', { docId });

    const highlight = document.querySelector<HTMLElement>('.node-jsxComponent');
    await waitFor(() => expect(highlight?.dataset.commentThread).toBe('posted-thread'));
    const image = document.querySelector<HTMLElement>('.jsx-component-wrapper .ok-image-slot');
    if (image === null) throw new Error('image not rendered');
    expect(getComputedStyle(image).outlineStyle).toBe('solid');

    onTestFinished(() => {
      document.documentElement.classList.remove('dark');
      emitOpenThread(null);
    });
    await emulateForcedColors('dark');
    const resting = getComputedStyle(image).outlineStyle;
    act(() => emitOpenThread(thread.id));
    const open = getComputedStyle(image).outlineStyle;
    expect([resting, open]).not.toContain('none');
    expect(open).not.toBe(resting);
  });

  test('is absent, with the other editing controls, from read-only components', async () => {
    await mountEditor('<Callout title="Group">\n<Math formula="x^2" />\n</Callout>\n', {
      editable: false,
      surface: 'cloud-desktop',
    });

    expect(screen.queryByTestId('jsx-component-ask-ai-btn')).toBeNull();
    expect(
      screen.queryByRole('button', {
        name: /Delete |properties|Comment on this|Comment or ask AI|Move up|Move down|Edit .* source/i,
        hidden: true,
      }),
    ).toBeNull();
  });

  test('is absent inside a host agent, whose comments reach nobody', async () => {
    const userAgent = vi.spyOn(navigator, 'userAgent', 'get');
    onTestFinished(() => userAgent.mockRestore());
    userAgent.mockReturnValue('Mozilla/5.0 Codex/1.0');
    await mountEditor('<Math formula="x^2" />\n');
    expect(screen.getByRole('button', { name: 'Delete Math', hidden: true })).toBeTruthy();
    expect(screen.queryByTestId('jsx-component-ask-ai-btn')).toBeNull();
  });
});
