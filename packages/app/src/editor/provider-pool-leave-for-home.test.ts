import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, onTestFinished, test, vi } from 'vitest';
import { registerCommentDraftFlush } from '../comments/comment-draft-lifecycle';
import { switchBrainScope } from '../lib/brain-scope';
import { saveBrainWorkBeforeSwitch } from '../lib/brain-session-ended';
import {
  type Edit,
  type Forms,
  type HomeMoment,
  openDeviceBrain,
} from './device-brain.test-helper';
import * as recoveredEdits from './recovered-edits';
import { currentRecoveryFailure } from './recovery-failure';

const addLine = ({ source }: Pick<Forms, 'source'>) =>
  source.insert(source.length, ' and a saved line');
const clearSource: Edit = ({ source }) => source.delete(0, source.length);

const deviceReadFails = async () => {
  throw new Error('IndexedDB failed');
};

type DeviceBrain = Awaited<ReturnType<typeof openDeviceBrain>>;

const LEAVE_FOR = {
  Home: async (brain: DeviceBrain) => (await brain.goHome()) === 'Home',
  'another brain': () => saveBrainWorkBeforeSwitch(),
};

test.for(['Home', 'another brain'] as const)(
  'an untouched page lets the window leave for %s once its first sync has found no saved edits',
  async (place) => {
    const brain = await openDeviceBrain('unchanged page');
    const lookup = brain.holdLookup();
    brain.window.sync();
    await brain.window.reaches(lookup);

    const left = LEAVE_FOR[place](brain);
    await nextTurn();
    lookup.resume();

    expect(await left).toBe(true);
    expect(brain.notice()).toBeNull();
  },
);

test('a page whose first sync finds a saved edit keeps the window from leaving for another brain', async () => {
  const brain = await openDeviceBrain('saved page');
  await brain.saveEditOf(brain.server, addLine);
  const lookup = brain.holdLookup();
  brain.window.sync();
  await brain.window.reaches(lookup);

  const left = saveBrainWorkBeforeSwitch();
  await nextTurn();
  lookup.resume();

  expect(await left).toBe(false);
  expect(brain.notice()).toBe('Waiting to sync');
});

test.for([
  ['Home', 'reads the edits saved for the page'],
  ['Home', 'checks another page'],
  ['Home', 'waits for other edits to be kept'],
  ['another brain', 'reads the edits saved for the page'],
  ['another brain', 'checks another page'],
] as const satisfies readonly (readonly [keyof typeof LEAVE_FOR, HomeMoment])[])(
  'the window leaves an untouched page for %s when the first sync of that page looks for saved edits while the departure %s',
  async ([place, moment]) => {
    const brain = await openDeviceBrain('unchanged page', { copies: 'none yet' });
    const { home: left, goOn } = await brain.leaveWhile(moment, () => LEAVE_FOR[place](brain));
    const lookup = brain.holdLookup();
    brain.window.sync();
    await brain.window.reaches(lookup);

    goOn();
    await nextTurn();
    lookup.resume();

    expect(await left).toBe(true);
  },
);

test('Home keeps no recovery copy of an untouched page whose first sync the server has not acknowledged', async () => {
  const brain = await openDeviceBrain('unchanged page', { copies: 'none yet' });
  brain.window.receivePage();
  expect(brain.window.page().provider.unsyncedChanges).toBe(1);

  expect(await brain.goHome()).toBe('Home');
  await brain.settled();
  expect(await brain.copies()).toEqual([]);
});

test.for([
  ['a saved edit', '', true],
  ['an edit saved by an earlier version of the app', 'saved page', false],
] as const)(
  'Home waits for %s until the server holds it',
  async ([, shownWhenTaken, withLineage]) => {
    const brain = await openDeviceBrain('saved page');
    await brain.saveEditOf(brain.server, clearSource, withLineage);
    const shown = brain.window;

    expect(await brain.goHome(), 'before the page has synced').toBe('the brain');
    expect(brain.notice()).toBe('Waiting to sync');

    const claim = brain.holdClaim();
    shown.sync();
    expect(await shown.reaches(claim), 'the page took the edit').toBe(true);
    expect(await brain.goHome(), 'just after the page took it').toBe('the brain');
    expect(shown.text().source).toBe(shownWhenTaken);

    claim.resume();
    await shown.replayed();
    expect(shown.text().source).toBe('');
    expect(await brain.goHome(), 'before the server has it').toBe('the brain');
    expect(brain.notice()).toBe('Waiting to sync');

    shown.deliver();
    expect(brain.serverText().source).toBe('');
    await vi.waitFor(() => expect(brain.notice()).toBeNull());
    expect(await brain.goHome()).toBe('Home');
  },
);

test.for([
  ['leaves with', 'has', 'Home'],
  ['stays with', 'does not have', 'the brain'],
] as const)(
  'Home %s words typed after a saved edit came back, when the server %s that edit',
  async ([, server, reached]) => {
    const brain = await openDeviceBrain('saved page');
    await brain.saveEditOf(brain.server, addLine);
    const save = recoveredEdits.saveRecoveredEdit;
    const copying = Promise.withResolvers<void>();
    const canBeCopied = Promise.withResolvers<void>();
    onTestFinished(() => canBeCopied.resolve());
    vi.spyOn(recoveredEdits, 'saveRecoveredEdit').mockImplementationOnce(async (...copy) => {
      copying.resolve();
      await canBeCopied.promise;
      return save(...copy);
    });

    brain.window.sync();
    await copying.promise;
    expect(brain.window.text().source).toBe('saved page and a saved line');
    if (server === 'has') brain.window.deliver();
    brain.window.edit(({ source }) => source.insert(source.length, ', typed since'));
    canBeCopied.resolve();
    await brain.window.replayed();

    expect(await brain.goHome()).toBe(reached);
    const reopened = await brain.reopen();
    expect(reopened.text().source).toBe('saved page and a saved line, typed since');
  },
);

test.for([
  ['reads the edits saved for the page', 'saved page and a saved line', addLine],
  ['waits for other edits to be kept', '', clearSource],
] as const)(
  'Home stays for an edit another window saves while Home %s',
  async ([moment, expected, edit]) => {
    const brain = await openDeviceBrain('saved page');
    const other = await brain.anotherWindow();
    const { home, goOn } = await brain.homeWhile(moment);
    await other.keepForNextServer(edit);
    brain.window.sync();
    goOn();

    expect(await home).toBe('the brain');
    expect(brain.notice()).toBe('Waiting to sync');
    await brain.window.replayed();
    expect(brain.window.text().source).toBe(expected);
    brain.window.deliver();
    expect(brain.serverText().source).toBe(expected);
    expect(await brain.goHome()).toBe('Home');
  },
);

test.for([
  ['find', 'reads the edits saved for the page', 'onNextLookup', true],
  ['take', 'waits for other edits to be kept', 'onNextClaim', false],
] as const)(
  'Home stays for a saved edit the page fails to %s while Home %s, and the page then shows it',
  async ([, moment, fail, withLineage]) => {
    const brain = await openDeviceBrain('saved page');
    const { home, goOn } = await brain.homeWhile(moment);
    await brain.saveEditOf(brain.server, addLine, withLineage);
    brain[fail](deviceReadFails);
    brain.window.sync();
    await brain.window.replayed();
    expect(brain.window.text().source).toBe('saved page');
    goOn();

    expect(await home).toBe('the brain');
    expect(brain.notice()).toBe('Waiting to sync');
    await brain.window.replayed();
    expect(brain.window.text().source).toBe('saved page and a saved line');
  },
);

test('Try again brings back a saved edit this device failed to read, and says when it is saved', async () => {
  const brain = await openDeviceBrain('saved page');
  const other = await brain.anotherWindow();
  await other.keepForNextServer(clearSource);
  expect(await brain.goHome()).toBe('the brain');
  brain.onNextLookup(deviceReadFails);
  brain.window.sync();
  await brain.window.replayed();
  expect(brain.window.text().source).toBe('saved page');

  brain.pressNoticeAction();
  await vi.waitFor(() => expect(brain.window.text().source).toBe(''));
  await brain.window.replayed();
  expect(brain.notice()).toBe('Waiting to sync');
  brain.window.deliver();

  await vi.waitFor(() =>
    expect(brain.notice()).toBe('Your edits are saved. Try leaving again to continue.'),
  );
});

const NOT_SAVED =
  'Your edits could not be saved on this device. Try again before closing this window, or your unsaved edits will be lost.';

test('Waiting to sync gives way to a warning when the saved edit is sent but another page has edits this device cannot keep', async () => {
  const brain = await openDeviceBrain('saved page', { copies: 'none yet' });
  const other = await brain.anotherWindow();
  await other.keepForNextServer(addLine);
  expect(await brain.goHome()).toBe('the brain');
  expect(brain.notice()).toBe('Waiting to sync');
  brain.openAnotherPage().source.insert(0, 'not saved anywhere');

  brain.window.sync();
  await brain.window.replayed();
  brain.window.deliver();

  await vi.waitFor(() => expect(brain.notice()).toBe(NOT_SAVED));
});

test.for([
  ['stays and warns', 'still shows that brain', NOT_SAVED],
  ['says nothing', 'shows another brain by then', null],
] as const)(
  'Home %s when this device cannot read the edits saved for a page and the window %s',
  async ([, shows, notice]) => {
    const brain = await openDeviceBrain('saved page');
    brain.onNextLookup(async () => {
      if (shows === 'shows another brain by then')
        switchBrainScope({ brainPath: `/this-device/brn_${randomUUID()}` });
      return deviceReadFails();
    });

    expect(await brain.goHome()).toBe('the brain');
    expect(brain.notice()).toBe(notice);
  },
);

test.for([
  ['typed before the first sync', false, addLine, 'saved page'],
  ['deleted from the page the server sent', true, clearSource, ''],
] as const)(
  'Home stays with words %s that this device holds no copy of',
  async ([, synced, edit]) => {
    const brain = await openDeviceBrain('saved page', { copies: 'none yet' });
    if (synced) brain.window.sync();
    brain.window.edit(edit);

    expect(await brain.goHome()).toBe('the brain');
    expect(brain.notice()).toBe(NOT_SAVED);
  },
);

test.for([
  ['finds no older copy', 'Home'],
  ['fails', 'the brain'],
] as const)(
  'when the file does not have all of a page yet, Home waits for its copy on this device, whose lookup %s',
  async ([outcome, reached]) => {
    const storedCopy = Promise.withResolvers<string | null>();
    const brain = await openDeviceBrain('unchanged page', {
      peekStoredLineageEpoch: () => storedCopy.promise,
    });
    const { pool, page } = brain.window;
    brain.window.sync();
    await brain.window.replayed();
    pool.observeDiskAck(brain.documentPath, new Uint8Array([0]));
    expect(page().persistence).toBeNull();

    const home = brain.goHome();
    await nextTurn();
    if (outcome === 'fails') storedCopy.reject(new Error('IndexedDB failed'));
    else storedCopy.resolve(null);

    expect(await home).toBe(reached);
  },
);

test('Home stays when the text of a page without a copy on this device is deleted while Home waits for other edits', async () => {
  const brain = await openDeviceBrain('saved page', { copies: 'none yet' });
  brain.window.sync();
  await brain.window.replayed();
  const { home, goOn } = await brain.homeWhile('waits for other edits to be kept');
  brain.window.edit(clearSource);
  goOn();

  expect(await home).toBe('the brain');
  expect(brain.window.text().source).toBe('');
});

test('Home stays with a page opened and typed in while it waits for other edits to be kept', async () => {
  const brain = await openDeviceBrain('saved page');
  const { home, goOn } = await brain.homeWhile('waits for other edits to be kept');
  const opened = brain.openAnotherPage();
  opened.source.insert(0, 'new draft');
  goOn();

  expect(await home).toBe('the brain');
  expect(opened.source.toString()).toBe('new draft');
});

test('Home stays while the edits of a page closed during its wait cannot be kept on this device', async () => {
  const brain = await openDeviceBrain('unchanged page', { copies: 'none yet' });
  const { home, goOn } = await brain.homeWhile('waits for other edits to be kept');
  const lookup = brain.holdLookup();
  brain.window.sync();
  await brain.window.reaches(lookup);
  goOn();
  await nextTurn();
  const closed = brain.openAnotherPage();
  closed.source.insert(0, 'typed in the closed page');
  vi.spyOn(recoveredEdits, 'saveRecoveredEdit').mockRejectedValue(new Error('IndexedDB failed'));
  brain.window.pool.close(closed.path);
  lookup.resume();

  expect(await home).toBe('the brain');
  expect(currentRecoveryFailure()?.keepAgain).toBeTypeOf('function');
});

test('an edit another window saves while Home is leaving comes back when the page is opened again', async () => {
  const brain = await openDeviceBrain('saved page', { copies: 'none yet' });
  const other = await brain.anotherWindow();
  const home = await brain.goHome(async () => {
    await other.keepForNextServer(clearSource);
    brain.window.sync();
    await brain.window.replayed();
    return undefined;
  });
  expect(home).toBe('Home');

  const reopened = await brain.reopen();
  expect(reopened.text().source).toBe('');
  reopened.deliver();
  expect(brain.serverText().source).toBe('');
});

test('an edit another window saves while Home is leaving is shown when the window does not leave after all', async () => {
  const brain = await openDeviceBrain('saved page');
  const other = await brain.anotherWindow();
  const home = await brain.goHome(async () => {
    await other.keepForNextServer(clearSource);
    brain.window.sync();
    return 'blocked' as const;
  });
  expect(home).toBe('the brain');
  await brain.window.replayed();
  expect(brain.window.text().source).toBe('');
});

test('Home saves a comment that is being written before it leaves', async () => {
  const brain = await openDeviceBrain('unchanged page');
  let saved = false;
  let savedAtLeaving: boolean | undefined;
  onTestFinished(
    registerCommentDraftFlush(async () => {
      await nextTurn();
      saved = true;
    }),
  );

  await brain.goHome(() => {
    savedAtLeaving = saved;
    return undefined;
  });

  expect(savedAtLeaving).toBe(true);
});
