import { describe, expect, test, vi } from 'vitest';
import { waitForSavedWork } from '../lib/install-stale-tab-reload-prompt';
import {
  both,
  type ClaimStep,
  type Edit,
  type LookupStep,
  openDeviceBrain,
  pageInBothForms,
} from './device-brain.test-helper';
import type { ProviderPool } from './provider-pool.test-helper';
import * as recoveredEdits from './recovered-edits';
import { ReplayOutboxTimeoutError } from './replay-outbox';

const addLine: Edit = ({ source }) => source.insert(source.length, ' and mine');
const addStart: Edit = ({ source }) => source.insert(0, 'theirs: ');
const clearSource: Edit = ({ source }) => source.delete(0, source.length);
const clearParagraph: Edit = ({ paragraph }) => paragraph.delete(0, paragraph.length);
const rewriteWord: Edit = ({ source }) => {
  source.delete('saved '.length, 'page'.length);
  source.insert('saved '.length, 'note');
};
const typeInParagraph: Edit = ({ paragraph }) => paragraph.insert(paragraph.length, '!');
const deleteWordInSource: Edit = ({ source }) => source.delete(0, 'saved '.length);
const deleteLetterInParagraph: Edit = ({ paragraph }) => paragraph.delete(paragraph.length - 1, 1);

const timedOut = (outcome: Promise<unknown>, withdrawn: boolean) =>
  new ReplayOutboxTimeoutError('consume', 'the page', outcome, () => withdrawn);

const KEPT_BY = ['another window', 'this window', 'an earlier version of the app'] as const;

async function brainWithSavedEdit(keptBy: (typeof KEPT_BY)[number], edit: Edit) {
  const brain = await openDeviceBrain('saved page', {
    copies: keptBy === 'this window' ? 'none yet' : 'kept',
  });
  const { window } = brain;
  if (keptBy === 'an earlier version of the app') {
    const keepForNextServer = (change: Edit) => brain.saveEditOf(brain.server, change, false);
    await keepForNextServer(edit);
    return { brain, window, later: { keepForNextServer } };
  }
  const later = await brain.anotherWindow();
  if (keptBy === 'this window') {
    window.sync();
    await window.replayed();
  }
  const keeper = keptBy === 'this window' ? window : await brain.anotherWindow();
  await keeper.keepForNextServer(edit);
  return { brain, window, later };
}

test('a saved edit comes back once, though the server answers twice and the page opens again', async () => {
  const brain = await openDeviceBrain('saved page');
  const other = await brain.anotherWindow();
  await other.keepForNextServer(addLine);

  brain.window.receivePage();
  brain.window.sync();
  await brain.window.replayed();
  brain.window.deliver();
  expect(brain.window.text().source).toBe('saved page and mine');
  expect(await brain.savedEdit()).toBeNull();

  const reopened = await brain.reopen();
  expect(reopened.text().source).toBe('saved page and mine');
  expect(brain.serverText().source).toBe('saved page and mine');
});

test.for<[string, string, boolean]>([
  ['both show it', 'saved page and mine', true],
  ['the second leaves one of an earlier version of the app to the first', 'saved page', false],
])(
  'of two windows about to bring back one saved edit, %s, a reload goes on, and the page has it once',
  async ([, shown, withLineage]) => {
    const brain = await openDeviceBrain('saved page');
    await brain.saveEditOf(brain.server, addLine, withLineage);
    const claim = brain.holdClaim('before');
    brain.window.sync();
    await brain.window.reaches(claim);
    const first = await brain.reopen();
    expect(first.text().source).toBe('saved page and mine');

    const reload = waitForSavedWork(brain.window.pool, 5_000);
    claim.resume();
    await brain.window.replayed();
    expect(brain.window.text().source).toBe(shown);
    brain.window.deliver();
    expect(await reload).toBe('saved');

    first.deliver();
    brain.window.receivePage();
    expect(brain.window.text().source).toBe('saved page and mine');
    expect(brain.serverText().source).toBe('saved page and mine');
  },
);

test('a reload waits while the page takes a saved edit, until the server has it', async () => {
  const brain = await openDeviceBrain('saved page');
  await brain.saveEditOf(brain.server, addLine, false);
  const claim = brain.holdClaim();
  brain.window.sync();
  await brain.window.reaches(claim);
  expect(brain.window.text().source).toBe('saved page');
  expect(brain.window.pool.hasUnsavedWork()).toBe(true);
  const reload = waitForSavedWork(brain.window.pool, 5_000);

  claim.resume();
  await brain.window.replayed();
  expect(brain.window.pool.hasUnsavedWork()).toBe(true);
  brain.window.deliver();

  expect(await reload).toBe('saved');
  expect(brain.serverText().source).toBe('saved page and mine');
});

test('a saved edit this device can no longer read leaves the page as the server has it', async () => {
  const brain = await openDeviceBrain('saved page');
  await brain.saveUnreadableEdit();

  brain.window.sync();
  await brain.window.replayed();

  expect(brain.window.text()).toEqual(both('saved page'));
  expect(brain.window.pool.hasUnsavedWork()).toBe(false);
  expect(await brain.savedEdit()).toBeNull();
});

const OLDER = 'an earlier version of the app';
test.for<[string, (typeof KEPT_BY)[number], string, ClaimStep]>([
  ['aborts', OLDER, 'saved page', () => Promise.reject(new Error('aborted'))],
  ['aborts', 'another window', '', () => Promise.reject(new Error('aborted'))],
  ['aborts', 'this window', '', () => Promise.reject(new Error('aborted'))],
  [
    'times out and is withdrawn',
    OLDER,
    'saved page',
    () => Promise.reject(timedOut(Promise.resolve(false), true)),
  ],
  [
    'times out and then aborts',
    OLDER,
    'saved page',
    () => Promise.reject(timedOut(Promise.reject(new Error('aborted late')), false)),
  ],
])(
  'when taking a saved deletion %s, the page takes it once Home is asked for, and Home waits for it (kept by %s)',
  async ([, keptBy, shownBefore, claim]) => {
    const { brain, window } = await brainWithSavedEdit(keptBy, clearSource);
    brain.onNextClaim(claim);
    window.sync();
    await window.replayed();
    expect(window.text().source).toBe(shownBefore);
    expect(await brain.savedEdit()).not.toBeNull();
    expect(window.awaitsServer(), 'a property written now lands in text about to go').toBe(true);

    expect(await brain.goHome()).toBe('the brain');
    expect(brain.notice()).toBe('Waiting to sync');
    await window.replayed();
    expect(window.text().source).toBe('');
    expect(await brain.savedEdit()).toBeNull();
    window.deliver();
    expect(window.awaitsServer()).toBe(false);
    expect(await brain.goHome()).toBe('Home');
  },
);

test.for<[string, (claim: () => ReturnType<ClaimStep>) => ReturnType<ClaimStep>]>([
  ['took it', (claim) => claim()],
  ['lost it to another window', (claim) => claim().then(claim)],
])(
  'when taking a saved deletion times out while it commits, Home waits to learn that the page %s, and shows it',
  async ([, finish]) => {
    const brain = await openDeviceBrain('saved page');
    const other = await brain.anotherWindow();
    await other.keepForNextServer(clearSource);
    const committed = Promise.withResolvers<void>();
    brain.onNextClaim((claim) =>
      Promise.reject(
        timedOut(
          committed.promise.then(() => finish(claim)),
          false,
        ),
      ),
    );
    const { window } = brain;
    window.sync();
    let committing = true;
    const deviceIsBusy: LookupStep = (read) =>
      committing ? Promise.reject(new Error('the lookup timed out')) : read();
    brain.onNextLookup(deviceIsBusy);
    brain.onNextLookup(deviceIsBusy);

    for (const attempt of ['Home', 'Home again']) {
      expect(await brain.goHome(), attempt).toBe('the brain');
      expect(brain.notice()).toBe('Waiting to sync');
    }
    expect(window.awaitsServer()).toBe(true);

    committing = false;
    committed.resolve();
    await window.replayed();
    expect(window.text().source).toBe('');
    window.deliver();
    expect(window.awaitsServer()).toBe(false);
    expect(await brain.goHome()).toBe('Home');
  },
);

test.for(KEPT_BY)(
  'an edit kept by %s comes back together with one saved just before the page takes it',
  async (keptBy) => {
    const { brain, window, later } = await brainWithSavedEdit(keptBy, addLine);
    brain.onNextClaim(async (claim) => {
      await later.keepForNextServer(addStart);
      return claim();
    });

    window.sync();
    await window.replayed();

    expect(window.text().source).toBe('theirs: saved page and mine');
    expect(await brain.savedEdit()).toBeNull();
    window.deliver();
    expect(brain.serverText().source).toBe('theirs: saved page and mine');
    expect(window.pool.documentPathsUncommitted()).toEqual([]);
  },
);

test('a saved edit of a page that was replaced is offered as a copy, and an edit of the new page saved just before that comes back', async () => {
  const brain = await openDeviceBrain('saved page');
  const other = await brain.anotherWindow();
  await brain.saveEditOf(pageInBothForms('replaced page', 'lineage-earlier'), addLine);
  brain.onNextClaim(async (claim) => {
    await other.keepForNextServer(addStart);
    return claim();
  });

  brain.window.sync();
  await brain.window.replayed();

  expect(new Set(await brain.copies())).toEqual(
    new Set([
      { markdown: 'replaced page and mine', reason: 'document-changed' },
      { markdown: 'replaced page\n', reason: 'document-changed' },
    ]),
  );
  expect(brain.window.text().source).toBe('theirs: saved page');
  expect(await brain.savedEdit()).toBeNull();
});

describe('an edit saved here for an earlier page of the same name, when this page is to be saved for the next server', () => {
  const TOO_LARGE = 'x'.repeat(1024 * 1024 + 1);
  const earlierPage = () => pageInBothForms('earlier page', 'lineage-earlier');
  const saveForNextServer = async ({ pool }: { pool: ProviderPool }) => {
    pool.setExpectedServerInstanceId('server-two');
    await pool.awaitMismatchSettled();
  };
  const brainWithoutCopies = () =>
    openDeviceBrain('saved page', {
      peekStoredLineageEpoch: () => Promise.reject(new Error('storage did not open')),
    });

  test.for<[string, Edit, string, ReturnType<typeof both>, readonly string[]]>([
    [
      'makes room and is offered as a copy',
      addStart,
      ' and mine',
      { source: 'saved page and mine', paragraph: 'saved page' },
      ['theirs: earlier page', 'earlier page\n'],
    ],
    [
      'stays when this page is too large to be saved, which is then offered',
      addStart,
      TOO_LARGE,
      { source: 'theirs: earlier page', paragraph: 'earlier page' },
      [`saved page${TOO_LARGE}`],
    ],
    [
      'stays when it emptied the whole page, which no copy can hold, and the words typed here are offered',
      (forms) => {
        clearSource(forms);
        clearParagraph(forms);
      },
      ' and mine',
      both(''),
      ['saved page and mine'],
    ],
    [
      'stays when it emptied the visual text, which no copy can hold, and the words typed here are offered',
      clearParagraph,
      ' and mine',
      { source: 'earlier page', paragraph: '' },
      ['saved page and mine'],
    ],
  ])('%s', async ([, earlier, typed, saved, offered]) => {
    const brain = await brainWithoutCopies();
    brain.window.sync();
    await brain.saveEditOf(earlierPage(), earlier);
    brain.window.edit(({ source }) => source.insert(source.length, typed));

    await saveForNextServer(brain.window);

    expect(await brain.savedEdit()).toEqual(saved);
    expect((await brain.copies()).map(({ markdown }) => markdown).sort()).toEqual(
      [...offered].sort(),
    );
  });

  test('is offered with what its window adds while the copy of it is being saved', async () => {
    const brain = await brainWithoutCopies();
    brain.window.sync();
    const page = earlierPage();
    await brain.saveEditOf(page, addStart);
    brain.window.edit(addLine);
    const save = recoveredEdits.saveRecoveredEdit;
    vi.spyOn(recoveredEdits, 'saveRecoveredEdit').mockImplementationOnce(async (...args) => {
      await brain.saveEditOf(page, ({ source }) => source.insert(source.length, ', later'));
      return save(...args);
    });

    await saveForNextServer(brain.window);

    expect((await brain.savedEdit())?.source).toBe('saved page and mine');
    expect((await brain.copies()).map(({ markdown }) => markdown)).toContain(
      'theirs: earlier page, later',
    );
  });
});

test('an edit this window kept comes back though an edit of another page took its place on this device, and that one is offered as a copy', async () => {
  const { brain, window } = await brainWithSavedEdit('this window', addLine);
  await brain.saveEditOf(pageInBothForms('another page', 'lineage-two'), addStart);

  window.sync();
  await window.replayed();

  expect(window.text().source).toBe('saved page and mine');
  expect(await brain.copies()).toContainEqual({
    markdown: 'theirs: another page',
    reason: 'document-changed',
  });
  expect(await brain.savedEdit()).toBeNull();
});

const original = both('saved page');

test.for<[string, readonly Edit[], readonly string[], ReturnType<typeof both>]>([
  ['added text as a copy', [addLine], ['saved page and mine'], original],
  [
    'an edit in each editor as two copies',
    [deleteWordInSource, deleteLetterInParagraph],
    ['page', 'saved pag\n'],
    original,
  ],
  ['a deletion for the next opening', [clearSource], [], { ...original, source: '' }],
  [
    'an emptied source and an edited paragraph for the next opening',
    [clearSource, typeInParagraph],
    [],
    { source: '', paragraph: 'saved page!' },
  ],
  [
    'an emptied paragraph and an edited source for the next opening',
    [clearParagraph, addLine],
    [],
    { source: 'saved page and mine', paragraph: '' },
  ],
])(
  'a page closed after it took an edit saved by an earlier version of the app and before it showed it keeps %s',
  async ([, edits, copies, reopenedText]) => {
    const brain = await openDeviceBrain('saved page');
    for (const edit of edits) await brain.saveEditOf(brain.server, edit, false);
    const claim = brain.holdClaim();
    brain.window.sync();
    expect(await brain.window.reaches(claim)).toBe(true);

    brain.window.pool.close(brain.documentPath);
    claim.resume();
    await brain.window.replayed();

    const reopened = await brain.reopen();
    expect(reopened.text()).toEqual(reopenedText);
    expect((await brain.copies()).map(({ markdown }) => markdown).sort()).toEqual(copies);
    expect(await brain.savedEdit()).toBeNull();
  },
);

test('a page shows a saved edit before it has taken it, and still has it when it closes right after', async () => {
  const brain = await openDeviceBrain('saved page');
  for (const edit of [deleteWordInSource, typeInParagraph])
    await brain.saveEditOf(brain.server, edit);
  const claim = brain.holdClaim();
  brain.window.sync();
  await brain.window.reaches(claim);
  const edited = { source: 'page', paragraph: 'saved page!' };
  expect(brain.window.text()).toEqual(edited);

  brain.window.pool.close(brain.documentPath);
  claim.resume();
  await brain.window.replayed();

  const reopened = await brain.reopen();
  expect(reopened.text()).toEqual(edited);
  expect(await brain.savedEdit()).toBeNull();
});

test('a page closed after it took a saved deletion gives it back beside an edit saved meanwhile', async () => {
  const brain = await openDeviceBrain('saved page');
  const first = await brain.anotherWindow();
  const later = await brain.anotherWindow();
  await first.keepForNextServer(clearSource);
  const claim = brain.holdClaim();
  brain.window.sync();
  await brain.window.reaches(claim);
  await later.keepForNextServer(typeInParagraph);

  brain.window.pool.close(brain.documentPath);
  claim.resume();
  await brain.window.replayed();

  const reopened = await brain.reopen();
  expect(reopened.text()).toEqual({ source: '', paragraph: 'saved page!' });
});

test('a page closed before it takes a saved edit leaves it for the next opening', async () => {
  const brain = await openDeviceBrain('saved page');
  const other = await brain.anotherWindow();
  await other.keepForNextServer(addLine);
  const claim = brain.holdClaim('before');
  brain.window.sync();
  await brain.window.reaches(claim);

  brain.window.pool.close(brain.documentPath);
  claim.resume();
  await brain.window.replayed();

  const reopened = await brain.reopen();
  expect(reopened.text().source).toBe('saved page and mine');
  expect(await brain.copies()).toEqual([]);
});

type Brain = Awaited<ReturnType<typeof openDeviceBrain>>;
const nothing = () => {};
const anotherDeviceClearsThePage = (brain: Brain) => {
  brain.changeOnServer(clearSource);
  brain.changeOnServer(clearParagraph);
};

test.for<{
  readonly what: string;
  readonly saved: readonly Edit[];
  readonly meanwhile: (brain: Brain) => void | Promise<void>;
  readonly shown: ReturnType<typeof both>;
}>([
  {
    what: 'a rewritten word comes back once',
    saved: [rewriteWord],
    meanwhile: nothing,
    shown: { ...original, source: 'saved note' },
  },
  {
    what: 'a line the server already took is not taken back',
    saved: [addLine],
    meanwhile: async (brain) => {
      await brain.sendSavedEditToServer();
      brain.changeOnServer(({ paragraph }) => paragraph.insert(paragraph.length, ' and mine'));
    },
    shown: both('saved page and mine'),
  },
  {
    what: 'a typed character survives another device clearing the page, whose text stays gone',
    saved: [clearSource, typeInParagraph],
    meanwhile: anotherDeviceClearsThePage,
    shown: { source: '', paragraph: '!' },
  },
  {
    what: 'an emptied source does not bring back the page another device cleared',
    saved: [clearSource],
    meanwhile: anotherDeviceClearsThePage,
    shown: both(''),
  },
  {
    what: 'an emptied paragraph does not bring back the page another device cleared',
    saved: [clearParagraph],
    meanwhile: anotherDeviceClearsThePage,
    shown: both(''),
  },
])(
  'of an edit saved by an earlier version of the app, $what',
  async ({ saved, meanwhile, shown }) => {
    const brain = await openDeviceBrain('saved page');
    for (const edit of saved) await brain.saveEditOf(brain.server, edit, false);
    await meanwhile(brain);

    brain.window.sync();
    await brain.window.replayed();
    brain.window.deliver();

    expect(brain.window.text()).toEqual(shown);
    expect(brain.serverText()).toEqual(shown);
    expect(await brain.savedEdit()).toBeNull();
  },
);
