import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Hocuspocus } from '@hocuspocus/server';
import * as esm from '@hocuspocus/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { leaveAllWindows, openWindows, textsOf, write } from './collab-windows.test-helper.ts';

type HocuspocusModule = typeof esm;

const PAGE = 'notes.md';
const WINDOWS = 5;
const FLUSH_DELAY_MS = 20;
const VIEWER = 'viewer';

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
});
