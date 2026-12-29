import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Document, Hocuspocus } from '@hocuspocus/server';
import * as esm from '@hocuspocus/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  leaveAllWindows,
  openWindow,
  openWindows,
  textsOf,
  until,
  windowsOn,
  write,
} from './collab-windows.test-helper.ts';

type HocuspocusModule = typeof esm;

const PAGE = 'notes.md';
const WINDOWS = 5;
const FLUSH_DELAY_MS = 20;
const VIEWER = 'viewer';
const GONE_CLIENTS = [7, 8, 9, 10, 11, 12];

const installed = realpathSync(
  fileURLToPath(new URL('../node_modules/@hocuspocus/server', import.meta.url)),
);
const cjs: HocuspocusModule = createRequire(import.meta.url)('@hocuspocus/server');
const source: HocuspocusModule = await import(
  pathToFileURL(join(installed, 'src', 'index.ts')).href
);

describe.each([
  { build: 'ESM', module: esm },
  { build: 'CJS', module: cjs },
  { build: 'source', module: source },
])('a document that holds its changes for a flush ($build)', ({ module }) => {
  let hocuspocus: Hocuspocus;

  beforeEach(() => {
    hocuspocus = new module.Hocuspocus({
      quiet: true,
      flushDelay: FLUSH_DELAY_MS,
      async onAuthenticate({ token, connectionConfig }) {
        connectionConfig.readOnly = token === VIEWER;
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    leaveAllWindows();
    vi.useRealTimers();
  });

  test.for(['type', 'returnWith'] as const)(
    'sends a window everything its edit led to before it acknowledges it (%s)',
    async (send) => {
      const { document, first } = await openWindows(hocuspocus, PAGE, WINDOWS);
      document.on('update', (_update: Uint8Array, origin: unknown) => {
        if (module.isTransactionOrigin(origin) && origin.source === 'connection')
          document.getMap('derived').set('length', document.getText('source').length);
      });
      write(document, 'from another window');

      await first[send]('typed here');

      expect(first.stateAtAcknowledgement()).toEqual(Y.encodeStateVector(document));
      expect(first.text()).toBe(document.getText('source').toString());
    },
  );

  test('sends a viewer what others changed before it confirms that the viewer is up to date', async () => {
    const { document, first } = await openWindows(hocuspocus, PAGE, WINDOWS, VIEWER);
    write(document, 'from another window');

    await first.returnWith('');

    expect(first.stateAtAcknowledgement()).toEqual(Y.encodeStateVector(document));
    expect(first.text()).toBe('from another window');
  });

  test('still sends everyone the changes that some windows got early', async () => {
    const { windows, document } = await openWindows(hocuspocus, PAGE, WINDOWS);
    for (const window of windows.slice(1)) {
      write(document, 'more ');
      await window.type('typed ');
    }
    vi.advanceTimersByTime(FLUSH_DELAY_MS);

    expect(textsOf(windows)).toEqual([document.getText('source').toString()]);
  });

  describe('with one window that reads renewals', () => {
    async function openCrowd(flushDelay: number | false) {
      const { windows, document } = await openWindows(hocuspocus, PAGE, WINDOWS);
      const [reader, ada, grace, older] = windows;
      if (!reader || !ada || !grace || !older) throw new Error('Too few windows');
      document.flushDelay = flushDelay;
      document.describeRenewals = (clients) => `still here: ${JSON.stringify(clients)}`;
      for (const connection of document.getConnections())
        connection.readsRenewals = connection.messageAddress === `${PAGE}\0window-0`;
      const announce = async (window: typeof ada, user: string) => {
        const before = document.awareness.meta.get(window.clientId)?.clock ?? 0;
        window.announce(user);
        await until(
          () => (document.awareness.meta.get(window.clientId)?.clock ?? 0) > before,
          `the presence of ${user}`,
        );
      };
      await announce(ada, 'Ada');
      vi.advanceTimersByTime(FLUSH_DELAY_MS);
      for (const { heard } of windows) heard.length = 0;
      return { reader, ada, grace, older, announce };
    }

    test('names who is unchanged to it, and repeats their presence to the others', async () => {
      const { reader, ada, grace, older, announce } = await openCrowd(FLUSH_DELAY_MS);

      await announce(ada, 'Ada');
      await announce(grace, 'Grace');
      await announce(grace, 'Grace');
      vi.advanceTimersByTime(FLUSH_DELAY_MS);

      expect(reader.heard).toEqual([[grace.clientId], `still here: [[${ada.clientId},2]]`]);
      expect(older.heard).toEqual([[ada.clientId, grace.clientId]]);
    });

    test('does so for each change on its own when nothing waits', async () => {
      const { reader, ada, older, announce } = await openCrowd(false);

      await announce(ada, 'Ada');
      await announce(ada, 'Ada, back');

      expect(reader.heard).toEqual([`still here: [[${ada.clientId},2]]`, [ada.clientId]]);
      expect(older.heard).toEqual([[ada.clientId], [ada.clientId]]);
    });

    test('answers a window that asks who is here', async () => {
      const { reader, ada, grace, older, announce } = await openCrowd(FLUSH_DELAY_MS);
      await announce(grace, 'Grace');
      vi.advanceTimersByTime(FLUSH_DELAY_MS);
      reader.heard.length = 0;
      older.heard.length = 0;

      reader.askWhoIsHere();
      await until(() => reader.heard.length === 1, 'everybody');
      reader.askWhoIsHere(...GONE_CLIENTS, grace.clientId, grace.clientId);
      await until(() => reader.heard.length === 2, 'the one it asked for');

      expect(reader.heard).toEqual([[ada.clientId, grace.clientId], [grace.clientId]]);
      expect(older.heard).toEqual([]);
    });
  });

  test('sends every window the waiting changes before it closes the page', async () => {
    const { windows, document } = await openWindows(hocuspocus, PAGE, WINDOWS);
    write(document, 'moved to another folder');

    hocuspocus.closeConnections(PAGE);

    for (const { received } of windows) expect(received.slice(-2)).toEqual(['update', 'closed']);
    expect(textsOf(windows)).toEqual(['moved to another folder']);
  });

  test('encodes one presence change once, however many windows hear it', async () => {
    const { windows, document } = await openWindows(hocuspocus, PAGE, WINDOWS);
    let encoded = 0;
    document.awareness.setLocalState({
      toJSON() {
        encoded += 1;
        return { user: 'server' };
      },
    });
    vi.advanceTimersByTime(FLUSH_DELAY_MS);

    expect(windows.map(({ received }) => received)).toEqual(windows.map(() => ['presence']));
    expect(encoded).toBe(1);
  });

  test('shows a window that joins between two flushes exactly who the others see', async () => {
    const { windows, document } = await openWindows(hocuspocus, PAGE, WINDOWS);
    const [ada, ben, cleo, dan] = windows;
    ada?.announce('Ada');
    ben?.announce('Ben');
    await until(() => usersOn(document).length === 2, 'two people on the page');
    vi.advanceTimersByTime(FLUSH_DELAY_MS);

    const newcomer = openWindow(hocuspocus, PAGE, WINDOWS);
    await until(() => windowsOn(hocuspocus, PAGE) === WINDOWS + 1, 'one more window');
    ben?.leave();
    dan?.announce('Dan');
    await until(() => usersOn(document).join() === 'Ada,Dan', 'Dan in the place of Ben');
    vi.advanceTimersByTime(FLUSH_DELAY_MS);

    expect(newcomer.users()).toEqual(['Ada', 'Dan']);
    expect(cleo?.users()).toEqual(['Ada', 'Dan']);
  });

  describe('when one flush is too large to send to everyone at once', () => {
    const CROWD = 20;
    const PART_BYTES = 2 * 1024 * 1024;
    const CHANGE_BYTES = 400_000;
    const large = (version: string) => `${version}${'.'.repeat(CHANGE_BYTES)}`;
    const versions = (states: readonly Record<string, unknown>[]) =>
      states.flatMap(({ user }) => (typeof user === 'string' ? user.slice(0, 2) : []));

    async function partlySent() {
      const opened = await openWindows(hocuspocus, PAGE, CROWD);
      write(opened.document, 'a');
      opened.document.awareness.setLocalState({ user: large('v1') });
      const waiting = () => opened.windows.filter(({ received }) => received.length === 0);
      for (let ms = 0; ms < 100 && waiting().length === CROWD; ms += 1) vi.advanceTimersByTime(1);
      expect(waiting().length).toBeLessThan(CROWD);
      expect(waiting().length).toBeGreaterThan(1);
      return { ...opened, waiting: waiting() };
    }

    test('sends a large edit in parts from the first one on', async () => {
      const { windows, document } = await openWindows(hocuspocus, PAGE, CROWD);
      write(document, 'a'.repeat(CHANGE_BYTES));
      const sent = () => windows.reduce((sum, { bytes }) => sum + bytes(), 0);
      const start = sent();
      const parts: number[] = [];
      const everyoneHasIt = () => windows.every(({ text }) => text().length === CHANGE_BYTES);
      while (!everyoneHasIt() && parts.length < 100) {
        const before = sent();
        vi.advanceTimersToNextTimer();
        parts.push(sent() - before);
      }

      expect(everyoneHasIt()).toBe(true);
      expect(sent() - start).toBeGreaterThan(CROWD * CHANGE_BYTES);
      expect(Math.max(...parts)).toBeLessThan(PART_BYTES + 2 * CHANGE_BYTES);
    });

    test('counts the names of renewed clients towards a part', async () => {
      const { windows, document } = await openWindows(hocuspocus, PAGE, CROWD);
      document.describeRenewals = () => 'n'.repeat(CHANGE_BYTES);
      for (const connection of document.getConnections()) connection.readsRenewals = true;
      document.awareness.setLocalState({ user: 'server' });
      vi.advanceTimersByTime(100);
      const sent = () => windows.reduce((sum, { bytes }) => sum + bytes(), 0);
      const start = sent();
      const parts: number[] = [];

      document.awareness.setLocalState({ user: 'server' });
      while (sent() - start < CROWD * CHANGE_BYTES && parts.length < 100) {
        const before = sent();
        vi.advanceTimersToNextTimer();
        parts.push(sent() - before);
      }

      expect(sent() - start).toBeGreaterThan(CROWD * CHANGE_BYTES);
      expect(Math.max(...parts)).toBeLessThan(PART_BYTES + 2 * CHANGE_BYTES);
    });

    test('leaves the runtime at least a millisecond between two parts, however large the change', async () => {
      const { document } = await openWindows(hocuspocus, PAGE, CROWD);
      const pause = vi.spyOn(globalThis, 'setTimeout');
      write(document, 'a'.repeat(6 * CHANGE_BYTES));
      vi.advanceTimersByTime(FLUSH_DELAY_MS);

      const delays = pause.mock.calls.map(([, delay]) => delay ?? 0);
      pause.mockRestore();

      expect(Math.min(...delays)).toBe(1);
    });

    test('sends the rest before any later change', async () => {
      const { windows, document } = await partlySent();
      write(document, 'b');
      document.awareness.setLocalState({ user: large('v2') });

      vi.advanceTimersByTime(100);

      for (const { textAfterUpdate, presence } of windows) {
        expect(textAfterUpdate).toEqual(['a', 'ab']);
        expect(versions(presence)).toEqual(['v1', 'v2']);
      }
    });

    test('never sends more than a part in one go, however many flushes are asked for meanwhile', async () => {
      const { windows, document } = await partlySent();
      const sent = () => windows.reduce((sum, { bytes }) => sum + bytes(), 0);
      const turns: number[] = [];
      const turn = (work: () => void) => {
        const before = sent();
        work();
        turns.push(sent() - before);
      };
      for (const version of ['v2', 'v3']) {
        document.awareness.setLocalState({ user: large(version) });
        turn(() => document.flush());
      }
      expect(turns).toEqual([0, 0]);
      const allSent = () => windows.every(({ presence }) => versions(presence).at(-1) === 'v3');
      while (!allSent() && turns.length < 100) turn(() => vi.advanceTimersToNextTimer());

      expect(Math.max(...turns)).toBeLessThan(PART_BYTES + 4 * CHANGE_BYTES);
      expect(windows.map(({ presence }) => versions(presence))).toEqual(
        windows.map(() => ['v1', 'v2', 'v3']),
      );
    });

    test('sends all of it when the document no longer holds changes', async () => {
      const { windows, document } = await partlySent();

      document.flushDelay = false;
      document.flush();

      expect(textsOf(windows)).toEqual(['a']);
    });

    test('brings a window that opens in the meantime to the same state', async () => {
      const { windows, document } = await partlySent();
      const newcomer = openWindow(hocuspocus, PAGE, CROWD);
      await until(() => windowsOn(hocuspocus, PAGE) === CROWD + 1, 'one more window');
      newcomer.sync();
      await until(() => newcomer.text() === 'a', 'the page in the new window');
      write(document, 'b');
      document.awareness.setLocalState({ user: large('v2') });

      vi.advanceTimersByTime(100);

      expect(textsOf([...windows, newcomer])).toEqual(['ab']);
      expect(versions(newcomer.presence).at(-1)).toBe('v2');
      expect(newcomer.users()).toEqual(windows[0]?.users());
    });

    test('skips a window that leaves before its turn', async () => {
      const { windows, waiting } = await partlySent();
      const [leaving] = waiting;

      leaving?.leave();
      vi.advanceTimersByTime(100);

      expect(leaving?.received).toEqual([]);
      expect(textsOf(windows.filter((window) => window !== leaving))).toEqual(['a']);
    });

    test('sends a waiting window its part before it acknowledges an edit', async () => {
      const { document, waiting } = await partlySent();
      const writer = waiting.at(-1);

      await writer?.type('b');

      expect(writer?.received.slice(0, 2)).toEqual(['update', 'presence']);
      expect(writer?.stateAtAcknowledgement()).toEqual(Y.encodeStateVector(document));
    });

    test('sends a waiting window its part before it closes the page', async () => {
      const { windows } = await partlySent();

      hocuspocus.closeConnections(PAGE);

      expect(textsOf(windows)).toEqual(['a']);
      for (const { received } of windows) expect(received.at(-1)).toBe('closed');
    });
  });
});

function usersOn(document: Document): string[] {
  return [...document.awareness.getStates().values()].flatMap(({ user }) => user ?? []).sort();
}
