import { expect, test, vi } from 'vitest';
import { type BrowserWindow, openBrowser } from './browser-windows.test-helper';
import {
  CLEANUP_RETRY_MAX_MS,
  DRAIN_TIMEOUT_MS,
  PENDING_LEASE_MS,
  UNREADABLE_PASS_MAX_MS,
} from './pending-document-sync';

const NOTHING = { waiting: [], unreadable: [] };

type Scene = ReturnType<typeof openBrowser>;

function wordsLeftByClosedWindow({ openWindow }: Scene, seenBy: BrowserWindow): void {
  const closed = openWindow();
  closed.show('notes');
  closed.goOffline();
  closed.type('notes', 'from a closed window. ');
  expect(seenBy.status().waiting).toEqual(['notes']);
  closed.close();
}

test('a page waits from the first letter until the server has it, in this window’s status and in the record its other windows read', async () => {
  const { browser, server, openWindow, pass } = openBrowser();
  const window = openWindow();
  window.show('notes');
  window.answered = false;

  window.type('notes', 'typed');

  expect(window.reported).toEqual([{ waiting: ['notes'], unreadable: [] }]);
  expect(Object.keys(browser.waiting)).toEqual(['notes']);
  await pass(PENDING_LEASE_MS * 2);
  expect(window.status().waiting).toEqual(['notes']);

  window.answer();
  await pass(100);

  expect(server.text('notes')).toBe('typed');
  expect(window.reported.at(-1)).toEqual(NOTHING);
  expect(browser.waiting).toEqual({});
  window.close();
  expect(browser.waiting).toEqual({});
});

test('a window leaves words to the window that typed them while that one lives, and sends them the moment it closes', async () => {
  const { browser, server, openWindow, pass } = openBrowser();
  const typing = openWindow();
  const other = openWindow();
  typing.show('notes');
  typing.goOffline();
  typing.type('notes', 'typed offline');

  await pass(PENDING_LEASE_MS * 3);
  expect(other.taken).toEqual([]);
  expect(other.status().waiting).toEqual(['notes']);

  typing.close();
  await pass();

  expect(server.text('notes')).toBe('typed offline');
  expect(other.status()).toEqual(NOTHING);
  expect(browser.waiting).toEqual({});
  expect(browser.markedBy.get('notes')).toEqual(new Set([typing]));
  expect(other.pages.size).toBe(0);
});

test.each([
  { left: 'by a window that crashed', mark: () => `${Date.now()}.a`, sentAfter: PENDING_LEASE_MS },
  {
    left: 'by a window that crashed a while ago',
    mark: () => `${Date.now() - PENDING_LEASE_MS}.a`,
  },
  { left: 'before the clock was set back', mark: () => `${Date.now() + 60_000}.a` },
  { left: 'by an earlier version of the app', mark: () => 'a-mark-without-a-time' },
])('words left $left are sent without being typed again', async ({ mark, sentAfter = 0 }) => {
  const { openWindow, pass } = openBrowser();
  const window = openWindow({ notes: mark() });

  await pass(Math.max(sentAfter - 300, 0));
  expect(window.taken).toEqual(sentAfter === 0 ? ['notes'] : []);
  await pass(600);

  expect(window.taken).toEqual(['notes']);
  expect(window.status()).toEqual(NOTHING);
});

test('waiting pages are sent one at a time, and one the server does not answer gives its turn to the next', async () => {
  const { openWindow, pass } = openBrowser();
  const window = openWindow({ stuck: 'left', next: 'left' });
  window.answered = false;

  await pass(DRAIN_TIMEOUT_MS - 500);
  expect(window.taken).toEqual(['stuck']);

  await pass(1_000);
  expect(window.taken).toEqual(['stuck', 'next']);
  expect([...window.connected]).toEqual(['next']);
  expect([...window.pages.keys()]).toEqual(['stuck', 'next']);

  window.answer();
  await pass(2_000);
  expect(window.status()).toEqual(NOTHING);
  expect(window.pages.size).toBe(0);
  expect(window.mostConnectedAtOnce).toBe(1);
});

test('a page the server keeps not answering is tried after longer and longer waits, whatever other windows type, and at once when the network comes back', async () => {
  const { browser, openWindow, pass } = openBrowser();
  const window = openWindow({ stuck: 'left' });
  window.answered = false;

  for (let elapsed = 0; elapsed < 215_000; elapsed += 50) {
    browser.tellWindows();
    await pass(50);
  }
  const waits = window.takeovers
    .slice(1)
    .map(({ at }, index) => at - (window.takeovers[index]?.at ?? at) - DRAIN_TIMEOUT_MS);
  expect(waits.map((wait) => Math.round(wait / 1_000))).toEqual([1, 2, 4, 8, 16, 30, 30, 30]);

  expect(window.sync.reservePendingDrain()).toBe(false);
  const before = window.takeovers.length;
  window.sync.wake();
  await pass(0);
  expect(window.takeovers).toHaveLength(before + 1);
});

test('words typed just before their page is hidden are sent, and the page stays open here without a connection', async () => {
  const { server, openWindow, pass } = openBrowser();
  const window = openWindow();
  window.show('notes');
  await pass();
  window.type('notes', 'last words');

  window.hide('notes');
  await pass();

  expect(server.text('notes')).toBe('last words');
  expect(window.status()).toEqual(NOTHING);
  expect([...window.pages.keys()]).toEqual(['notes']);
  expect(window.connected.size).toBe(0);
});

test.each([
  { answers: 'before', silence: 1_000 },
  { answers: 'after', silence: DRAIN_TIMEOUT_MS + 1_000 },
])(
  'two people’s words in a page this window shows both stop waiting when the server answers $answers the time limit, though the browser refuses to read the record',
  async ({ silence }) => {
    const scene = openBrowser();
    const { browser, server, openWindow, pass } = scene;
    const window = openWindow();
    window.show('notes');
    await pass();
    window.answered = false;
    wordsLeftByClosedWindow(scene, window);
    await pass();
    expect(window.textOf('notes')).toContain('from a closed window');
    window.type('notes', 'from this one. ');
    browser.readable = false;

    await pass(silence);
    expect(window.status().waiting).toEqual(['notes']);
    window.answer();
    await pass();

    expect(server.text('notes')).toContain('from a closed window');
    expect(server.text('notes')).toContain('from this one');
    expect(window.status()).toEqual(NOTHING);
    expect(window.takeovers).toHaveLength(1);
  },
);

test('words that take longer to load from this device than the time limit wait until they are loaded and the server has them, though the browser refuses to read the record', async () => {
  const scene = openBrowser();
  const { browser, server, openWindow, pass } = scene;
  const window = openWindow();
  window.show('notes');
  await pass();
  const loading = Promise.withResolvers<void>();
  window.copyLoad = async (load) => {
    await loading.promise;
    return load();
  };
  wordsLeftByClosedWindow(scene, window);
  await pass();
  browser.readable = false;
  await pass(DRAIN_TIMEOUT_MS + 1_000);
  expect(window.status().waiting).toEqual(['notes']);
  expect(window.takeovers).toHaveLength(1);

  window.answered = false;
  loading.resolve();
  await pass();
  expect(window.textOf('notes')).toContain('from a closed window');
  expect(window.status().waiting).toEqual(['notes']);
  window.answer();
  await pass();

  expect(server.text('notes')).toContain('from a closed window');
  expect(window.status()).toEqual(NOTHING);
});

test.each([
  { page: 'a page it does not show opens it afresh and sends them', shown: false },
  { page: 'a page it shows keeps it waiting until it reloads', shown: true },
])('a window that cannot load a closed window’s words into $page', async ({ shown }) => {
  const scene = openBrowser();
  const { server, openWindow, reload, pass } = scene;
  const window = openWindow();
  window.show('notes');
  await pass();
  if (!shown) window.hide('notes');
  const stale = window.pages.get('notes');
  window.copyLoad = async (load) => (window.pages.get('notes') === stale ? 'stored-only' : load());

  wordsLeftByClosedWindow(scene, window);
  await pass(5_000);
  expect(window.status().waiting).toEqual(shown ? ['notes'] : []);
  expect(server.text('notes').includes('from a closed window')).toBe(!shown);

  if (shown) {
    reload(window);
    await pass();
    expect(server.text('notes')).toContain('from a closed window');
  }
});

test('a page stays waiting when a third window types in it during the takeover, until that window’s words are saved, though no storage event comes', async () => {
  const scene = openBrowser();
  const { browser, server, openWindow, pass } = scene;
  const window = openWindow();
  window.answered = false;
  wordsLeftByClosedWindow(scene, window);
  await pass();
  browser.waiting = { notes: `${Date.now()}.third-window` };

  window.answer();
  await pass();
  expect(server.text('notes')).toContain('from a closed window');
  expect(window.reported.map(({ waiting }) => waiting)).not.toContainEqual([]);
  expect(window.status().waiting).toEqual(['notes']);

  browser.waiting = {};
  await pass();
  expect(window.reported.at(-1)).toEqual(NOTHING);
  expect(window.pages.size).toBe(0);
});

test.each(['this window', 'a closed window'])(
  'words of %s that the server took while the browser refused the record stop waiting at once, and their mark goes when the browser allows it',
  async (author) => {
    const scene = openBrowser();
    const { browser, server, openWindow, pass } = scene;
    const window = openWindow();
    window.answered = false;
    if (author === 'this window') {
      window.show('notes');
      window.type('notes', 'typed here');
    } else wordsLeftByClosedWindow(scene, window);
    await pass();
    browser.readable = false;
    browser.writable = false;

    window.answer();
    await pass();
    expect(server.text('notes')).not.toBe('');
    expect(window.reported.at(-1)).toEqual(NOTHING);

    browser.readable = true;
    await pass(3_000);
    expect(Object.keys(browser.waiting)).toEqual(['notes']);
    expect(window.status()).toEqual(NOTHING);
    browser.writable = true;
    await pass(3_000);

    expect(browser.waiting).toEqual({});
    expect(window.takeovers).toHaveLength(author === 'this window' ? 0 : 1);
  },
);

test('two edits saved while the browser refused the record leave no mark, though the renewal of the first was refused too', async () => {
  const { browser, server, openWindow, pass } = openBrowser();
  const window = openWindow();
  window.show('notes');
  window.answered = false;
  window.type('notes', 'first. ');
  browser.writable = false;
  await pass(PENDING_LEASE_MS);
  browser.readable = false;
  window.answer();
  await pass();
  window.type('notes', 'second. ');
  await pass();
  expect(server.text('notes')).toBe('second. first. ');
  expect(Object.keys(browser.waiting)).toEqual(['notes']);

  browser.readable = true;
  browser.writable = true;
  expect(window.status()).toEqual(NOTHING);
  await pass(3_000);

  expect(browser.waiting).toEqual({});
});

test('a window that reloads after the browser refused the record removes the mark of the words it had sent, without sending them again', async () => {
  const scene = openBrowser();
  const { browser, openWindow, reload, pass } = scene;
  const window = openWindow();
  window.answered = false;
  wordsLeftByClosedWindow(scene, window);
  await pass();
  browser.readable = false;
  browser.writable = false;
  window.answer();
  await pass();

  const reloaded = reload(window);
  browser.readable = true;
  await pass();
  expect(reloaded.status()).toEqual(NOTHING);
  expect(Object.keys(browser.waiting)).toEqual(['notes']);
  browser.writable = true;
  await pass(3_000);

  expect(browser.waiting).toEqual({});
  expect(reloaded.savedMarks).toBeNull();
  expect(reloaded.taken).toEqual([]);
});

test('the mark of saved words is retried after waits that double up to a cap, and a clock set back does not lengthen them', async () => {
  const { browser, openWindow, pass } = openBrowser();
  const window = openWindow();
  window.show('notes');
  window.answered = false;
  window.type('notes', 'typed here');
  browser.writable = false;
  browser.refusedWrites.length = 0;

  window.answer();
  await pass(1_000);
  vi.setSystemTime(Date.now() - 60_000);
  await pass(130_000);

  const waits = browser.refusedWrites
    .slice(1)
    .map((at, index) => at - (browser.refusedWrites[index] ?? at));
  const doubling = [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000];
  expect(waits.map((wait) => Math.round(wait / 250) * 250)).toEqual([
    ...doubling,
    CLEANUP_RETRY_MAX_MS,
    CLEANUP_RETRY_MAX_MS,
    CLEANUP_RETRY_MAX_MS,
  ]);
  browser.writable = true;
  await pass(CLEANUP_RETRY_MAX_MS);
  expect(browser.waiting).toEqual({});
});

test('another window’s words are never reported as saved while the browser refuses the record, and the status hears when the refusal starts and ends', async () => {
  const { browser, openWindow, pass } = openBrowser();
  const window = openWindow({ notes: `${Date.now()}.other-window` });
  expect(window.status()).toEqual({ waiting: ['notes'], unreadable: [] });
  await pass(1_000);
  expect(window.reported).toEqual([]);

  browser.readable = false;
  await pass(PENDING_LEASE_MS * 2);
  expect(window.reported).toEqual([{ waiting: ['notes'], unreadable: ['notes'] }]);
  expect(browser.refusedReads.length).toBeLessThan(20);
  expect(window.taken).toEqual([]);
  expect(window.sync.diagnostic('notes')).toEqual({ storedLease: 'unreadable', editedHere: null });

  browser.waiting = { notes: `${Date.now()}.other-window` };
  browser.readable = true;
  await pass(UNREADABLE_PASS_MAX_MS);
  expect(window.reported.at(-1)).toEqual({ waiting: ['notes'], unreadable: [] });

  browser.waiting = {};
  await pass(UNREADABLE_PASS_MAX_MS);
  expect(window.reported.at(-1)).toEqual(NOTHING);
});

test.each([
  { clock: 'steady', jump: 0 },
  { clock: 'moved forward', jump: 60_000 },
])(
  'a page another window saved is reported as saved at once when the browser says so, after a long refusal, with the clock $clock',
  async ({ jump }) => {
    const { browser, openWindow, pass } = openBrowser();
    const window = openWindow({ notes: `${Date.now()}.other-window` });
    await pass(1_000);
    browser.readable = false;
    await pass(UNREADABLE_PASS_MAX_MS * 3);
    const asked = browser.refusedReads.length;
    for (let waited = 0; browser.refusedReads.length === asked; waited += 10) {
      expect(waited).toBeLessThanOrEqual(UNREADABLE_PASS_MAX_MS);
      await pass(10);
    }
    vi.setSystemTime(Date.now() + jump);

    browser.readable = true;
    browser.waiting = {};
    browser.tellWindows();
    await pass(10);

    expect(window.reported.at(-1)).toEqual(NOTHING);
  },
);

test('a page seen as saved does not come back while the browser refuses the record', async () => {
  const { browser, openWindow, pass } = openBrowser();
  const window = openWindow({ notes: `${Date.now()}.other-window` });
  expect(window.status().waiting).toEqual(['notes']);
  browser.waiting = {};
  expect(window.status()).toEqual(NOTHING);

  browser.readable = false;
  expect(window.status()).toEqual(NOTHING);
  await pass(0);
  expect(window.reported).toEqual([NOTHING]);
});

test.each([
  { other: 'still wait', saved: false, seen: true, waits: true },
  { other: 'were saved first', saved: true, seen: true, waits: false },
  { other: 'were saved first, unseen by this window', saved: true, seen: false, waits: true },
])(
  'after this window’s words are saved while the browser refuses the record, the page waits only if another window’s words may: they $other',
  async ({ saved, seen, waits }) => {
    const { browser, server, openWindow, pass } = openBrowser();
    const window = openWindow();
    window.show('notes');
    await pass();
    browser.waiting = { notes: `${Date.now()}.other-window` };
    expect(window.status().waiting).toEqual(['notes']);

    if (saved) browser.waiting = {};
    browser.readable = seen;
    window.type('notes', 'typed here');
    browser.readable = false;
    await pass();

    expect(server.text('notes')).toBe('typed here');
    const expected = waits ? ['notes'] : [];
    expect(window.status()).toEqual({ waiting: expected, unreadable: expected });
  },
);

test.each([
  { gone: 'renamed', leave: 'remapDocument' as const },
  { gone: 'discarded', leave: 'forgetDocument' as const },
])(
  'a page $gone here no longer waits under its old name, though the browser refuses the record',
  ({ leave }) => {
    const { browser, openWindow } = openBrowser();
    const window = openWindow({ draft: `${Date.now()}.other-window` });
    expect(window.status().waiting).toEqual(['draft']);
    browser.readable = false;

    window.sync[leave]('draft', 'launch-plan');

    expect(window.status().waiting).not.toContain('draft');
  },
);

test('a page discarded here stops waiting, and no window sends its words', async () => {
  const { browser, openWindow, pass } = openBrowser();
  const window = openWindow();
  const other = openWindow();
  window.show('notes');
  window.goOffline();
  window.type('notes', 'typed here');

  window.sync.forgetDocument('notes');

  expect(window.reported.at(-1)).toEqual(NOTHING);
  expect(browser.waiting).toEqual({});
  await pass(PENDING_LEASE_MS);
  expect([...window.taken, ...other.taken]).toEqual([]);
});

test.each<{ before: Record<string, string>; kept: string }>([
  { before: {}, kept: 'left-under-draft' },
  { before: { 'launch-plan': 'left-under-plan' }, kept: 'left-under-plan' },
])(
  'words left in a renamed page are sent under its new name, with $before already waiting there',
  async ({ before, kept }) => {
    const { browser, openWindow, pass } = openBrowser();
    const window = openWindow({ draft: 'left-under-draft', ...before });

    window.sync.remapDocument('draft', 'launch-plan');
    expect(browser.waiting).toEqual({ 'launch-plan': kept });
    await pass(0);
    expect(window.taken).toEqual(['launch-plan']);
    await pass();

    expect(window.taken).toEqual(['launch-plan']);
    expect(window.status()).toEqual(NOTHING);
  },
);

test.each([
  { origin: Object.freeze({ kind: 'tab-replay' }), label: 'tab-replay' },
  { origin: Symbol('mermaid-diagram-edit'), label: 'mermaid-diagram-edit' },
  { origin: null, label: 'none' },
  { origin: { binding: true }, label: 'object' },
])(
  'a bug report says when and by what ($label) this window edited a waiting page, under its new name too, and who holds the others',
  ({ origin, label }) => {
    const { openWindow } = openBrowser();
    const window = openWindow({
      earlier: '0.released-by-a-closed-window',
      crashed: `${Date.now() - PENDING_LEASE_MS}.stopped-renewing`,
    });
    window.show('draft');
    window.type('draft', 'typed', origin);
    vi.setSystemTime(Date.now() + 1_000);

    const edited = { storedLease: 'live', editedHere: { agoMs: 1_000, origin: label } };
    expect(window.sync.diagnostic('draft')).toEqual(edited);
    expect(window.sync.diagnostic('earlier')).toEqual({
      storedLease: 'released',
      editedHere: null,
    });
    expect(window.sync.diagnostic('crashed')).toEqual({ storedLease: 'stale', editedHere: null });
    expect(window.sync.diagnostic('never-edited')).toBeNull();

    window.sync.remapDocument('draft', 'launch-plan');
    expect(window.sync.diagnostic('launch-plan')).toEqual(edited);
    expect(window.sync.diagnostic('draft')).toBeNull();
  },
);
