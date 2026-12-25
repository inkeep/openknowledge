import { beforeEach, describe, expect, test, vi } from 'vitest';
import { EditorStage, type EditorWindow, type Host } from './editor-windows.test-helper';
import { showRecoveredEdit } from './recovered-edits-notice';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(showRecoveredEdit).mockClear();
});

type Name = 'first' | 'second';

const NOTHING = { copy: null, queue: null };
const EARLIER_PAGE_WITH_TYPING = 'earlier page\nEARLIER TYPING\n';

const linesOf = (text: string) =>
  text
    .split('\n')
    .filter((line) => line !== '')
    .sort();

const pageWith = (...typed: string[]) => ['saved', ...typed].sort();

function stageWithPage(host: Host): EditorStage {
  const stage = new EditorStage(host);
  stage.serve(stage.from, 'saved\n', 'moved page');
  return stage;
}

async function openInTwoWindows(host: Host, typing: readonly Name[]) {
  const stage = stageWithPage(host);
  const windows = { first: stage.window(), second: stage.window() };
  await windows.first.open(stage.from);
  await windows.second.open(stage.from);
  for (const name of typing) await windows[name].type(stage.from, `TYPED IN ${name}\n`);
  return { stage, windows, ...windows };
}

async function followAndOpen(window: EditorWindow, stage: EditorStage) {
  await window.followMove();
  await window.open(stage.to);
}

function crash(...windows: EditorWindow[]) {
  for (const window of windows) window.end();
}

async function leaveTypingOfAnEarlierPage(stage: EditorStage, as: 'stored copy' | 'queued typing') {
  const place = as === 'stored copy' ? stage.to : `earlier-${stage.from}`;
  stage.serve(place, 'earlier page\n', 'earlier page');
  const window = stage.window();
  await window.open(place);
  await window.type(place, 'EARLIER TYPING\n');
  if (place !== stage.to) await window.followMove(place, stage.to);
  crash(window);
}

async function windowThatTakesTheTypingButHasYetToStoreIt(stage: EditorStage) {
  const window = stage.window();
  const storing = window.stopBefore((steps) => steps.at(-1) === 'open the copy at the new place');
  await window.open(stage.to);
  await storing.reached;
  expect((await stage.storedAt(stage.to)).queue).toBeNull();
  return { window, storesIt: storing.goOn };
}

async function whatALaterWindowFinds(stage: EditorStage) {
  const later = stage.window();
  await later.open(stage.to);
  return {
    page: linesOf(later.text(stage.to)),
    recoveryCopies: await stage.recoveryCopies(),
    atTheOldPlace: await stage.storedAt(stage.from),
  };
}

interface Orders {
  readonly prepare: () => Promise<{
    stage: EditorStage;
    first: EditorWindow;
    second: EditorWindow;
  }>;
  readonly secondTurn?: (second: EditorWindow, stage: EditorStage) => Promise<void>;
  readonly meanwhile: (first: EditorWindow, stage: EditorStage) => Promise<void>;
  readonly ending?: 'the second goes on' | 'the second crashes too';
  readonly afterwards?: (stage: EditorStage) => Promise<void>;
  readonly check: (stage: EditorStage, where: string) => Promise<void>;
}

async function whereverTheSecondWindowStops({
  prepare,
  secondTurn = followAndOpen,
  meanwhile,
  ending = 'the second goes on',
  afterwards,
  check,
}: Orders) {
  for (let step = 1; ; step += 1) {
    const { stage, first, second } = await prepare();
    stage.moveOnServer();
    const stop = second.stopAtStorageStep(step);
    const done = secondTurn(second, stage).then(() => 'done');
    if ((await Promise.race([stop.reached, done])) === 'done') {
      expect(step).toBeGreaterThan(1);
      return;
    }
    await meanwhile(first, stage);
    crash(first);
    if (ending === 'the second goes on') {
      stop.goOn();
      await done;
      await stage.answer(second);
    }
    await afterwards?.(stage);
    crash(second);
    await check(stage, `stopped before step ${step}: ${second.storageSteps.at(-1)}`);
    stage.close();
  }
}

const followsOnly = (window: EditorWindow) => window.followMove();

describe.each<Host>(['desktop', 'cloud'])('a page open in two windows is moved, %s', (host) => {
  for (const order of [
    'first follows, first opens, second follows, second opens',
    'first follows, second follows, first opens, second opens',
    'first follows, second follows, second opens, first opens',
  ])
    for (const typing of [[], ['first'], ['second'], ['first', 'second']] as const)
      test(`typing in ${typing.join(' and ') || 'neither'} stays in the page, as does later typing: ${order}`, async () => {
        const { stage, windows, first, second } = await openInTwoWindows(host, typing);
        stage.moveOnServer();
        for (const turn of order.split(', ')) {
          const [name, action] = turn.split(' ') as [Name, 'follows' | 'opens'];
          await (action === 'follows' ? windows[name].followMove() : windows[name].open(stage.to));
        }
        await first.type(stage.to, 'TYPED LATER\n');
        crash(first, second);

        expect(await whatALaterWindowFinds(stage)).toEqual({
          page: pageWith('TYPED LATER', ...typing.map((name) => `TYPED IN ${name}`)),
          recoveryCopies: [],
          atTheOldPlace: NOTHING,
        });
        expect(showRecoveredEdit).not.toHaveBeenCalled();
      });

  for (const [turn, meanwhile] of [
    ['follows', followsOnly],
    ['follows and opens the page', followAndOpen],
  ] as const) {
    for (const typing of [['first'], ['second'], ['first', 'second']] as const)
      test(`typing in ${typing.join(' and ')} stays in the page wherever the second window stops while the first ${turn}, then crashes`, async () => {
        await whereverTheSecondWindowStops({
          prepare: () => openInTwoWindows(host, typing),
          meanwhile,
          check: async (stage, where) => {
            expect(await whatALaterWindowFinds(stage), where).toEqual({
              page: pageWith(...typing.map((name) => `TYPED IN ${name}`)),
              recoveryCopies: [],
              atTheOldPlace: NOTHING,
            });
          },
        });
      });

    test(`typing is found again wherever the second window crashes while the first ${turn}, then crashes`, async () => {
      await whereverTheSecondWindowStops({
        prepare: () => openInTwoWindows(host, ['first', 'second']),
        meanwhile,
        ending: 'the second crashes too',
        check: async (stage, where) => {
          const { page, recoveryCopies } = await whatALaterWindowFinds(stage);
          const found = [page, ...recoveryCopies.map(linesOf)].flat();
          expect(found, where).toEqual(
            expect.arrayContaining(['TYPED IN first', 'TYPED IN second']),
          );
        },
      });
    });

    for (const leftover of ['stored copy', 'queued typing'] as const)
      test(`an earlier page's ${leftover} at the new place is offered once and stays out of the page wherever the second window stops while the first ${turn}, then crashes`, async () => {
        await whereverTheSecondWindowStops({
          prepare: async () => {
            const opened = await openInTwoWindows(host, ['first']);
            await leaveTypingOfAnEarlierPage(opened.stage, leftover);
            return opened;
          },
          meanwhile,
          check: async (stage, where) => {
            expect(await whatALaterWindowFinds(stage), where).toEqual({
              page: pageWith('TYPED IN first'),
              recoveryCopies: [EARLIER_PAGE_WITH_TYPING],
              atTheOldPlace: NOTHING,
            });
          },
        });
      });

    test(`an earlier page still open at the new place in the second window makes room for the moved page after the first ${turn}`, async () => {
      const { stage, first, second } = await openInTwoWindows(host, []);
      stage.serve(stage.to, 'earlier page\n', 'earlier page');
      await second.open(stage.to);
      await second.type(stage.to, 'EARLIER TYPING\n');
      second.pool.setActive(stage.from);
      await first.type(stage.from, 'TYPED IN first\n');
      stage.moveOnServer();
      await meanwhile(first, stage);
      crash(first);
      await second.hide();
      await second.followMove();

      expect(stage.window().pool.documentPathsWithPendingEdits()).toEqual([stage.to]);
      await second.open(stage.to);
      expect(linesOf(second.text(stage.to))).toEqual(pageWith('TYPED IN first'));
      crash(second);
      expect(await whatALaterWindowFinds(stage)).toEqual({
        page: pageWith('TYPED IN first'),
        recoveryCopies: [EARLIER_PAGE_WITH_TYPING],
        atTheOldPlace: NOTHING,
      });
    });
  }

  test('typing stays in the page when the window that took it from the queue crashes before storing it, as this one had read it too', async () => {
    const { stage, first, second } = await openInTwoWindows(host, ['first']);
    stage.moveOnServer();
    await first.followMove();
    await second.followMove();
    const takingIt = second.stopBefore(
      (steps) => steps.filter((step) => step === 'open the queue at the new place').length === 2,
    );
    const opening = second.open(stage.to);
    await takingIt.reached;
    const other = await windowThatTakesTheTypingButHasYetToStoreIt(stage);
    expect(linesOf(other.window.text(stage.to))).toEqual(pageWith('TYPED IN first'));
    crash(first, other.window);
    takingIt.goOn();
    await opening;
    await stage.answer(second);
    crash(second);

    expect(await whatALaterWindowFinds(stage)).toEqual({
      page: pageWith('TYPED IN first'),
      recoveryCopies: [],
      atTheOldPlace: NOTHING,
    });
  });

  test('typing whose queued entry has changed is found again wherever the second window stops while another takes it and crashes before storing it', async () => {
    await whereverTheSecondWindowStops({
      prepare: async () => {
        const opened = await openInTwoWindows(host, ['first']);
        const { stage, first, second } = opened;
        await second.followMove();
        await stage.deliverToOldPlace(first, stage.markMovedOnServer());
        await first.followMove();
        return opened;
      },
      secondTurn: (second, stage) => second.open(stage.to),
      meanwhile: async (_first, stage) => {
        crash((await windowThatTakesTheTypingButHasYetToStoreIt(stage)).window);
      },
      check: async (stage, where) => {
        const { page, recoveryCopies } = await whatALaterWindowFinds(stage);
        expect([page, ...recoveryCopies.map(linesOf)].flat(), where).toContain('TYPED IN first');
      },
    });
  });

  test('typing leaves no recovery copy wherever the second window stops while another takes the queued entry, with more typing in it, and stores it later', async () => {
    let other: Awaited<ReturnType<typeof windowThatTakesTheTypingButHasYetToStoreIt>>;
    await whereverTheSecondWindowStops({
      prepare: async () => {
        const opened = await openInTwoWindows(host, ['first']);
        const { stage, first, second } = opened;
        await second.followMove();
        await first.type(stage.from, 'TYPED LATE\n');
        await first.followMove();
        return opened;
      },
      secondTurn: (second, stage) => second.open(stage.to),
      meanwhile: async (_first, stage) => {
        other = await windowThatTakesTheTypingButHasYetToStoreIt(stage);
      },
      afterwards: async (stage) => {
        other.storesIt();
        await stage.answer(other.window);
        crash(other.window);
      },
      check: async (stage, where) => {
        expect(await whatALaterWindowFinds(stage), where).toEqual({
          page: pageWith('TYPED IN first', 'TYPED LATE'),
          recoveryCopies: [],
          atTheOldPlace: NOTHING,
        });
      },
    });
  });

  test('typing stored at the old place while the second window clears it stays in the page', async () => {
    await whereverTheSecondWindowStops({
      prepare: () => openInTwoWindows(host, []),
      secondTurn: followsOnly,
      meanwhile: (first, stage) => first.type(stage.from, 'TYPED LATE\n'),
      check: async (stage, where) => {
        expect(await whatALaterWindowFinds(stage), where).toEqual({
          page: pageWith('TYPED LATE'),
          recoveryCopies: [],
          atTheOldPlace: NOTHING,
        });
      },
    });
  });

  test('typing at the old place joins the page that the same window already shows at the new place', async () => {
    const { stage, first, second } = await openInTwoWindows(host, ['second']);
    stage.moveOnServer();
    await second.open(stage.to);
    const shown = second.entry(stage.to);
    second.pool.setActive(stage.from);
    await followAndOpen(second, stage);

    expect(second.entry(stage.to)).toBe(shown);
    expect(linesOf(second.text(stage.to))).toEqual(pageWith('TYPED IN second'));
    crash(first, second);
    expect(await whatALaterWindowFinds(stage)).toEqual({
      page: pageWith('TYPED IN second'),
      recoveryCopies: [],
      atTheOldPlace: NOTHING,
    });
  });

  test('a window that shows the page at the new place still counts as replaying when its move asks for a second replay', async () => {
    const { stage, first, second } = await openInTwoWindows(host, ['first']);
    stage.moveOnServer();
    await first.followMove();
    crash(first);
    const takingIt = second.stopBefore(
      (steps) =>
        steps.includes('open the recovery copies') &&
        steps.at(-1) === 'open the queue at the new place',
    );
    const opening = second.open(stage.to);
    await takingIt.reached;
    second.pool.setActive(stage.from);
    await second.type(stage.from, 'TYPED LATE\n');
    await second.followMove();
    expect(second.pool.hasPendingReplay()).toBe(true);

    takingIt.goOn();
    await opening;
    await second.open(stage.to);
    expect(second.pool.hasPendingReplay()).toBe(false);
    expect(linesOf(second.text(stage.to))).toEqual(pageWith('TYPED IN first', 'TYPED LATE'));
  });

  test("typing that the first window queued stays in the page when the second shows the new place before it has loaded, with an earlier page's typing in memory", async () => {
    const { stage, first, second } = await openInTwoWindows(host, ['first', 'second']);
    const earlierPlace = `earlier-${stage.from}`;
    stage.serve(earlierPlace, 'earlier page\n', 'earlier page');
    await second.open(earlierPlace);
    await second.type(earlierPlace, 'EARLIER TYPING\n');
    await second.followMove(earlierPlace, stage.to);
    await first.followMove();
    await second.open(stage.to, 'unreachable');
    stage.moveOnServer();
    await second.followMove();
    crash(first, second);

    expect(await whatALaterWindowFinds(stage)).toEqual({
      page: pageWith('TYPED IN first', 'TYPED IN second'),
      recoveryCopies: [EARLIER_PAGE_WITH_TYPING],
      atTheOldPlace: NOTHING,
    });
  });

  test('typing queued at the old place joins the page that a window shows at the new place, though it has not loaded the old one', async () => {
    const stage = new EditorStage(host);
    const placeBefore = `before-${stage.from}`;
    stage.serve(placeBefore, 'saved\n', 'moved page');
    const typing = stage.window();
    await typing.open(placeBefore);
    await typing.type(placeBefore, 'TYPED\n');
    stage.moveOnServer(placeBefore, stage.from);
    await typing.followMove(placeBefore, stage.from);
    crash(typing);
    const window = stage.window();
    await window.open(stage.from, 'unreachable');
    stage.moveOnServer();
    await window.open(stage.to);
    const shown = window.entry(stage.to);
    window.pool.setActive(stage.from);
    await followAndOpen(window, stage);

    expect(window.entry(stage.to)).toBe(shown);
    expect(linesOf(window.text(stage.to))).toEqual(pageWith('TYPED'));
  });

  test('typing that both windows queue at a place the page has left again is kept, wherever the second window stops', async () => {
    const placeBefore = (stage: EditorStage) => `before-${stage.from}`;
    await whereverTheSecondWindowStops({
      prepare: async () => {
        const stage = new EditorStage(host);
        stage.serve(placeBefore(stage), 'saved\n', 'moved page');
        const first = stage.window();
        const second = stage.window();
        await first.open(placeBefore(stage));
        await second.open(placeBefore(stage));
        await second.type(placeBefore(stage), 'TYPED IN second\n');
        stage.moveOnServer(placeBefore(stage), stage.from);
        await second.followMove(placeBefore(stage), stage.from);
        return { stage, first, second };
      },
      meanwhile: async (first, stage) => {
        await first.type(placeBefore(stage), 'TYPED IN first\n');
        await first.followMove(placeBefore(stage), stage.from);
      },
      check: async (stage, where) => {
        const { page, recoveryCopies, atTheOldPlace } = await whatALaterWindowFinds(stage);
        const kept = new Set([...page, ...linesOf(atTheOldPlace.queue ?? '')]);
        expect([...kept].sort(), where).toEqual(pageWith('TYPED IN first', 'TYPED IN second'));
        expect(recoveryCopies, where).toEqual([]);
      },
    });
  });

  test('typing both windows queued for an earlier page at the new place is offered whole', async () => {
    const { stage, first, second } = await openInTwoWindows(host, []);
    const earlierPlace = `earlier-${stage.from}`;
    stage.serve(earlierPlace, 'earlier page\n', 'earlier page');
    await first.open(earlierPlace);
    await second.open(earlierPlace);
    await second.type(earlierPlace, 'EARLIER TYPING\n');
    await second.followMove(earlierPlace, stage.to);
    await first.type(earlierPlace, 'MORE EARLIER TYPING\n');
    await first.followMove(earlierPlace, stage.to);
    crash(first);
    stage.moveOnServer();
    await followAndOpen(second, stage);
    crash(second);

    const { recoveryCopies, ...rest } = await whatALaterWindowFinds(stage);
    expect(rest).toEqual({ page: pageWith(), atTheOldPlace: NOTHING });
    expect(recoveryCopies.map(linesOf)).toEqual([
      ['EARLIER TYPING', 'MORE EARLIER TYPING', 'earlier page'],
    ]);
  });

  test('a copy that another window has just made at the new place is left to it, wherever the second window stops', async () => {
    await whereverTheSecondWindowStops({
      prepare: async () => {
        const opened = await openInTwoWindows(host, []);
        await leaveTypingOfAnEarlierPage(opened.stage, 'stored copy');
        return opened;
      },
      secondTurn: followsOnly,
      meanwhile: (_first, stage) => stage.replaceCopyWithOneJustMade(stage.to),
      check: async (stage, where) => {
        expect(await stage.storedAt(stage.to), where).toEqual({ copy: '', queue: null });
      },
    });
  });

  test('typing that goes on in an earlier page while its window makes room for the moved page is offered, wherever the window has got to', async () => {
    for (let step = 1; ; step += 1) {
      const { stage, second: window } = await openInTwoWindows(host, []);
      const earlierPlace = `earlier-${stage.from}`;
      stage.serve(earlierPlace, 'earlier page\n', 'earlier page');
      const other = stage.window();
      await other.open(earlierPlace);
      await other.type(earlierPlace, 'EARLIER TYPING\n');
      stage.moveOnServer(earlierPlace, stage.to);
      await window.open(stage.to);
      window.pool.setActive(stage.from);
      await other.followMove(earlierPlace, stage.to);
      crash(other);
      stage.moveOnServer();
      const stop = window.stopAtStorageStep(step);
      const followed = window.followMove();
      await Promise.race([stop.reached, followed]);
      if (!window.pool.has(stage.to)) {
        expect(step).toBeGreaterThan(1);
        return;
      }
      await window.type(stage.to, 'TYPED MEANWHILE\n');
      stop.goOn();
      await followed;
      crash(window);

      const { page, recoveryCopies } = await whatALaterWindowFinds(stage);
      const where = `stopped before step ${step}: ${window.storageSteps.at(-1)}`;
      expect(page, where).toEqual(pageWith());
      expect(recoveryCopies.flatMap(linesOf), where).toEqual(
        expect.arrayContaining(['EARLIER TYPING', 'TYPED MEANWHILE']),
      );
      stage.close();
    }
  });

  test.each(['open', 'closed', 'only queued'] as const)(
    "an earlier page's copy is gone from the new place before the moved page opens there: page %s in the window that follows",
    async (page) => {
      const stage = new EditorStage(host);
      const placeBefore = `before-${stage.from}`;
      stage.serve(placeBefore, 'saved\n', 'moved page');
      if (page !== 'only queued') stage.moveOnServer(placeBefore, stage.from);
      const typedAt = page === 'only queued' ? placeBefore : stage.from;
      const typing = stage.window();
      await typing.open(typedAt);
      await typing.type(typedAt, 'TYPED\n');
      if (page === 'only queued') {
        stage.moveOnServer(placeBefore, stage.from);
        await typing.followMove(placeBefore, stage.from);
      }
      const follower = page === 'open' ? typing : stage.window();
      if (follower !== typing) crash(typing);
      await leaveTypingOfAnEarlierPage(stage, 'stored copy');
      stage.moveOnServer();
      await follower.followMove();

      expect(await stage.storedAt(stage.to)).toEqual({ copy: null, queue: 'saved\nTYPED\n' });
      expect(await stage.storedAt(stage.from)).toEqual(NOTHING);
      expect(await stage.recoveryCopies()).toEqual([EARLIER_PAGE_WITH_TYPING]);
    },
  );

  test.each([
    [
      'its window opens the page',
      (window: EditorWindow, stage: EditorStage) => window.open(stage.to),
    ],
    [
      'its window leaves after the server refused edits',
      (window: EditorWindow) => window.act(() => window.pool.keepRefusedEdits()),
    ],
  ] as const)(
    'a clear of the new place that a stalled window held up leaves the moved page there when it is tried again as %s',
    async (_, triesAgain) => {
      const { stage, first, second } = await openInTwoWindows(host, ['first']);
      await leaveTypingOfAnEarlierPage(stage, 'stored copy');
      const stalled = await stage.connectionToCopy(stage.to);
      stage.moveOnServer();
      const following = second.followMove().then(
        () => 'followed',
        () => 'gave up',
      );
      await stage.answer(second);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await following).toBe('gave up');
      stalled.close();
      await followAndOpen(first, stage);
      await triesAgain(second, stage);
      crash(first, second);

      const { page, recoveryCopies } = await whatALaterWindowFinds(stage);
      expect(page).toEqual(pageWith('TYPED IN first'));
      expect(recoveryCopies).toEqual([EARLIER_PAGE_WITH_TYPING]);
    },
  );

  test('typing in the moved page is saved where an older version of the app left a database without stores, which a stalled window still holds open', async () => {
    const { stage, first } = await openInTwoWindows(host, []);
    const stalled = await stage.connectionToCopy(stage.to);
    stage.moveOnServer();
    await first.followMove();
    stalled.close();
    await first.open(stage.to);
    await first.type(stage.to, 'TYPED LATER\n');

    expect(await stage.storedAt(stage.to)).toEqual({ copy: 'saved\nTYPED LATER\n', queue: null });
  });

  test('a window that never loaded the page leaves what the other one stored at the new place', async () => {
    const stage = stageWithPage(host);
    const first = stage.window();
    const second = stage.window();
    await second.open(stage.from, 'unreachable');
    await first.open(stage.from);
    await first.type(stage.from, 'TYPED IN first\n');
    stage.moveOnServer();
    await followAndOpen(first, stage);
    await second.followMove();
    crash(first, second);

    expect(await whatALaterWindowFinds(stage)).toEqual({
      page: pageWith('TYPED IN first'),
      recoveryCopies: [],
      atTheOldPlace: NOTHING,
    });
  });

  test.each(['stored copy', 'queued typing'] as const)(
    "typing in a page that never loaded and an earlier page's %s at its new place are each offered once",
    async (leftover) => {
      const stage = stageWithPage(host);
      const window = stage.window();
      await window.open(stage.from, 'unreachable');
      await window.type(stage.from, 'TYPED BEFORE LOADING\n');
      await leaveTypingOfAnEarlierPage(stage, leftover);
      stage.moveOnServer();
      await followAndOpen(window, stage);
      crash(window);

      const { recoveryCopies, ...rest } = await whatALaterWindowFinds(stage);
      expect(rest).toEqual({ page: pageWith(), atTheOldPlace: NOTHING });
      expect(recoveryCopies.sort()).toEqual(['TYPED BEFORE LOADING\n', EARLIER_PAGE_WITH_TYPING]);
    },
  );

  test.each([
    ['had loaded', 'answers', EARLIER_PAGE_WITH_TYPING],
    ['had not loaded either', 'unreachable', 'EARLIER TYPING\n'],
  ] as const)(
    'typing in a page that never loaded stays apart from what its window queued at the new place for an earlier page that %s',
    async (_, server, earlierTyping) => {
      const stage = stageWithPage(host);
      const window = stage.window();
      const earlierPlace = `earlier-${stage.from}`;
      stage.serve(earlierPlace, 'earlier page\n', 'earlier page');
      await window.open(earlierPlace, server);
      await window.type(earlierPlace, 'EARLIER TYPING\n');
      await window.followMove(earlierPlace, stage.to);
      await window.open(stage.from, 'unreachable');
      await window.type(stage.from, 'TYPED BEFORE LOADING\n');
      stage.moveOnServer();
      await followAndOpen(window, stage);
      crash(window);

      const { recoveryCopies, ...rest } = await whatALaterWindowFinds(stage);
      expect(rest).toEqual({ page: pageWith(), atTheOldPlace: NOTHING });
      expect(recoveryCopies.sort()).toEqual([earlierTyping, 'TYPED BEFORE LOADING\n'].sort());
    },
  );

  test('typing in a page that loads while it is being moved is in the page or offered, never both, whichever moment it loads in', async () => {
    let timesInThePage = 0;
    for (let step = 1; ; step += 1) {
      const stage = stageWithPage(host);
      const window = stage.window();
      await window.open(stage.from, 'unreachable');
      await window.type(stage.from, 'TYPED BEFORE LOADING\n');
      const stop = window.stopAtStorageStep(step);
      const followed = window.followMove().then(() => 'done');
      if ((await Promise.race([stop.reached, followed])) === 'done') break;
      await stage.answer(window);
      stage.moveOnServer();
      stop.goOn();
      await followed;
      await window.open(stage.to);
      crash(window);

      const { page, recoveryCopies } = await whatALaterWindowFinds(stage);
      const where = `loaded before step ${step}: ${window.storageSteps.at(-1)}`;
      if (page.includes('TYPED BEFORE LOADING')) timesInThePage += 1;
      expect(
        [page, ...recoveryCopies.map(linesOf)].flat().filter((line) => line.startsWith('TYPED')),
        where,
      ).toEqual(['TYPED BEFORE LOADING']);
      stage.close();
    }
    expect(timesInThePage).toBeGreaterThan(0);
  });

  test.each([
    { server: 'the server never got it', gotIt: false },
    { server: 'the server got it', gotIt: true },
  ])(
    'typing is in the page at the new place before its safety copy is saved, and stands there once after a crash right then, $server',
    async ({ gotIt }) => {
      const stage = stageWithPage(host);
      const window = stage.window();
      await window.open(stage.from);
      await window.type(stage.from, 'TYPED BEFORE THE MOVE\n');
      stage.moveOnServer();
      await window.followMove();
      const saving = window.stopBefore((steps) => steps.at(-1) === 'open the recovery copies');
      void window.open(stage.to);
      await saving.reached;
      expect(linesOf(window.text(stage.to))).toEqual(pageWith('TYPED BEFORE THE MOVE'));
      if (gotIt) stage.takeTypingFrom(window);
      crash(window);

      expect(await whatALaterWindowFinds(stage)).toEqual({
        page: pageWith('TYPED BEFORE THE MOVE'),
        recoveryCopies: [],
        atTheOldPlace: NOTHING,
      });
    },
  );

  test('a page that is closed while it looks up its queued typing takes none of it, and the typing waits for the next window', async () => {
    const stage = stageWithPage(host);
    const typing = stage.window();
    await typing.open(stage.from);
    await typing.type(stage.from, 'TYPED BEFORE THE MOVE\n');
    stage.moveOnServer();
    await typing.followMove();
    crash(typing);
    const window = stage.window();
    const lookingUp = window.stopBefore(
      (steps) => steps.at(-1) === 'open the queue at the new place',
    );
    void window.open(stage.to);
    await lookingUp.reached;
    const { document } = window.entry(stage.to).provider;
    await window.closeTab(stage.to);
    lookingUp.goOn();
    await stage.answer(window);

    expect(linesOf(document.getText('source').toString())).toEqual(pageWith());
    expect(await whatALaterWindowFinds(stage)).toEqual({
      page: pageWith('TYPED BEFORE THE MOVE'),
      recoveryCopies: [],
      atTheOldPlace: NOTHING,
    });
  });

  test('typing that was taken back after the move leaves nothing to offer when the server makes the page anew', async () => {
    const stage = stageWithPage(host);
    const window = stage.window();
    await window.open(stage.from);
    await window.type(stage.from, 'TYPED BEFORE THE MOVE\n');
    stage.moveOnServer();
    await followAndOpen(window, stage);
    await window.takeBack(stage.to, 'TYPED BEFORE THE MOVE\n');
    crash(window);
    stage.serve(stage.to, 'made anew\n', 'another lineage');

    expect(await whatALaterWindowFinds(stage)).toEqual({
      page: ['made anew'],
      recoveryCopies: [],
      atTheOldPlace: NOTHING,
    });
  });

  test('typing that goes on in a page that never loaded is offered once, wherever its move has got to', async () => {
    for (let step = 1; ; step += 1) {
      const stage = stageWithPage(host);
      const window = stage.window();
      await window.open(stage.from, 'unreachable');
      await window.type(stage.from, 'TYPED BEFORE LOADING\n');
      stage.moveOnServer();
      const stop = window.stopAtStorageStep(step);
      const followed = window.followMove();
      await Promise.race([stop.reached, followed]);
      if (!window.pool.has(stage.from)) {
        expect(step).toBeGreaterThan(1);
        return;
      }
      await window.type(stage.from, 'TYPED MEANWHILE\n');
      stop.goOn();
      await followed;
      await window.open(stage.to);
      crash(window);

      const { recoveryCopies, ...rest } = await whatALaterWindowFinds(stage);
      const where = `stopped before step ${step}: ${window.storageSteps.at(-1)}`;
      expect(rest, where).toEqual({ page: pageWith(), atTheOldPlace: NOTHING });
      expect(recoveryCopies, where).toEqual(['TYPED BEFORE LOADING\nTYPED MEANWHILE\n']);
      stage.close();
    }
  });

  test('after a crash a later window knows that the page waits to be sent, and shows its typing while the server is away', async () => {
    const { stage, first, second } = await openInTwoWindows(host, ['first']);
    stage.moveOnServer();
    await followAndOpen(first, stage);
    await second.followMove();
    crash(first, second);
    const later = stage.window();

    expect(later.pool.documentPathsWithPendingEdits()).toEqual([stage.to]);
    await later.open(stage.to, 'unreachable');
    expect(linesOf(later.text(stage.to))).toEqual(pageWith('TYPED IN first'));
  });

  test("the server's own mark for the move is nobody's typing, wherever the second window stops when it arrives", async () => {
    let mark: Uint8Array = new Uint8Array();
    await whereverTheSecondWindowStops({
      prepare: async () => {
        const opened = await openInTwoWindows(host, []);
        mark = opened.stage.markMovedOnServer();
        return opened;
      },
      secondTurn: followsOnly,
      meanwhile: (first, stage) => stage.deliverToOldPlace(first, mark),
      check: async (stage, where) => {
        expect(await stage.storedAt(stage.to), where).toEqual(NOTHING);
        expect(await whatALaterWindowFinds(stage), where).toEqual({
          page: pageWith(),
          recoveryCopies: [],
          atTheOldPlace: NOTHING,
        });
      },
    });
  });
});

test.each<Host>(['desktop', 'cloud'])(
  'typing that another %s window stores for an earlier page is offered when a new page takes its place, wherever the new one stops',
  async (host) => {
    let stored = 0;
    for (let step = 1; ; step += 1) {
      const stage = new EditorStage(host);
      stage.serve(stage.to, 'earlier page\n', 'earlier page');
      const earlier = stage.window();
      await earlier.open(stage.to);
      const creating = stage.window();
      creating.pool.holdUntilCreated(stage.to);
      await creating.open(stage.to, 'unreachable');
      stage.serve(stage.to, 'new page\n', 'new page');
      const stop = creating.stopAtStorageStep(step);
      creating.act(() => creating.pool.releaseCreated(stage.to));
      const answered = stage.answer(creating).then(() => 'answered');
      if ((await Promise.race([stop.reached, answered])) === 'answered') break;
      await earlier.type(stage.to, 'EARLIER TYPING\n');
      crash(earlier);
      const isStored = (await stage.storedAt(stage.to)).copy === EARLIER_PAGE_WITH_TYPING;
      if (isStored) stored += 1;
      stop.goOn();
      await stage.answer(creating);
      crash(creating);

      const { page, recoveryCopies } = await whatALaterWindowFinds(stage);
      const where = `stopped before step ${step}: ${creating.storageSteps.at(-1)}`;
      expect(page, where).toEqual(['new page']);
      if (isStored) expect(recoveryCopies, where).toEqual([EARLIER_PAGE_WITH_TYPING]);
      stage.close();
    }
    expect(stored).toBeGreaterThan(0);
  },
);
