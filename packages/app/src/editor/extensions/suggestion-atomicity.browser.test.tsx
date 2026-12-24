import { cleanup, waitFor } from '@testing-library/react';
import type { Extensions } from '@tiptap/core';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { CommentMentionMenu } from '@/comments/comment-mention-menu';
import { CommentFileMark, commentMarkdownExtensions } from '@/comments/comment-rich-text';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { composerMentionExtensions } from '../composer-mention/composer-mention';
import { sharedExtensions } from './shared';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

function fetchResponse(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

function stubCorpusFetch(): void {
  __resetDocumentListInflightForTests();
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: 'alpha',
        title: 'Alpha',
        docExt: '.md',
        size: 1,
        modified: '2026-01-01T00:00:00.000Z',
      },
    ]),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) === 'tags') {
        return fetchResponse(200, { items: [{ name: 'alpha', count: 3, isLeaf: true }] });
      }
      return fetchResponse(404, {});
    }),
  );
}

function mountEditor(extensions: Extensions): { editor: Editor; unmount: () => void } {
  const container = document.createElement('div');
  const editor = new Editor({
    element: container,
    extensions,
    editable: true,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  });
  const { unmount } = renderWithI18n(<EditorContent editor={editor} />);
  return { editor, unmount };
}

function teardown(editor: Editor, unmount: () => void): void {
  unmount();
  editor.destroy();
}

async function pressEnterOnceItemsLoad(): Promise<void> {
  await waitFor(() =>
    expect(document.querySelector('[role="option"][aria-selected="true"]')).not.toBeNull(),
  );
  await userEvent.keyboard('{Enter}');
}

interface SurfaceCase {
  name: string;
  extensions: () => Extensions;
  trigger: string;
  inserted: string;
}

const SURFACES: SurfaceCase[] = [
  {
    name: 'tag suggestion (#)',
    extensions: () => sharedExtensions,
    trigger: '#alp',
    inserted: 'tag',
  },
  {
    name: 'wiki-link suggestion ([[)',
    extensions: () => sharedExtensions,
    trigger: '[[alp',
    inserted: 'wikiLink',
  },
  {
    name: 'page mention (@)',
    extensions: () => sharedExtensions,
    trigger: '@alp',
    inserted: 'link',
  },
  {
    name: 'comment mention (@)',
    extensions: () => [...commentMarkdownExtensions, CommentFileMark, CommentMentionMenu],
    trigger: '@alp',
    inserted: 'commentFile',
  },
  {
    name: 'composer mention (@)',
    extensions: () => composerMentionExtensions(),
    trigger: '@alp',
    inserted: 'composerMention',
  },
];

function countInserted(editor: Editor, typeName: string): number {
  let count = 0;
  editor.state.doc.descendants((node) => {
    if ([node, ...node.marks].some(({ type }) => type.name === typeName)) count += 1;
  });
  return count;
}

describe('Suggestion-surface insertion is a single transaction', () => {
  afterEach(() => {
    cleanup();
    __resetServerCapabilitiesStoreForTests();
    listBrainEntries.mockReset();
    __resetDocumentListInflightForTests();
    vi.unstubAllGlobals();
  });

  test('without a link graph a tag is created without querying the unavailable tag index', async () => {
    setAdvertisedServerCapabilities({ linkGraph: false });
    const fetch = vi.fn(async () => fetchResponse(501, { error: 'feature_disabled' }));
    vi.stubGlobal('fetch', fetch);
    const { editor, unmount } = mountEditor(sharedExtensions);
    try {
      editor.view.focus();
      editor.commands.insertContent('#pilot');
      await pressEnterOnceItemsLoad();
      expect(countInserted(editor, 'tag')).toBe(1);
      expect(editor.state.doc.firstChild?.firstChild?.attrs.value).toBe('pilot');
      expect(fetch.mock.calls).toEqual([]);
      expect(document.body.textContent).not.toContain('Failed to load tags');
    } finally {
      teardown(editor, unmount);
    }
  });

  for (const surface of SURFACES) {
    test(`${surface.name}: selecting an item dispatches exactly one doc-changing transaction`, async () => {
      stubCorpusFetch();
      const { editor, unmount } = mountEditor(surface.extensions());
      try {
        editor.view.focus();
        editor.commands.insertContent(surface.trigger);

        let docChangingCount = 0;
        editor.on('transaction', ({ transaction }) => {
          if (transaction.docChanged) docChangingCount += 1;
        });

        await pressEnterOnceItemsLoad();

        expect(countInserted(editor, surface.inserted)).toBe(1);
        expect(editor.state.doc.textContent).not.toContain(surface.trigger);

        expect(docChangingCount).toBe(1);
      } finally {
        teardown(editor, unmount);
      }
    });
  }
});
