import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core';
import { FRAGMENT_FORMAT_VERSION } from '@inkeep/openknowledge-core/protocol-version';
import { describe, expect, test, vi } from 'vitest';
import { localItem } from '../lib/browser-storage/web-storage';
import { peekStoredLineageEpoch, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import {
  brainOnThisComputer,
  claimOf,
  leave,
  localCopyOf,
  type OpenPage,
  openLoadingPage,
  openSavedCopy,
  openSavedPage,
  openTab,
  recoveredCopies,
  refuse,
  reopened,
  showCloudBrain,
  showPage,
  textOf,
  type,
} from './provider-pool-tab.test-helper';
import { receivePageFromServer, serverPage } from './server-frames.test-helper';

describe('what a page tells the server as it connects', () => {
  test('only the app version, for a page never opened here by someone not yet known', async () => {
    const page = showPage(openTab({ server: null }));

    expect(await claimOf(page)).toEqual({
      clientProtocolVersion: PROTOCOL_VERSION,
      clientFragmentFormat: FRAGMENT_FORMAT_VERSION,
      clientRuntimeVersion: expect.any(String),
      clientConnectionType: 'browser',
      collaborationRoleHint: 'page',
      understandsPageOpenLimit: true,
    });
  });

  test('who and which tab connects, the server this tab knows, and the version of the document it holds, also after a reload', async () => {
    const tab = openTab();
    const page = await openSavedPage(tab, { server: serverPage('Saved text.', 'version-one') });
    await leave(tab);

    const reloaded = openTab({ brain: tab.brain, server: 'server-two' });
    reloaded.pool.setTabIdentity({ principalId: 'pat', tabSessionId: 'tab-two' });

    expect(await claimOf(showPage(reloaded, page.documentPath))).toMatchObject({
      principalId: 'pat',
      tabSessionId: 'tab-two',
      expectedServerInstanceId: 'server-two',
      expectedDocLineageEpoch: 'version-one',
    });
  });

  test.each([
    { where: 'a brain on this computer', shows: () => {}, remembered: undefined, named: 'not' },
    { where: 'a Cloud brain', shows: showCloudBrain, remembered: 'document-one', named: 'also' },
  ])(
    'the ID of the page the server has sent it, as long as its tab is open, and $named of one it only remembers in $where',
    async ({ shows, remembered }) => {
      shows();
      const server = serverPage('Saved text.', 'version-one');
      server.getMap('lifecycle').set('docId', 'document-one');
      const { tab, page } = await openSavedCopy({}, server);
      const named = async (shown: OpenPage) => (await claimOf(shown)).expectedDocumentId;
      expect(await named(page)).toBe(remembered);

      receivePageFromServer(page.provider, server);
      expect(await named(page)).toBe('document-one');

      tab.pool.recycleAllEntries();
      expect(await named(await reopened(tab, page))).toBe('document-one');

      for (const other of ['one.md', 'two.md', 'three.md']) showPage(tab, other);
      expect(tab.pool.entries.has(page.documentPath)).toBe(false);
      expect(await named(showPage(tab, page.documentPath))).toBe('document-one');

      tab.pool.closeTab(page.documentPath);
      expect(await named(showPage(tab, page.documentPath))).toBe(remembered);
    },
  );

  test.each<[string, string, string?]>([
    [
      'by an app version without document IDs',
      '{"branch":"_unknown_","epochs":{"a.md":"old"}}',
      'old',
    ],
    ['by an app version that kept one per Git branch', '{"branch":"main","epochs":{"a.md":"old"}}'],
    ['as an empty version', '{"branch":"_unknown_","epochs":{"a.md":""}}'],
    ['in a broken file', '{'],
  ])('the version of the document recorded %s, if it can be read', async (_, record, version) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tab = openTab();
    localItem('doc-lineage-epochs-v1', tab.brain.storageScope)?.write(record);

    const claim = await claimOf(showPage(tab, 'a.md'));

    expect(claim.expectedDocLineageEpoch).toBe(version);
  });
});

describe('a page deleted and made again under its name', () => {
  test('opens without the old text when the server refuses the old version', async () => {
    const { tab, page } = await openSavedCopy();

    refuse(page, 'doc-lineage-mismatch');

    const again = await reopened(tab, page);
    expect((await claimOf(again)).expectedDocLineageEpoch).toBeUndefined();
    receivePageFromServer(again.provider, serverPage('New page.', 'version-two'));
    await localCopyOf(again);
    expect(textOf(again)).toBe('New page.');
    expect(tab.pool.getActive()).toBe(again);
    expect(await recoveredCopies(tab, page)).toEqual([]);
  });

  test('opens without the old text when this device lost its record of the version', async () => {
    const { tab: earlier, page: old } = await openSavedCopy();
    await leave(earlier);
    localStorage.clear();
    const tab = openTab({ brain: earlier.brain });
    const server = serverPage('New page.', 'version-two');
    receivePageFromServer((await openLoadingPage(tab, old.documentPath)).provider, server);

    const page = await vi.waitFor(() => {
      const shown = tab.pool.getActive();
      if (shown?.kind !== 'active' || shown.persistence === null) throw new Error('No copy yet');
      return shown;
    });
    await localCopyOf(page);
    receivePageFromServer(page.provider, server);

    expect(textOf(page)).toBe('New page.');
  });
});

test('a page whose version record was lost shows its unsent words only once the server confirms the version', async () => {
  const brain = brainOnThisComputer();
  const server = serverPage('Saved text.', 'version-one');
  const earlier = openTab({ brain });
  const written = await openSavedPage(earlier, { server });
  type(written, 'Typed offline. ');
  await leave(earlier);
  localStorage.clear();

  const tab = openTab({ brain });
  const page = showPage(tab, written.documentPath);
  await peekStoredLineageEpoch({
    ...tab.scope,
    branch: UNKNOWN_BRANCH_SENTINEL,
    documentPath: page.documentPath,
  });
  expect(textOf(page)).toBe('');
  receivePageFromServer(page.provider, server);
  await localCopyOf(page);

  expect(textOf(page)).toBe('Typed offline. Saved text.');
});

test.each([
  ['moved', 'rename-redirect:folder/new:name.md'],
  ['deleted', 'doc-deleted'],
])('a page %s elsewhere tells the window, and its version is forgotten', async (change, reason) => {
  const tab = openTab();
  const heard = vi.fn();
  tab.pool.setOnRenameRedirect(heard);
  tab.pool.setOnDocDeleted(heard);
  const page = await openSavedPage(tab);
  const unopened = showPage(tab);

  refuse(page, reason);
  refuse(unopened, reason);

  const news = ({ documentPath }: OpenPage, hadSynced: boolean) =>
    change === 'deleted'
      ? { documentPath, hadOpenProvider: true }
      : {
          fromDocumentPath: documentPath,
          toDocumentPath: 'folder/new:name.md',
          hadOpenProvider: true,
          hadSynced,
        };
  expect(heard.mock.calls).toEqual([[news(page, true)], [news(unopened, false)]]);
  const later = showPage(openTab({ brain: tab.brain }), page.documentPath);
  expect((await claimOf(later)).expectedDocLineageEpoch).toBeUndefined();
});
