import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { SyncNotTextError, SyncPageOpenError, SyncPageSizeError } from './document-refusals';
import {
  closeFromServer,
  localCopyOf,
  loseConnection,
  type OpenPage,
  openSavedCopy,
  openSavedPage,
  openTab,
  reconnect,
  recoveredCopies,
  refuse,
  reopened,
  showPage,
  type Tab,
  textKeptOnDevice,
  textOf,
  type,
} from './provider-pool-tab.test-helper';
import { saveRecoveredEdit } from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import {
  deliver,
  receivePageFromServer,
  serverAuthenticationFrame,
  serverPage,
} from './server-frames.test-helper';
import { SyncAccessError } from './sync-promise';

vi.mock('./recovered-edits', { spy: true });
vi.mock('./recovered-edits-notice', { spy: true });

const { saveRecoveredEdit: saveNow } =
  await vi.importActual<typeof import('./recovered-edits')>('./recovered-edits');

const {
  documentNotText,
  documentOpenFailed,
  documentOpenTooLarge,
  editAccessRequired,
  permissionDenied,
  residentLimit,
} = COLLABORATION_REJECTION;

const deleteSaved = (page: OpenPage) => page.provider.document.getText('source').delete(0, 6);
const typeWords = (page: OpenPage) => type(page, 'Typed 😀. ');

function paragraph(text: string): Y.XmlElement {
  const element = new Y.XmlElement('paragraph');
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

function pageWith(...paragraphs: string[]): Y.Doc {
  const page = serverPage(`${paragraphs.join('\n\n')}\n`);
  page.getXmlFragment('default').push(paragraphs.map(paragraph));
  return page;
}

describe('unsent words in a page the server refuses', () => {
  test.each([documentOpenTooLarge, documentNotText, editAccessRequired])(
    '%s: they are offered as a recovered copy, and the saved page opens again',
    async (reason) => {
      const tab = openTab();
      const page = await openSavedPage(tab);
      typeWords(page);

      refuse(page, reason);

      const again = await reopened(tab, page);
      const words = 'Typed 😀. Saved text.';
      expect(await recoveredCopies(tab, page)).toEqual([
        { markdown: words, reason: 'edit-refused' },
      ]);
      expect(showRecoveredEdit).toHaveBeenCalledWith(
        tab.scope,
        expect.objectContaining({ markdown: words }),
      );
      receivePageFromServer(again.provider, serverPage('Saved text.'));
      expect(textOf(again)).toBe('Saved text.');
      expect(tab.pool.getActive()).toBe(again);
      expect(again.collaborationError).toBeUndefined();
    },
  );

  test.each([
    ['typed', typeWords, 'Typed 😀. Saved text.'],
    ['deleted', deleteSaved, 'text.'],
  ])(
    'words %s after its connection closed are offered when the file is no longer text',
    async (_, edit, words) => {
      const tab = openTab();
      const page = await openSavedPage(tab, { documentPath: 'src/main.ts' });
      closeFromServer(page, 'Reset Connection');
      edit(page);

      refuse(page, documentNotText);

      await reopened(tab, page);
      expect(await recoveredCopies(tab, page)).toEqual([
        { markdown: words, reason: 'edit-refused' },
      ]);
    },
  );

  test('are offered as they stood in each editor when source and formatted text differ', async () => {
    const tab = openTab();
    const page = await openSavedPage(tab, { server: pageWith('First.', 'Second.') });
    type(page, 'Typed in the source.\n\n');
    page.provider.document.getXmlFragment('default').delete(1, 1);

    refuse(page, documentOpenTooLarge);

    await reopened(tab, page);
    expect((await recoveredCopies(tab, page)).map(({ markdown }) => markdown).sort()).toEqual([
      'First.\n',
      'Typed in the source.\n\nFirst.\n\nSecond.\n',
    ]);
  });

  test('typed as formatted text, before the page has a copy on this device, are offered once and without the saved source', async () => {
    const tab = openTab({ server: null });
    const page = await openSavedPage(tab, { server: pageWith('First.') });
    page.provider.document.getXmlFragment('default').push([paragraph('Typed.')]);

    refuse(page, editAccessRequired);

    await reopened(tab, page);
    expect(await recoveredCopies(tab, page)).toEqual([
      { markdown: 'First.\n\nTyped.\n', reason: 'edit-refused' },
    ]);
  });

  test('are offered once although the page is tried again while they are being saved, which leaves its connection closed', async () => {
    const started = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    onTestFinished(() => saving.resolve());
    vi.mocked(saveRecoveredEdit).mockImplementationOnce(async (...args) => {
      started.resolve();
      await saving.promise;
      return saveNow(...args);
    });
    const tab = openTab({ server: null });
    const page = await openSavedPage(tab);
    typeWords(page);
    refuse(page, documentNotText);
    await started.promise;
    expect(page.provider.isAttached).toBe(false);

    tab.pool.recycle(page.documentPath);

    expect(tab.pool.getActive() === page, 'the page is kept').toBe(true);
    expect(page.provider.isAttached).toBe(false);
    saving.resolve();
    await reopened(tab, page);
    expect(await recoveredCopies(tab, page)).toEqual([
      { markdown: 'Typed 😀. Saved text.', reason: 'edit-refused' },
    ]);
  });

  test('stay in the page, and in its copy on this device, when the recovered copy cannot be saved', async () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(saveRecoveredEdit).mockRejectedValueOnce(
      new DOMException('full', 'QuotaExceededError'),
    );
    const tab = openTab();
    const page = await openSavedPage(tab);
    typeWords(page);

    refuse(page, documentOpenTooLarge);

    await vi.waitFor(() =>
      expect(showRecoveryFailure).toHaveBeenCalledWith(
        page.documentPath,
        expect.any(AbortSignal),
        expect.any(Function),
      ),
    );
    await vi.waitFor(() => expect(page.syncState).toBe('disconnected'));
    expect(tab.pool.getActive()).toBe(page);
    expect(page.provider.isAttached).toBe(false);
    expect(tab.pool.hasUnsavedWork()).toBe(true);
    type(page, 'Typed after. ');
    expect(await textKeptOnDevice(tab, page)).toBe('Typed after. Typed 😀. Saved text.');
    expect(JSON.stringify(log.mock.calls)).not.toContain('Typed');
  });

  test.each([
    [
      'that had synced',
      async () => {
        const tab = openTab();
        return { tab, page: await openSavedPage(tab) };
      },
    ],
    ['opened from its copy on this device', openSavedCopy],
  ] as const)(
    'in a page %s are kept once, and leave this device with the page, when the brain is no longer open to this person',
    async (_, open) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { tab, page } = await open();
      const untouched = await openSavedPage(tab);
      typeWords(page);
      const copy = await localCopyOf(page);
      vi.spyOn(copy, 'clearData').mockRejectedValueOnce(new Error('storage blocked'));

      await expect(tab.pool.keepRefusedEdits()).rejects.toThrow('storage blocked');
      await tab.pool.keepRefusedEdits();

      expect(await recoveredCopies(tab, page)).toEqual([
        { markdown: 'Typed 😀. Saved text.', reason: 'edit-refused' },
      ]);
      expect(tab.pool.openPaths()).toEqual([untouched.documentPath]);
      expect(await textKeptOnDevice(tab, page)).toBe('');
    },
  );
});

const moments = {
  'as it first opens': async (tab: Tab) => showPage(tab),
  'with nothing unsent': (tab: Tab) => openSavedPage(tab),
  'while words wait to be sent': async (tab: Tab) => {
    const page = await openSavedPage(tab);
    typeWords(page);
    return page;
  },
  'as it reconnects with every word saved': async (tab: Tab) => {
    const page = await openSavedPage(tab);
    loseConnection(tab);
    typeWords(page);
    await reconnect(tab, page);
    loseConnection(tab);
    return page;
  },
  'as it reconnects with words typed offline': async (tab: Tab) => {
    const page = await openSavedPage(tab);
    loseConnection(tab);
    typeWords(page);
    return page;
  },
  'as its copy on this device, typed into, first connects': async ({ brain }: Tab) => {
    const { page } = await openSavedCopy({ brain });
    typeWords(page);
    return page;
  },
};

const shown = {
  'that it is too large': SyncPageSizeError,
  'that the server could not open it': SyncPageOpenError,
  'that it is not text': SyncNotTextError,
  'that it is not open to them': SyncAccessError,
};

test.each([
  ['as it first opens', documentOpenTooLarge, 'that it is too large'],
  ['as it first opens', documentOpenFailed, 'that the server could not open it'],
  ['as it first opens', documentNotText, 'that it is not text'],
  ['as it first opens', permissionDenied, 'that it is not open to them'],
  ['as it first opens', residentLimit, 'nothing new'],
  ['with nothing unsent', documentOpenTooLarge, 'that it is too large'],
  ['with nothing unsent', documentNotText, 'that it is not text'],
  ['with nothing unsent', editAccessRequired, 'nothing new'],
  ['with nothing unsent', permissionDenied, 'nothing new'],
  ['with nothing unsent', residentLimit, 'nothing new'],
  ['while words wait to be sent', residentLimit, 'nothing new'],
  ['as it reconnects with every word saved', documentNotText, 'that it is not text'],
  ['as it reconnects with words typed offline', documentOpenTooLarge, 'that it is too large'],
  [
    'as it reconnects with words typed offline',
    documentOpenFailed,
    'that the server could not open it',
  ],
  ['as it reconnects with words typed offline', residentLimit, 'nothing new'],
  [
    'as its copy on this device, typed into, first connects',
    documentOpenFailed,
    'that the server could not open it',
  ],
  [
    'as its copy on this device, typed into, first connects',
    permissionDenied,
    'that it is not open to them',
  ],
] as const)(
  'a page refused %s for %s keeps its text and tells its reader %s until it is let in',
  async (moment, reason, told) => {
    const tab = openTab();
    const page = await moments[moment](tab);
    const text = textOf(page);

    refuse(page, reason);

    if (told === 'nothing new') expect(page.collaborationError).toBeUndefined();
    else expect(page.collaborationError).toBeInstanceOf(shown[told]);
    expect(await recoveredCopies(tab, page)).toEqual([]);
    expect(page.provider.isAttached).toBe(true);
    expect(textOf(page)).toBe(text);
    deliver(page.provider, serverAuthenticationFrame(page.provider.effectiveName, 'read-write'));
    expect(page.collaborationError).toBeUndefined();
  },
);

test('words typed into the copy on this device before a refused connection are kept once when this person can no longer edit, and the page then says it is not open to them', async () => {
  const refreshEditAccess = vi.fn(async () => ({ canEdit: false, canComment: false }));
  const { tab, page } = await openSavedCopy({ refreshEditAccess }, pageWith('First.'));
  page.provider.document.getXmlFragment('default').push([paragraph('Typed.')]);

  refuse(page, documentOpenFailed);
  expect(refreshEditAccess).not.toHaveBeenCalled();
  refuse(page, permissionDenied);

  const again = await reopened(tab, page);
  expect(await recoveredCopies(tab, page)).toEqual([
    { markdown: 'First.\n\nTyped.\n', reason: 'edit-refused' },
  ]);
  refuse(again, permissionDenied);
  expect(again.collaborationError).toBeInstanceOf(SyncAccessError);
  expect(refreshEditAccess).toHaveBeenCalledOnce();
});
