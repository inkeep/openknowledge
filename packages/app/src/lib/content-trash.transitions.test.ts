import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { Notice } from '@/lib/toast';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import { switchBrainScope } from './brain-scope';
import {
  __resetContentTrashForTests,
  type FileOpPerformer,
  type FileOpStep,
  finishBeforeUndo,
  hasFileOp,
  recordFileOp,
  registerFileOpPerformer,
  restoreTrashEntry,
  setContentTrashRetentionDays,
  type TrashedItem,
  undoOrRedoFileOp,
} from './content-trash';

const { errorNotices, warningNotices, successNotices } = vi.hoisted(() => ({
  errorNotices: vi.fn<(notice: Notice) => void>(),
  warningNotices: vi.fn<(notice: Notice) => void>(),
  successNotices: vi.fn<(notice: Notice) => void>(),
}));
vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  const { renderedNotice } = await import('@/test-utils/rendered-message.test-helper');
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'error') errorNotices(renderedNotice(notice));
        if (notice.tone === 'warning') warningNotices(renderedNotice(notice));
        if (notice.tone === 'success') successNotices(renderedNotice(notice));
        return actual.toast.show(notice);
      },
    },
  };
});

function entry(id: string, path: string, treeKind = 'folder') {
  return {
    id,
    kind: treeKind === 'file' ? 'document' : treeKind,
    path,
    deletedAt: new Date(1).toISOString(),
    createdAt: new Date(1).toISOString(),
    expiresAt: new Date(2).toISOString(),
    bytes: 0,
    fileCount: 0,
  };
}

function trashed(id: string, label: string, expiresAt?: string): TrashedItem {
  const path = label.replace(/\/$/, '');
  return {
    id,
    item: { kind: label.endsWith('/') ? 'folder' : 'file', path },
    label,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const trashPaths: Record<string, { kind: string; path: string }> = {};
let restored: string[];
type Refusal = {
  status: number;
  code: string;
  reason?: string;
  resource?: string;
  message?: string;
  minAppVersion?: string;
  appVersion?: string;
};
let refusals: Record<string, Refusal>;
let filesMissing: Set<string>;
let fetchMock: ReturnType<typeof vi.fn>;
let performer: {
  askBeforeTrash: ReturnType<typeof vi.fn<FileOpPerformer['askBeforeTrash']>>;
  move: ReturnType<typeof vi.fn<FileOpPerformer['move']>>;
  trash: ReturnType<typeof vi.fn<FileOpPerformer['trash']>>;
};
let nextEntryId: number;

function rename(from: string, to: string, label = from.split('/').at(-1) ?? from): FileOpStep {
  return { kind: 'rename', label, moves: [{ from, to }] };
}

beforeEach(() => {
  __resetContentTrashForTests();
  setBrowserBrainId('prj_trash');
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: new URL('http://local/') }));
  setContentTrashRetentionDays(30);
  restored = [];
  nextEntryId = 0;
  for (const key of Object.keys(trashPaths)) delete trashPaths[key];
  refusals = { gone: { status: 404, code: 'NOT_FOUND' } };
  filesMissing = new Set();
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const route = brainApiRoute(input);
    const method = (input instanceof Request ? input.method : init?.method) ?? 'GET';
    const restore = route === null ? null : /^trash\/([^/]+)\/restore$/.exec(route);
    if (restore && method === 'POST') {
      const id = decodeURIComponent(restore[1] ?? '');
      const refusal = refusals[id];
      if (refusal) {
        const data = {
          ...(refusal.reason === undefined ? {} : { reason: refusal.reason }),
          ...(refusal.resource === undefined ? {} : { resource: refusal.resource }),
        };
        return publicApiError(
          refusal.status,
          refusal.code,
          refusal.message ?? `Refused ${id}`,
          Object.keys(data).length === 0 ? undefined : data,
        );
      }
      restored.push(id);
      const original = trashPaths[id] ?? { kind: 'folder', path: id };
      return respond(200, {
        entry: entry(id, original.path, original.kind),
        restoredPath: original.path,
        filesMissing: filesMissing.has(id),
      });
    }
    if (route === 'trash' && method === 'DELETE') return respond(200, { removed: 2, failed: 0 });
    throw new Error(`unexpected ${method} ${String(input instanceof Request ? input.url : input)}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  performer = {
    askBeforeTrash: vi.fn<FileOpPerformer['askBeforeTrash']>(async () => 'nothing-to-ask'),
    move: vi.fn<FileOpPerformer['move']>(async (moves) => ({ moved: moves, failure: null })),
    trash: vi.fn<FileOpPerformer['trash']>(async (items) => ({
      trashed: items.map((item) => {
        nextEntryId += 1;
        const id = `t${nextEntryId}`;
        trashPaths[id] = item;
        const name = item.path.split('/').at(-1) ?? item.path;
        const label =
          item.kind === 'folder' ? `${name}/` : item.kind === 'file' ? `${name}.md` : name;
        return { id, item, label };
      }),
      failure: null,
    })),
  };
});

afterEach(() => {
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  successNotices.mockReset();
  errorNotices.mockReset();
  warningNotices.mockReset();
});

describe('deleted items come back on undo', () => {
  test('undo restores the most recent delete first, every entry of it newest first', async () => {
    recordFileOp({
      kind: 'delete',
      label: 'a.md',
      place: { in: 'trash', entries: [trashed('a', 'a.md')] },
    });
    recordFileOp({
      kind: 'delete',
      label: '2 items',
      place: { in: 'trash', entries: [trashed('b1', 'b1.md'), trashed('b2', 'b2.md')] },
    });
    expect(await undoOrRedoFileOp('undo')).toBe(true);
    expect(restored).toEqual(['b2', 'b1']);
    expect(successNotices).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Restored 2 items' }),
    );
    expect(await undoOrRedoFileOp('undo')).toBe(true);
    expect(restored).toEqual(['b2', 'b1', 'a']);
    expect(hasFileOp('undo')).toBe(false);
    expect(await undoOrRedoFileOp('undo')).toBe(false);
  });

  test('undoing a delete that a later change made stale says it can no longer be undone', async () => {
    refusals.stale = { status: 409, code: 'TRASH_ENTRY_STALE' };
    recordFileOp({
      kind: 'delete',
      label: 'old.md',
      place: { in: 'trash', entries: [trashed('stale', 'old.md')] },
    });
    await undoOrRedoFileOp('undo');
    expect(errorNotices).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "old.md was changed again after it was deleted, so this delete can't be undone.",
      }),
    );
    expect(hasFileOp('redo')).toBe(false);
  });

  test.each([
    [{ status: 404, code: 'NOT_FOUND', resource: 'brain' }, true],
    [{ status: 404, code: 'NOT_FOUND', message: 'Route not found' }, true],
    [{ status: 409, code: 'DOCUMENT_IN_CONFLICT' }, true],
    [{ status: 409, code: 'CONCURRENT_OPERATION' }, true],
    [{ status: 409, code: 'DOCUMENT_ALREADY_EXISTS' }, false],
    [{ status: 400, code: 'RESERVED_DOCUMENT_NAME' }, false],
    [{ status: 501, code: 'NOT_IMPLEMENTED' }, false],
  ] satisfies [Refusal, boolean][])(
    'a restore refused with %o keeps the entry undoable: %s',
    async (refusal, kept) => {
      refusals.refused = refusal;
      recordFileOp({
        kind: 'delete',
        label: 'notes.md',
        place: { in: 'trash', entries: [trashed('refused', 'notes.md')] },
      });
      const outcome = await restoreTrashEntry('refused');
      expect(outcome.ok).toBe(false);
      expect(hasFileOp('undo')).toBe(kept);
    },
  );

  test('an undone creation waiting on redo is forgotten once its entry can no longer be restored', async () => {
    registerFileOpPerformer(performer);
    recordFileOp({
      kind: 'create',
      label: 'new/',
      place: { in: 'tree', items: [{ kind: 'folder', path: 'new' }] },
    });
    await undoOrRedoFileOp('undo');
    expect(hasFileOp('redo')).toBe(true);
    refusals.t1 = { status: 409, code: 'TRASH_ENTRY_STALE' };
    await restoreTrashEntry('t1');
    expect(hasFileOp('redo')).toBe(false);
  });

  test('a delete redoes by moving the restored items back into the trash', async () => {
    registerFileOpPerformer(performer);
    trashPaths.d1 = { kind: 'folder', path: 'trip' };
    recordFileOp({
      kind: 'delete',
      label: 'trip/',
      place: { in: 'trash', entries: [trashed('d1', 'trip/')] },
    });
    await undoOrRedoFileOp('undo');
    expect(hasFileOp('redo')).toBe(true);
    expect(await undoOrRedoFileOp('redo')).toBe(true);
    expect(performer.trash).toHaveBeenCalledWith([{ kind: 'folder', path: 'trip' }]);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Deleted trip/' }),
    );
    await undoOrRedoFileOp('undo');
    expect(restored).toEqual(['d1', 't1']);
  });
});

describe('file operations undo and redo in order', () => {
  beforeEach(() => {
    registerFileOpPerformer(performer);
  });

  test('undo walks back newest first, redo walks forward, and a new operation clears redo', async () => {
    recordFileOp(rename('notes/a.md', 'notes/b.md'));
    recordFileOp({
      kind: 'move',
      label: 'b.md',
      moves: [{ from: 'notes/b.md', to: 'archive/b.md' }],
    });

    await undoOrRedoFileOp('undo');
    expect(performer.move).toHaveBeenLastCalledWith([{ from: 'archive/b.md', to: 'notes/b.md' }]);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Undid move of b.md' }),
    );
    await undoOrRedoFileOp('undo');
    expect(performer.move).toHaveBeenLastCalledWith([{ from: 'notes/b.md', to: 'notes/a.md' }]);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Undid rename of a.md' }),
    );
    expect(hasFileOp('undo')).toBe(false);

    await undoOrRedoFileOp('redo');
    expect(performer.move).toHaveBeenLastCalledWith([{ from: 'notes/a.md', to: 'notes/b.md' }]);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Redid rename of a.md' }),
    );
    expect(hasFileOp('redo')).toBe(true);

    recordFileOp(rename('notes/b.md', 'notes/c.md'));
    expect(hasFileOp('redo')).toBe(false);
    expect(await undoOrRedoFileOp('redo')).toBe(false);
    await undoOrRedoFileOp('undo');
    expect(performer.move).toHaveBeenLastCalledWith([{ from: 'notes/c.md', to: 'notes/b.md' }]);
  });

  test('a multi-item move undoes newest move first and redoes in the original order', async () => {
    recordFileOp({
      kind: 'move',
      label: '2 items',
      moves: [
        { from: 'a.md', to: 'box/a.md' },
        { from: 'b.md', to: 'box/b.md' },
      ],
    });
    await undoOrRedoFileOp('undo');
    expect(performer.move).toHaveBeenLastCalledWith([
      { from: 'box/b.md', to: 'b.md' },
      { from: 'box/a.md', to: 'a.md' },
    ]);
    await undoOrRedoFileOp('redo');
    expect(performer.move).toHaveBeenLastCalledWith([
      { from: 'a.md', to: 'box/a.md' },
      { from: 'b.md', to: 'box/b.md' },
    ]);
  });

  test('a gateway timeout on Redo keeps only the unconfirmed folder to restore again', async () => {
    recordFileOp({
      kind: 'create',
      label: '2 items',
      place: {
        in: 'tree',
        items: [
          { kind: 'file', path: 'notes' },
          { kind: 'folder', path: 'drafts' },
        ],
      },
    });
    await undoOrRedoFileOp('undo');
    fetchMock.mockResolvedValueOnce(new Response('Gateway timeout', { status: 504 }));

    await undoOrRedoFileOp('redo');

    expect(errorNotices).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: 'Could not confirm the change. Check Files before trying again.',
      }),
    );
    expect(restored).toEqual(['t1']);
    await undoOrRedoFileOp('redo');
    expect(restored).toEqual(['t1', 't2']);
  });

  test('a created item undoes into the trash and redoes by restoring that entry', async () => {
    recordFileOp({
      kind: 'create',
      label: 'Untitled.md',
      place: { in: 'tree', items: [{ kind: 'file', path: 'notes/Untitled' }] },
    });
    await undoOrRedoFileOp('undo');
    expect(performer.trash).toHaveBeenLastCalledWith([{ kind: 'file', path: 'notes/Untitled' }]);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Undid creation of Untitled.md' }),
    );

    await undoOrRedoFileOp('redo');
    expect(restored).toEqual(['t1']);
    expect(successNotices).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Redid creation of Untitled.md' }),
    );

    await undoOrRedoFileOp('undo');
    expect(performer.trash).toHaveBeenLastCalledWith([{ kind: 'file', path: 'notes/Untitled' }]);

    filesMissing.add('t2');
    successNotices.mockClear();
    await undoOrRedoFileOp('redo');
    expect(warningNotices).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Restored Untitled.md, but some of its files couldn't be put back.",
      }),
    );
    expect(successNotices).not.toHaveBeenCalled();
  });

  test('an Undo that would move something to the Trash asks once, drops the presses before that question, and stays when declined', async () => {
    recordFileOp(rename('a.md', 'b.md'));
    recordFileOp({
      kind: 'create',
      label: 'Voyage.md',
      place: { in: 'tree', items: [{ kind: 'file', path: 'Voyage.md' }] },
    });
    performer.askBeforeTrash.mockResolvedValueOnce('declined').mockResolvedValueOnce('confirmed');

    await Promise.all([undoOrRedoFileOp('undo'), undoOrRedoFileOp('undo')]);
    expect(performer.askBeforeTrash).toHaveBeenCalledExactlyOnceWith([
      { kind: 'file', path: 'Voyage.md' },
    ]);
    expect(performer.trash).not.toHaveBeenCalled();
    expect(performer.move).not.toHaveBeenCalled();

    await Promise.all([undoOrRedoFileOp('undo'), undoOrRedoFileOp('undo')]);
    expect(performer.trash).toHaveBeenCalledExactlyOnceWith([{ kind: 'file', path: 'Voyage.md' }]);
    expect(performer.move).not.toHaveBeenCalled();

    await undoOrRedoFileOp('undo');
    expect(performer.move).toHaveBeenCalledExactlyOnceWith([{ from: 'b.md', to: 'a.md' }]);
  });

  test('a brain change forgets every step, so the next brain never undoes what was done in the one left', async () => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    recordFileOp(rename('a.md', 'b.md'));
    recordFileOp(rename('c.md', 'd.md'));
    await undoOrRedoFileOp('undo');
    expect([hasFileOp('undo'), hasFileOp('redo')]).toEqual([true, true]);
    performer.move.mockClear();

    switchBrainScope({ brainPath: '/projects/prj_other' });
    registerFileOpPerformer(performer);

    expect([hasFileOp('undo'), hasFileOp('redo')]).toEqual([false, false]);
    await undoOrRedoFileOp('undo');
    await undoOrRedoFileOp('redo');
    expect(performer.move).not.toHaveBeenCalled();
  });

  test('a failed inverse names the item, drops only that step, and keeps the stacks consistent', async () => {
    recordFileOp(rename('a.md', 'b.md'));
    recordFileOp(rename('c.md', 'd.md'));
    performer.move.mockResolvedValueOnce({
      moved: [],
      failure: 'A file named c.md already exists',
    });

    expect(await undoOrRedoFileOp('undo')).toBe(true);
    expect(errorNotices).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn't undo the change to c.md: A file named c.md already exists",
      }),
    );
    expect(successNotices).not.toHaveBeenCalled();
    expect(hasFileOp('redo')).toBe(false);

    await undoOrRedoFileOp('undo');
    expect(performer.move).toHaveBeenLastCalledWith([{ from: 'b.md', to: 'a.md' }]);
    expect(hasFileOp('redo')).toBe(true);
  });

  test('a partly failed move keeps only the moves that happened for redo', async () => {
    recordFileOp({
      kind: 'move',
      label: '2 items',
      moves: [
        { from: 'a.md', to: 'box/a.md' },
        { from: 'b.md', to: 'box/b.md' },
      ],
    });
    performer.move.mockImplementationOnce(async (moves) => ({
      moved: moves.slice(0, 1),
      failure: 'Network error',
    }));
    await undoOrRedoFileOp('undo');
    expect(errorNotices).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Couldn't undo the change to a.md: Network error" }),
    );
    await undoOrRedoFileOp('redo');
    expect(performer.move).toHaveBeenLastCalledWith([{ from: 'b.md', to: 'box/b.md' }]);
  });

  test('presses that arrive while an undo is running wait their turn', async () => {
    recordFileOp(rename('a.md', 'b.md'));
    recordFileOp(rename('b.md', 'c.md'));
    let release: () => void = () => {};
    performer.move.mockImplementationOnce(
      (moves) =>
        new Promise((resolve) => {
          release = () => resolve({ moved: moves, failure: null });
        }),
    );
    const first = undoOrRedoFileOp('undo');
    const second = undoOrRedoFileOp('undo');
    await Promise.resolve();
    await Promise.resolve();
    expect(performer.move).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(performer.move.mock.calls.map(([moves]) => moves)).toEqual([
      [{ from: 'c.md', to: 'b.md' }],
      [{ from: 'b.md', to: 'a.md' }],
    ]);
  });

  test.each([
    { before: 'also when nothing was done before it', earlier: [] },
    { before: 'not the one before it', earlier: [rename('a.md', 'b.md')] },
  ])(
    'an undo pressed while an operation is still saving waits for it and undoes that operation, $before',
    async ({ earlier }) => {
      for (const step of earlier) recordFileOp(step);
      const { promise, resolve: finish } = Promise.withResolvers<void>();
      const saving = promise.then(() => recordFileOp(rename('c.md', 'd.md')));
      finishBeforeUndo(saving);
      const undone = undoOrRedoFileOp('undo');
      await Promise.resolve();
      await Promise.resolve();
      expect(performer.move).not.toHaveBeenCalled();
      finish();
      expect(await undone).toBe(true);
      expect(performer.move.mock.calls.map(([moves]) => moves)).toEqual([
        [{ from: 'd.md', to: 'c.md' }],
      ]);
    },
  );

  test('an operation that fails leaves nothing to undo once it settles', async () => {
    const failed = finishBeforeUndo(Promise.reject(new Error('offline')));
    expect(hasFileOp('undo')).toBe(true);
    expect(hasFileOp('redo')).toBe(false);
    await expect(failed).rejects.toThrow('offline');
    expect(hasFileOp('undo')).toBe(false);
  });

  test('an operation that fails still lets the next undo run', async () => {
    recordFileOp(rename('a.md', 'b.md'));
    const failed = finishBeforeUndo(Promise.reject(new Error('offline')));
    await expect(failed).rejects.toThrow('offline');
    expect(await undoOrRedoFileOp('undo')).toBe(true);
    expect(performer.move).toHaveBeenCalledWith([{ from: 'b.md', to: 'a.md' }]);
  });

  test('a rename stays undoable while no file tree is there to perform it', async () => {
    __resetContentTrashForTests();
    setContentTrashRetentionDays(30);
    recordFileOp(rename('a.md', 'b.md'));
    expect(await undoOrRedoFileOp('undo')).toBe(false);
    expect(hasFileOp('undo')).toBe(true);
  });

  test('a project without a trash records nothing', () => {
    setContentTrashRetentionDays(undefined);
    recordFileOp(rename('a.md', 'b.md'));
    recordFileOp({
      kind: 'delete',
      label: 'a.md',
      place: { in: 'trash', entries: [trashed('a', 'a.md')] },
    });
    finishBeforeUndo(new Promise<void>(() => {}));
    expect(hasFileOp('undo')).toBe(false);
  });
});
