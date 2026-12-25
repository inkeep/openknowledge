import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type BrainActionDefinition,
  BrainActionError,
  brainActionOptions,
  type PathDeleteAction,
  pathDeleteForGood,
  pathTrash,
} from '@/lib/data/brain-actions';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { LARGEST_FILES_LIMIT, readLargestFiles } from '@/lib/data/settings-reads';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';

const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: 'user_runner',
  workspaceId: 'ws_runner',
  brainId: '7a3c1e2b-9d4f-4c6e-8b0a-2f1e3d4c5b6a',
  brainPath: '/acme/research',
};
const ROADMAP = {
  kind: 'file',
  id: '00000000-0000-4000-8000-000000000001',
  path: 'research/roadmap.md',
} as const satisfies PathDeleteAction;

interface Page {
  readonly items: readonly object[];
  readonly nextCursor: string | null;
}

function page(items: readonly object[], nextCursor: string | null = null): Page {
  return { items, nextCursor };
}

function brainAnswering({
  files,
  trash = page([]),
}: {
  readonly files: (cursor: string | null) => Page | Response;
  readonly trash?: Page;
}) {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://app.test',
    fetch: async (url, { method }) => {
      if (method === 'DELETE') return new Response('upstream timed out', { status: 504 });
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/trash')) return Response.json({ ...trash, retentionDays: 7 });
      if (!pathname.endsWith('/files')) throw new Error(`nothing answers ${pathname}`);
      const answer = files(searchParams.get('cursor'));
      return answer instanceof Response ? answer : Response.json(answer);
    },
  });
  return { accountApi: api, brainApi: () => api };
}

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://app.test' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function listed(path: string, id: string = ROADMAP.id) {
  return { kind: 'document', id, path, size: 40, historyBytes: 500 };
}

function trashed(kind: 'document' | 'folder', path: string) {
  return {
    id: `trash-${path}`,
    kind,
    path,
    deletedAt: '2026-11-12T12:00:00.000Z',
    createdAt: '2026-11-12T12:00:00.000Z',
    expiresAt: '2026-11-19T12:00:00.000Z',
    bytes: 1024,
    fileCount: 1,
  };
}

async function outcomeOf<TResult>(
  action: BrainActionDefinition<PathDeleteAction, TResult>,
  brain: ReturnType<typeof brainAnswering>,
): Promise<string> {
  return new MutationObserver(new QueryClient(), brainActionOptions(brain, action, SCOPE))
    .mutate(ROADMAP)
    .then(
      () => 'done',
      (error: unknown) => {
        if (error instanceof BrainActionError) return error.failure.kind;
        throw error;
      },
    );
}

const GONE = () => page([]);
const STILL_LISTED = () => page([listed(ROADMAP.path)]);

describe('a permanent delete whose answer was lost', () => {
  test.each([
    { where: 'is gone from the list and the trash', brain: { files: GONE }, outcome: 'done' },
    { where: 'is still listed', brain: { files: STILL_LISTED }, outcome: 'failed' },
    {
      where: 'is listed under the name it was given meanwhile',
      brain: { files: () => page([listed('research/plans/roadmap.md')]) },
      outcome: 'failed',
    },
    {
      where: 'went to the trash instead',
      brain: { files: GONE, trash: page([trashed('document', ROADMAP.path)]) },
      outcome: 'unanswered',
    },
    {
      where: 'went to the trash with its folder',
      brain: { files: GONE, trash: page([trashed('folder', 'research')]) },
      outcome: 'unanswered',
    },
    {
      where: 'may be further down a trash that goes on',
      brain: { files: GONE, trash: page([trashed('document', 'notes/newer.md')], 'more') },
      outcome: 'unanswered',
    },
    {
      where: 'may be further down a list that is cut off',
      brain: {
        files: () =>
          page(
            Array.from({ length: LARGEST_FILES_LIMIT }, (_, index) =>
              listed(`notes/${index}.md`, `note-${index}`),
            ),
            'more',
          ),
      },
      outcome: 'unanswered',
    },
  ])('of a file that $where ends $outcome', async ({ brain, outcome }) => {
    expect(await outcomeOf(pathDeleteForGood, brainAnswering(brain))).toBe(outcome);
  });

  test('of a file restored while the trash was read ends failed', async () => {
    let reads = 0;
    const files = () => {
      reads += 1;
      return reads === 1 ? GONE() : STILL_LISTED();
    };
    expect(await outcomeOf(pathDeleteForGood, brainAnswering({ files }))).toBe('failed');
    expect(reads).toBe(2);
  });
});

describe('a move to the trash whose answer was lost', () => {
  const inTrash = page([trashed('document', ROADMAP.path)]);
  test.each([
    {
      where: 'is gone from the list and in the trash',
      brain: { files: GONE, trash: inTrash },
      outcome: 'done',
    },
    {
      where: 'is still listed beside an earlier trash entry of its name',
      brain: { files: STILL_LISTED, trash: inTrash },
      outcome: 'failed',
    },
    {
      where: 'is gone from the list and not on the first page of the trash',
      brain: { files: GONE, trash: page([trashed('document', 'notes/newer.md')], 'more') },
      outcome: 'unanswered',
    },
  ])('of a file that $where ends $outcome', async ({ brain, outcome }) => {
    expect(await outcomeOf(pathTrash, brainAnswering(brain))).toBe(outcome);
  });
});

describe('the largest assets of a brain', () => {
  const asset = (name: string, status: 'complete' | 'uploading' = 'complete') => ({
    kind: 'asset',
    id: name,
    path: `assets/${name}`,
    size: 4,
    historyBytes: 0,
    status,
  });
  const uploads = Array.from({ length: LARGEST_FILES_LIMIT }, (_, index) =>
    asset(`raw-${index}.mov`, 'uploading'),
  );
  const read = async (files: (cursor: string | null) => Page | Response) => {
    const { items, complete } = await readLargestFiles(brainAnswering({ files }), SCOPE, 'assets');
    return { paths: items.map(({ path }) => path), complete };
  };

  test('are the stored ones, however many unfinished uploads are larger', async () => {
    expect(
      await read((cursor) =>
        cursor === null ? page(uploads, 'more') : page([asset('demo.mp4'), asset('diagram.png')]),
      ),
    ).toEqual({ paths: ['assets/demo.mp4', 'assets/diagram.png'], complete: true });
  });

  test('are read again from the first page when the listing changes between pages', async () => {
    const cursors: (string | null)[] = [];
    let changed = false;
    const answer = await read((cursor) => {
      cursors.push(cursor);
      if (cursor === null) return page([asset('demo.mp4')], 'more');
      if (changed) return page([asset('diagram.png')]);
      changed = true;
      return publicApiError(412, 'LISTING_CHANGED', 'The listing changed since its first page.');
    });
    expect(answer).toEqual({ paths: ['assets/demo.mp4', 'assets/diagram.png'], complete: true });
    expect(cursors).toEqual([null, 'more', null, 'more']);
  });

  test.each([
    [0, true],
    [1, false],
  ])(
    'stop at their bound across pages: with %i more than it holds, the list is whole: %s',
    async (more, whole) => {
      const stored = Array.from({ length: LARGEST_FILES_LIMIT + more }, (_, index) =>
        asset(`stored-${index}.png`),
      );
      const answer = await read((cursor) =>
        cursor === null
          ? page([...uploads.slice(1), ...stored.slice(0, 1)], 'more')
          : page(stored.slice(1)),
      );
      expect(answer.paths).toHaveLength(LARGEST_FILES_LIMIT);
      expect(answer.paths[0]).toBe('assets/stored-0.png');
      expect(answer.complete).toBe(whole);
    },
  );
});
