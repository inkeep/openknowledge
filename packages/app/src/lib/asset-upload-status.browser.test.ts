import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, renderHook } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { withPendingUploadRows } from '@/components/file-tree-pending-uploads';
import { File as FileBlock } from '@/editor/components/File';
import { noteAppliedReport } from '@/lib/applied-window-report';
import {
  useAssetUploadStatus,
  useAssetUploadStatuses,
  useAssetUploadStatusesKnown,
  waitForCreated,
  waitForLinkTarget,
} from '@/lib/asset-upload-status';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
  LOCAL_RENDER_PREFIX,
} from '@/lib/desktop-cloud-host.test-helper';
import { useLocalRenderFile } from '@/lib/local-render';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import fileDeletedWhileStopped from './asset-status-file-deleted-while-stopped.fixture.json';

let host: DesktopCloudHost;

afterEach(() => {
  cleanup();
  host.uninstall();
  vi.useRealTimers();
});

function created(relPath: string, reservedPath: string, deduped = false) {
  return {
    kind: 'created',
    relPath,
    root: 'folder',
    reservedPath,
    uploadId: 'u1',
    deduped,
  } as const;
}

const WAITING = { kind: 'waiting-for-connection' } as const;

function waitingForConnection(relPath: string) {
  return { kind: 'status', relPath, root: 'folder', status: WAITING } as const;
}

describe('the window’s file upload states', () => {
  test('start from the seed main answers and follow the pushed events', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([waitingForConnection('docs/a.png')]);
    const { result } = renderHook(() => useAssetUploadStatus('docs/a.png'));

    await vi.waitFor(() => expect(result.current).toEqual(waitingForConnection('docs/a.png')));
    act(() => host.emit(created('docs/a.png', 'docs/a-1.png')));
    expect(result.current).toEqual(created('docs/a.png', 'docs/a-1.png'));
    act(() => host.emit({ kind: 'settled', relPath: 'docs/a.png', finalPath: 'docs/a-1.png' }));
    expect(result.current).toBeUndefined();
  });

  test('keep an event that arrived before the seed answered over the older seed', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([waitingForConnection('docs/a.png')]);
    const { result } = renderHook(() => useAssetUploadStatus('docs/a.png'));

    act(() => host.emit({ kind: 'removed', relPath: 'docs/a.png' }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(host.statusListenerCount()).toBe(1);
    expect(result.current).toBeUndefined();
  });

  test('a cloud dedupe is announced to a waiter but not kept as pending', async () => {
    host = installDesktopCloudHost({ bound: true });
    const { result } = renderHook(() => useAssetUploadStatus('docs/a.png'));
    const waiting = waitForCreated('docs/a.png', 10_000);

    act(() => host.emit(created('docs/a.png', 'docs/a.png', true)));

    expect(await waiting).toEqual({ path: 'docs/a.png', deduped: true, isSettled: true });
    expect(result.current).toBeUndefined();
  });

  test('reset forgets every state and ends every waiter', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([waitingForConnection('docs/a.png')]);
    const { result } = renderHook(() => useAssetUploadStatus('docs/a.png'));
    await vi.waitFor(() => expect(result.current).toBeDefined());
    const waiting = waitForCreated('docs/b.png', Number.POSITIVE_INFINITY);

    act(() => host.uninstall());

    expect(await waiting).toBeNull();
    expect(result.current).toBeUndefined();
  });
});

describe('a pending file deleted while the daemon was stopped', () => {
  const SEEDED = [waitingForConnection('gone.png')];
  const PUSHED = [{ kind: 'removed', relPath: 'gone.png' }] as const;
  const SIDEBAR = {
    showHiddenFiles: false,
  };

  test('leaves no pending row once main relays what the restarted daemon reports', async () => {
    expect(SEEDED).toMatchObject(fileDeletedWhileStopped.seedBeforeRestart);
    expect(PUSHED).toEqual(fileDeletedWhileStopped.pushedAfterRestart);
    host = installDesktopCloudHost({ bound: true });
    host.seed(SEEDED);
    const { result } = renderHook(() => useAssetUploadStatuses());
    await vi.waitFor(() =>
      expect([
        ...withPendingUploadRows([], result.current, new Set(), SIDEBAR).pendingPaths,
      ]).toEqual(['gone.png']),
    );

    act(() => {
      for (const event of PUSHED) host.emit(event);
    });

    expect([...result.current.keys()]).toEqual([]);
    expect([...withPendingUploadRows([], result.current, new Set(), SIDEBAR).pendingPaths]).toEqual(
      [],
    );
  });
});

describe('waiting for a file’s reserved path', () => {
  test('answers at once when the created event is already known', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([created('docs/a.png', 'docs/pasted.png')]);
    renderHook(() => useAssetUploadStatus('docs/a.png'));
    await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
    await act(async () => {
      await Promise.resolve();
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect(await waitForCreated('docs/a.png', 0)).toEqual({
      path: 'docs/pasted.png',
      deduped: false,
      isSettled: false,
    });
  });

  test('answers the reserved path when created arrives within the budget', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = waitForCreated('docs/a.png', 1_500);

    await vi.advanceTimersByTimeAsync(1_499);
    host.emit(created('docs/a.png', 'docs/a-1.png'));

    expect(await waiting).toEqual({ path: 'docs/a-1.png', deduped: false, isSettled: false });
  });

  test('answers the final path when the file settles without a created event seen', async () => {
    host = installDesktopCloudHost({ bound: true });
    const waiting = waitForCreated('docs/a.png', Number.POSITIVE_INFINITY);
    const newLink = waitForLinkTarget('docs/a.png', Number.POSITIVE_INFINITY);

    host.emit({ kind: 'settled', relPath: 'docs/a.png', finalPath: 'docs/a-2.png' });

    expect(await waiting).toEqual({ path: 'docs/a-2.png', deduped: false, isSettled: true });
    expect(await newLink).toEqual({ path: 'docs/a-2.png', deduped: false, isSettled: true });
  });

  test('answers nothing when the file is removed or the waiter gives up', async () => {
    host = installDesktopCloudHost({ bound: true });
    const removed = waitForCreated('docs/a.png', Number.POSITIVE_INFINITY);
    const newLink = waitForLinkTarget('docs/a.png', Number.POSITIVE_INFINITY);
    const controller = new AbortController();
    const abandoned = waitForCreated('docs/b.png', Number.POSITIVE_INFINITY, controller.signal);

    host.emit({ kind: 'removed', relPath: 'docs/a.png' });
    controller.abort();
    host.emit(created('docs/b.png', 'docs/b-1.png'));

    expect(await removed).toBeNull();
    expect(await newLink).toBeNull();
    expect(await abandoned).toBeNull();
  });

  test('ignores events for other files', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = waitForCreated('docs/a.png', 1_500);

    host.emit(created('docs/other.png', 'docs/other-1.png'));
    await vi.advanceTimersByTimeAsync(1_500);

    expect(await waiting).toBeNull();
  });
});

describe('waiting for the path a new link should name', () => {
  test('answers nothing when the window resets', async () => {
    host = installDesktopCloudHost({ bound: false });
    const waiting = waitForLinkTarget('docs/a.png', Number.POSITIVE_INFINITY);

    act(() => host.uninstall());

    expect(await waiting).toBeNull();
  });

  test('keeps waiting when another file waits for the connection', async () => {
    host = installDesktopCloudHost({ bound: false });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = waitForLinkTarget('docs/a.png', 1_500);

    host.emit({ kind: 'status', relPath: 'docs/other.png', root: 'staging', status: WAITING });
    await vi.advanceTimersByTimeAsync(1_499);
    host.emit({ ...created('docs/a.png', 'docs/a-1.png'), root: 'staging' });

    expect(await waiting).toEqual({ path: 'docs/a-1.png', deduped: false, isSettled: false });
  });
});

const OTHER_BRAIN_ID =
  parseCloudBrainId('0195ca00-0000-7000-8000-0000000000d2') ??
  expect.unreachable('the brain id parses');
const SERVER = parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');

function moveToAnotherCloudBrain(): void {
  const brain = {
    host: 'cloud',
    account: { server: SERVER, accountId: 'usr_ada' },
    workspaceId: 'workspace',
    brainId: OTHER_BRAIN_ID,
  } as const;
  switchBrainScope({ brainPath: null });
  enterBrain({ brain, name: 'Other Cloud brain' });
  noteAppliedReport({ kind: 'brain', brain, name: 'Other Cloud brain' });
}

test('a file in the next brain never flashes the previous upload warning', async () => {
  host = installDesktopCloudHost({ bound: true });
  host.seed([waitingForConnection('docs/report.pdf')]);
  const first = renderHook(() => useAssetUploadStatuses());
  await expect.poll(() => first.result.current.has('docs/report.pdf')).toBe(true);
  first.unmount();
  moveToAnotherCloudBrain();
  host.seed([]);
  const shown: string[] = [];
  const ref = (row: HTMLDivElement | null) => {
    if (row) shown.push(row.innerText);
  };
  renderWithI18n(
    createElement('div', { ref }, createElement(FileBlock, { src: '/docs/report.pdf' })),
  );
  expect(shown[0]).toContain('report.pdf');
  expect(shown[0]).not.toContain('Waiting to upload');
});

test('a window that moved to another Cloud brain starts from that brain’s upload states', async () => {
  host = installDesktopCloudHost({ bound: true });
  host.seed([waitingForConnection('docs/a.png')]);
  const first = renderHook(() => useAssetUploadStatus('docs/a.png'));
  await expect.poll(() => first.result.current).toBeDefined();
  first.unmount();
  moveToAnotherCloudBrain();
  host.seed([]);

  const second = renderHook(() => ({
    status: useAssetUploadStatus('docs/a.png'),
    known: useAssetUploadStatusesKnown(),
  }));

  expect(second.result.current.status).toBeUndefined();
  await expect.poll(() => second.result.current.known).toBe(true);
  expect(second.result.current.status).toBeUndefined();
  expect(host.statusListenerCount()).toBe(1);
});

test('a window that moved to another Cloud brain shows no file rendered from disk until main answers for that brain', async () => {
  host = installDesktopCloudHost({ bound: false });
  const staged = {
    path: 'docs/a.png',
    root: 'staging',
    url: `${LOCAL_RENDER_PREFIX}staging/docs/a.png`,
  } as const;
  host.renderLocally({ prefix: LOCAL_RENDER_PREFIX, files: [staged] });
  const first = renderHook(() => useLocalRenderFile('docs/a.png'));
  await expect.poll(() => first.result.current).toBeDefined();
  first.unmount();
  host.renderLocally(() => new Promise(() => undefined));
  const asked = host.localRenderAsks();
  moveToAnotherCloudBrain();

  const second = renderHook(() => useLocalRenderFile('docs/a.png'));

  expect(second.result.current).toBeUndefined();
  await expect.poll(() => host.localRenderAsks()).toBe(asked + 1);
});
