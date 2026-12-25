import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import * as actualToast from '@/lib/toast';

const show = vi.fn<typeof actualToast.toast.show>();
vi.doMock('@/lib/toast', () => ({ ...actualToast, toast: { ...actualToast.toast, show } }));

const PAGE = 'before OLD after';
const PASTE = 'a0a1b0b1c0c1';

beforeEach(() => {
  show.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface FailedPaste {
  readonly replacing: 'OLD' | '';
  readonly failingWrite?: number;
  readonly onPieceWritten?: () => void;
  readonly alsoFails?: 'delete' | 'insert';
  readonly landsFirst?: boolean;
}

async function failPaste({
  replacing,
  failingWrite = Number.POSITIVE_INFINITY,
  onPieceWritten,
  alsoFails,
  landsFirst = false,
}: FailedPaste): Promise<{
  page: string;
  title: unknown;
}> {
  const { pasteChunkedIntoSource } = await import('./source-clipboard.ts');
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, PAGE);
  const from = PAGE.indexOf('OLD');
  const to = from + replacing.length;
  const insert = ytext.insert.bind(ytext);
  let writes = 0;
  const failure = () => {
    throw new Error('injected write failure');
  };
  vi.spyOn(ytext, 'insert').mockImplementation((index, text) => {
    writes++;
    if (writes < failingWrite) return insert(index, text);
    if (alsoFails === 'delete') vi.spyOn(ytext, 'delete').mockImplementation(failure);
    if (alsoFails !== 'insert') vi.mocked(ytext.insert).mockImplementation(insert);
    if (landsFirst) {
      const failAfterwards = () => {
        ytext.unobserve(failAfterwards);
        failure();
      };
      ytext.observe(failAfterwards);
      return insert(index, text);
    }
    return failure();
  });

  await pasteChunkedIntoSource({
    view: {
      state: { doc: ytext, sliceDoc: (start, end) => ytext.toString().slice(start, end) },
      dispatch: ({ changes }) => ytext.delete(changes.from, changes.to - changes.from),
    },
    deps: { ydoc, ytext, documentPath: 'recovery.md' },
    from,
    to,
    markdown: PASTE,
    html: '<p>pasted</p>',
    source: 'generic',
    onPieceWritten,
    chunking: { thresholdBytes: 0, chunkSizeBytes: 4, yieldFn: async () => {} },
  });

  expect(show).toHaveBeenCalledTimes(1);
  return { page: ytext.toString(), title: show.mock.calls[0]?.[0].title };
}

describe('a very large formatted paste that fails', () => {
  test.each([1, 2])(
    'takes out a piece that landed before write %i failed',
    async (failingWrite) => {
      const failed = await failPaste({ replacing: 'OLD', failingWrite, landsFirst: true });
      expect(failed.page).toBe(PAGE);
      expect(failed.title).toBe('Paste failed. Your selection has been restored.');
    },
  );

  test.each([1, 2])(
    'says that it put the replaced text back (write %i fails)',
    async (failingWrite) => {
      const failed = await failPaste({ replacing: 'OLD', failingWrite });
      expect(failed.page).toBe(PAGE);
      expect(failed.title).toBe('Paste failed. Your selection has been restored.');
    },
  );

  test.each([1, 2])(
    'claims nothing about a selection when it replaced none (write %i fails)',
    async (failingWrite) => {
      const failed = await failPaste({ replacing: '', failingWrite });
      expect(failed.page).toBe(PAGE);
      expect(failed.title).toBe('Paste failed.');
    },
  );

  test.each([1, 2])(
    'says when it could not put the replaced text back (write %i fails)',
    async (failingWrite) => {
      const failed = await failPaste({ replacing: 'OLD', failingWrite, alsoFails: 'insert' });
      expect(failed.page).toBe('before  after');
      expect(failed.title).toBe('Paste failed. Your selection could not be restored.');
    },
  );

  test('counts the pieces that it could not take out again', async () => {
    const failed = await failPaste({ replacing: '', failingWrite: 3, alsoFails: 'delete' });
    expect(failed).toEqual({
      page: 'before a0a1b0b1OLD after',
      title: 'Paste was incomplete — 2 of 3 chunks landed.',
    });
  });

  test('takes back a written piece when the cursor could not follow it', async () => {
    const failed = await failPaste({
      replacing: 'OLD',
      onPieceWritten: () => {
        throw new Error('injected cursor failure');
      },
    });
    expect(failed).toEqual({
      page: PAGE,
      title: 'Paste failed. Your selection has been restored.',
    });
  });
});
