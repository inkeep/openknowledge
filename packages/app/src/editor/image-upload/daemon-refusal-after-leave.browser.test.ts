import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { CloudAssetWriteResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { Editor, Extension } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { subscribeAssetUploadStatuses } from '@/lib/asset-upload-status';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  DESKTOP_CLOUD_BRAIN_ID,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { toast } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import {
  __resetCacheForTests,
  claimTiptapEditor,
  mountTiptapEditor,
  releaseTiptapEditor,
  subscribePoolEviction,
} from '../editor-cache.ts';
import { setEditorPath } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { ProviderPool } from '../provider-pool.test-helper.ts';
import { assetBytes, installTestCloudUploadQueue } from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests } from './cloud-upload-queue.ts';
import { uploadAndInsert, uploadDecorationPlugin } from './index.ts';

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

function noticeTitles(tone: 'error' | 'warning') {
  return vi
    .mocked(toast.show)
    .mock.calls.filter(([notice]) => notice.tone === tone)
    .map(([notice]) => renderedMessageText(notice.title));
}

function linkNotices() {
  return vi
    .mocked(toast.show)
    .mock.calls.map(([notice]) => ({
      title: renderedMessageText(notice.title),
      description: renderedMessageText(notice.description),
    }))
    .filter(({ title }) => title.startsWith('The link to'));
}

function showCloudBrainWithSyncedFolder(): DesktopCloudHost {
  installClients(
    createDesktopClients({
      cloudServer:
        parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
      ...createLocalEndpointStandIn().inputs,
    }),
  );
  const host = installDesktopCloudHost({ bound: true });
  onTestFinished(() => host.uninstall());
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'workspace-a',
      brainId:
        parseCloudBrainId(DESKTOP_CLOUD_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Cloud notes',
  });
  return host;
}

const LARGE_PAGE = { viewCount: 0, bytes: 9_000_000 };
const SMALL_PAGE = { viewCount: 0, bytes: 1_000 };

function mountPage(sizeStats: { viewCount: number; bytes: number }) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  const entry = mountTiptapEditor({
    documentPath: 'docs/note',
    container,
    sizeStats,
    factory: (element) => {
      const editor = new Editor({
        element,
        extensions: [...sharedExtensions, uploadDecoration],
        content: '<p>body</p>',
      });
      setEditorPath(editor, 'docs/note');
      const ydoc = new Y.Doc();
      return {
        editor,
        ydoc,
        ytext: ydoc.getText('source'),
        provider: { destroy: () => undefined } as unknown as HocuspocusProvider,
      };
    },
  });
  const owner = {};
  claimTiptapEditor(entry, owner);
  return { editor: entry.editor, leave: () => releaseTiptapEditor(entry, owner) };
}

beforeEach(() => {
  vi.spyOn(toast, 'show');
  window.history.replaceState(null, '', '/#/docs/note');
  installTestCloudUploadQueue();
  vi.stubGlobal('fetch', () => {
    throw new Error('the Desktop drop reached the network');
  });
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.mocked(toast.show).mockRestore();
  __resetCacheForTests();
  switchBrainScope({ brainPath: null });
  __resetCloudUploadQueueForTests();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const png = () => new File([assetBytes('png')], 'shot.png', { type: 'image/png' });

describe('a Desktop folder upload refused after the person left the page', () => {
  test('a parked page keeps its editor, and the refusal shows its notice', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const page = mountPage(SMALL_PAGE);
    host.answer(() => {
      page.leave();
      return { ok: false, reason: 'disk' };
    });

    await uploadAndInsert(png(), page.editor, page.editor.state.selection.from);

    expect(host.writes).toHaveLength(1);
    expect(page.editor.isDestroyed).toBe(false);
    expect(noticeTitles('error')).toEqual(['The file could not be saved. Try again.']);
  });

  test.each<{ name: string; answer: () => CloudAssetWriteResult; title: string }>([
    {
      name: 'a disk refusal',
      answer: () => ({ ok: false, reason: 'disk' }),
      title: 'The file could not be saved. Try again.',
    },
    {
      name: 'a failed write call',
      answer: () => {
        throw new Error('ipc channel closed');
      },
      title: 'Upload failed',
    },
    {
      name: 'a case-clash name refusal',
      answer: () => ({
        ok: false,
        reason: 'name-refused',
        nameReason: 'case-clash',
        clashesWith: 'docs/Shot.png',
      }),
      title:
        'shot.png clashes with docs/Shot.png, whose name differs only by letter case or accents.',
    },
  ])('a page whose editor is destroyed on leave still shows $name', async ({ answer, title }) => {
    const host = showCloudBrainWithSyncedFolder();
    const page = mountPage(LARGE_PAGE);
    host.answer(() => {
      page.leave();
      return answer();
    });

    await uploadAndInsert(png(), page.editor, 0);

    expect(host.writes).toHaveLength(1);
    expect(page.editor.isDestroyed).toBe(true);
    expect(noticeTitles('error')).toEqual([title]);
  });
});

const DROPPED_PATH = 'docs/note.assets/shot.png';
const WRITTEN: CloudAssetWriteResult = { ok: true, path: DROPPED_PATH, deduped: false };

function reserveName(host: DesktopCloudHost, reservedPath: string) {
  host.emit({
    kind: 'created',
    relPath: DROPPED_PATH,
    root: 'folder',
    reservedPath,
    uploadId: 'u1',
    deduped: false,
  });
}

let pagesOpened = 0;

function openPageInTab() {
  pagesOpened += 1;
  const name = `page-${pagesOpened}`;
  const path = `docs/${name}.md`;
  onTestFinished(subscribeAssetUploadStatuses(() => undefined));
  const pool = new ProviderPool(3, 'ws://localhost:1/collab');
  onTestFinished(() => pool.dispose());
  pool.setActivityPaths(new Set([path]));
  pool.open(path);
  pool.setActive(path);
  onTestFinished(subscribePoolEviction(pool));
  const { provider } = pool.entries.get(path) ?? expect.unreachable('the page opened');
  const ydoc = provider.document;
  const container = document.createElement('div');
  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  const entry = mountTiptapEditor({
    documentPath: path,
    container,
    sizeStats: SMALL_PAGE,
    factory: (element) => {
      const editor = new Editor({
        element,
        extensions: [
          ...sharedExtensions,
          Collaboration.configure({ document: ydoc }),
          uploadDecoration,
        ],
      });
      setEditorPath(editor, path);
      return { editor, ydoc, ytext: ydoc.getText('source'), provider };
    },
  });
  const owner = {};
  claimTiptapEditor(entry, owner);
  entry.editor.commands.insertContent('body');
  const { schema } = entry.editor;
  return {
    name,
    path,
    pool,
    editor: entry.editor,
    saved: () =>
      JSON.stringify(yXmlFragmentToProseMirrorRootNode(ydoc.getXmlFragment('default'), schema)),
    closeTab: () => {
      pool.closeTab(path);
      releaseTiptapEditor(entry, owner);
    },
  };
}

describe('a Desktop folder upload saved after the person left the page', () => {
  test('closing the tab still links the file, then closes the page', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const page = openPageInTab();
    host.answer(() => {
      page.closeTab();
      reserveName(host, DROPPED_PATH);
      return WRITTEN;
    });

    await uploadAndInsert(png(), page.editor, page.editor.state.selection.from);

    expect(page.saved()).toContain('/docs/note.assets/shot.png');
    expect(page.editor.isDestroyed).toBe(true);
    expect(page.pool.has(page.path)).toBe(false);
    expect(linkNotices()).toEqual([]);
  });

  test('closing the tab while the cloud picks the file name links the name it picks', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const page = openPageInTab();
    host.answer(WRITTEN);
    const upload = uploadAndInsert(png(), page.editor, page.editor.state.selection.from);
    await vi.waitFor(() => expect(host.leases).toHaveLength(1));

    page.closeTab();
    reserveName(host, 'docs/note.assets/shot 2.png');
    await upload;

    expect(page.saved()).toContain('/docs/note.assets/shot 2.png');
    expect(page.pool.has(page.path)).toBe(false);
  });

  test('reopening the page before the link lands keeps the page open', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const page = openPageInTab();
    host.answer(() => {
      page.closeTab();
      page.pool.open(page.path);
      reserveName(host, DROPPED_PATH);
      return WRITTEN;
    });

    await uploadAndInsert(png(), page.editor, page.editor.state.selection.from);

    expect(page.saved()).toContain('/docs/note.assets/shot.png');
    expect(page.pool.has(page.path)).toBe(true);
    expect(page.editor.isDestroyed).toBe(false);
  });

  test('closing the tab after dropping two files links both before the page closes', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const page = openPageInTab();
    const second = Promise.withResolvers<CloudAssetWriteResult>();
    host.answer(({ file }) =>
      file.name === 'second.csv'
        ? second.promise
        : { ok: true, path: 'docs/note.assets/first.csv', deduped: true },
    );
    const at = page.editor.state.selection.from;
    const first = uploadAndInsert(new File(['a'], 'first.csv'), page.editor, at);
    const last = uploadAndInsert(new File(['b'], 'second.csv'), page.editor, at);

    page.closeTab();
    await first;
    expect(page.pool.has(page.path)).toBe(true);
    second.resolve({ ok: true, path: 'docs/note.assets/second.csv', deduped: true });
    await last;

    expect(page.saved()).toContain('/docs/note.assets/first.csv');
    expect(page.saved()).toContain('/docs/note.assets/second.csv');
    expect(page.pool.has(page.path)).toBe(false);
  });

  test('closing the tab once every file is linked closes the page at once', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const page = openPageInTab();
    host.answer(() => {
      reserveName(host, DROPPED_PATH);
      return WRITTEN;
    });
    await uploadAndInsert(png(), page.editor, page.editor.state.selection.from);

    page.closeTab();

    expect(page.pool.has(page.path)).toBe(false);
    expect(page.editor.isDestroyed).toBe(true);
  });

  test('a page renamed before the link lands says the file was not linked and where it is', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const page = openPageInTab();
    host.answer(async () => {
      await page.pool.renameAndClearPersistence(page.path, `docs/renamed-${page.name}.md`);
      return WRITTEN;
    });

    await uploadAndInsert(png(), page.editor, page.editor.state.selection.from);

    expect(page.editor.isDestroyed).toBe(true);
    expect(linkNotices()).toEqual([
      {
        title: `The link to shot.png wasn't added to ${page.name}`,
        description: 'The file is at docs/note.assets/shot.png',
      },
    ]);
  });

  test('an image dropped in a table cell, which cannot hold one, says where the file is', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const page = openPageInTab();
    page.editor.commands.insertContent(
      '<table><tr><th>Item</th></tr><tr><td>one</td></tr></table>',
    );
    let cell = 0;
    page.editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'one') cell = pos;
    });
    host.answer(() => {
      reserveName(host, DROPPED_PATH);
      return WRITTEN;
    });

    await uploadAndInsert(png(), page.editor, cell);

    expect(page.saved()).not.toContain('shot.png');
    expect(page.editor.view.dom.querySelector('.image-upload-skeleton')).toBeNull();
    expect(linkNotices()).toEqual([
      {
        title: `The link to shot.png wasn't added to ${page.name}`,
        description: 'The file is at docs/note.assets/shot.png',
      },
    ]);
  });
});
