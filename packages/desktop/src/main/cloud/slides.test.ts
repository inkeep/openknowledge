import { randomUUID } from 'node:crypto';
import { DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import type {
  LocalSlidePreviewResult,
  SlidePreviewCommand,
} from '@inkeep/openknowledge-core/slides-preview';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { DeviceBrainIdentity } from '../brain-opening/brain-opener.ts';
import type { SlideDeckBrain } from './local-slides.ts';
import { presentationCopy as copy, presentationWindow } from './presentation-window.test-helper.ts';
import { CloudSlidesCoordinator } from './slides.ts';

const spec: SlideDeckBrain = {
  host: 'cloud',
  projectId: 'project',
  projectName: 'Project',
  origin: 'https://cloud.example.test',
  projectUrl: 'https://cloud.example.test/projects/project',
  issuer: 'https://auth.example.test',
};
function fixture(
  url = 'http://cap.preview.localhost:54321/',
  failure?: 'runtime' | 'asset' | 'limit' | 'toolchain',
  retryable = true,
) {
  const { events, contents, window, createWindow } = presentationWindow(url);
  const preview = vi.fn(
    async (
      _deck: SlideDeckBrain,
      command: SlidePreviewCommand,
    ): Promise<LocalSlidePreviewResult> => {
      if (command.operation === 'release') return { ok: true, kind: 'released' };
      if (failure) return { ok: false, diagnostic: { code: failure }, retryable };
      if (command.operation === 'state')
        return {
          ok: true,
          kind: 'state',
          state: {
            status: 'ready',
            runtimeId: randomUUID(),
            requested: { epoch: 'epoch', seq: 1 },
            rendered: 'unknown',
          },
        };
      return {
        ok: true,
        kind: 'session',
        session: {
          leaseId: command.operation === 'open' ? command.viewerId : command.leaseId,
          docId: 'deck',
          previewUrl: url,
          expiresAt: Date.now() + 30_000,
          heartbeatMs: 2_000,
        },
      };
    },
  );
  const deviceOrigin = vi.fn<(brain: DeviceBrainIdentity) => string | null>(() => null);
  const coordinator = new CloudSlidesCoordinator({ createWindow, preview, deviceOrigin });
  return { coordinator, window, contents, events, preview, createWindow, deviceOrigin };
}

test('the actual presentation coordinator confines navigation and popups and uses supplied localized copy', async () => {
  const f = fixture();
  try {
    expect(await f.coordinator.open(spec, 'deck', copy)).toMatchObject({ ok: true });
    expect(f.createWindow.mock.calls[0]?.[1]).toBe(copy.title);
    expect(f.contents.setWindowOpenHandler.mock.calls[0]?.[0]()).toEqual({ action: 'deny' });
    for (const event of ['will-navigate', 'will-redirect']) {
      const preventDefault = vi.fn();
      f.contents.emit(event, { preventDefault }, 'http://cap.preview.localhost:54321/2');
      expect(preventDefault).not.toHaveBeenCalled();
      for (const target of ['https://cloud.example.test/', 'javascript:alert(1)', 'not a URL']) {
        f.contents.emit(event, { preventDefault }, target);
        expect(preventDefault).toHaveBeenCalled();
        preventDefault.mockClear();
      }
    }
  } finally {
    await f.coordinator.closeAll();
  }
});

test.each(['', 'decks/talk', 'x'.repeat(129)])(
  'a presentation for the malformed document ID %j is refused before any window opens',
  async (documentId) => {
    const f = fixture();
    expect(await f.coordinator.open(spec, documentId, copy)).toEqual({
      kind: 'open',
      ok: false,
      reason: 'invalid-path',
    });
    expect(f.createWindow).not.toHaveBeenCalled();
    expect(f.preview).not.toHaveBeenCalled();
  },
);

test.each(['2?clicks=1', '2/'])(
  'restoring and refreshing a presentation keep its place at %s, also when the preview has moved to another address',
  async (position) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const f = fixture();
    onTestFinished(() => f.coordinator.closeAll());
    let previewUrl = 'http://cap.preview.localhost:54321/';
    const original = f.preview.getMockImplementation();
    f.preview.mockImplementation(async (...args) => {
      if (!original) throw new Error('Missing preview fixture');
      const result = await original(...args);
      return result.ok && result.kind === 'session'
        ? { ...result, session: { ...result.session, previewUrl } }
        : result;
    });
    await f.coordinator.open(spec, 'deck', copy);
    await f.window.loadURL(`${previewUrl}${position}`);
    f.events.emit('minimize');
    expect(f.contents.getURL()).toBe('about:blank');
    previewUrl = 'http://next.preview.localhost:54321/';
    f.events.emit('restore');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.contents.getURL()).toBe(`${previewUrl}${position}`);
    const nextStep = `${previewUrl}2?clicks=2`;
    await f.window.loadURL(nextStep);
    f.window.loadURL.mockClear();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.window.loadURL.mock.calls).toEqual([[nextStep]]);
  },
);

test('a stale presentation retains its document and signals offline in its title', async () => {
  vi.useFakeTimers();
  const f = fixture();
  let stale = false;
  const runtimeId = randomUUID();
  const original = f.preview.getMockImplementation();
  f.preview.mockImplementation(async (...args) => {
    if (!original) throw new Error('Missing preview fixture');
    const result = await original(...args);
    return result.ok && result.kind === 'state'
      ? { ...result, state: { ...result.state, runtimeId, stale } }
      : result;
  });
  try {
    expect(await f.coordinator.open(spec, 'deck', copy)).toMatchObject({ ok: true });
    const initialUrl = f.contents.getURL();
    stale = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.contents.getURL()).toBe(initialUrl);
    expect(f.window.setTitle).toHaveBeenLastCalledWith(`${copy.title} — ${copy.offline}`);
    stale = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.window.setTitle).toHaveBeenLastCalledWith(copy.title);
    expect(f.preview.mock.calls.some(([, command]) => command.operation === 'release')).toBe(false);
  } finally {
    await f.coordinator.closeAll();
    vi.useRealTimers();
  }
});

test('a refused presentation uses localized location, direction and color scheme without empty code', async () => {
  const f = fixture(undefined, 'asset', false);
  const original = f.preview.getMockImplementation();
  f.preview.mockImplementation(async (...args) => {
    if (!original) throw new Error('Missing preview fixture');
    const result = await original(...args);
    return result.ok
      ? result
      : { ...result, diagnostic: { ...result.diagnostic, line: 22, column: 3 } };
  });
  try {
    await f.coordinator.open(spec, 'deck', {
      ...copy,
      locale: 'ar',
      direction: 'rtl',
      colorScheme: 'dark',
      location: 'السطر {line}، العمود {column}',
    });
    const page = decodeURIComponent(f.contents.getURL().split(',').slice(1).join(','));
    expect(page).toContain('lang="ar" dir="rtl"');
    expect(page).toContain('color-scheme:dark');
    expect(page).toContain('السطر 22، العمود 3');
    expect(page).not.toContain('{"line"');
  } finally {
    await f.coordinator.closeAll();
  }
  const withoutLocation = fixture(undefined, 'asset', false);
  try {
    await withoutLocation.coordinator.open(spec, 'deck', copy);
    expect(decodeURIComponent(withoutLocation.contents.getURL())).not.toContain('<code>');
  } finally {
    await withoutLocation.coordinator.closeAll();
  }
});

test('a missing toolchain is named on the presentation failure page, even for copy from an older renderer', async () => {
  const { toolchain: _absentFromOlderRenderers, ...olderCopy } = copy;
  for (const [supplied, reason] of [
    [copy, copy.toolchain],
    [olderCopy, copy.unavailable],
  ] as const) {
    const f = fixture(undefined, 'toolchain', false);
    try {
      await f.coordinator.open(spec, 'deck', supplied);
      const page = decodeURIComponent(f.contents.getURL().split(',').slice(1).join(','));
      expect(page).toContain(`<p>${reason}</p>`);
      expect(page).toContain(`<p>${copy.reportBug}</p>`);
      expect(page).not.toContain('undefined');
    } finally {
      await f.coordinator.closeAll();
    }
  }
});

test.each([
  'https://cloud.example.test/',
  'http://user:password@cap.preview.localhost:54321/',
  'http://cap.preview.localhost:54321/?control=true',
  'http://cap.preview.localhost:54321/#secret',
])('never loads an invalid isolated presentation URL: %s', async (url) => {
  const f = fixture(url);
  try {
    await f.coordinator.open(spec, 'deck', copy);
    expect(f.window.loadURL.mock.calls.some(([loaded]) => loaded === url)).toBe(false);
    expect(
      f.window.loadURL.mock.calls.some(([loaded]) => loaded.startsWith('data:text/html')),
    ).toBe(true);
  } finally {
    await f.coordinator.closeAll();
  }
});

test.each([
  {
    server: 'the device brain server',
    opened: 'http://127.0.0.1:4100',
    current: 'http://127.0.0.1:4100',
  },
  {
    server: 'the device brain server after it moved to another port during the open',
    opened: 'http://127.0.0.1:4100',
    current: 'http://127.0.0.1:4200',
  },
])('never loads $server as a presentation', async ({ opened, current }) => {
  const f = fixture(`${current}/`);
  f.deviceOrigin.mockReturnValue(opened);
  const answer = f.preview.getMockImplementation();
  if (answer === undefined) throw new Error('Expected the preview double');
  f.preview.mockImplementationOnce(async (deck, command) => {
    f.deviceOrigin.mockReturnValue(current);
    return answer(deck, command);
  });
  const device: SlideDeckBrain = {
    host: 'device',
    brainId: DeviceBrainIdSchema.parse(randomUUID()),
  };
  try {
    await f.coordinator.open(device, 'deck', copy);
    expect(f.window.loadURL.mock.calls.some(([loaded]) => loaded.startsWith(current))).toBe(false);
    expect(
      f.window.loadURL.mock.calls.some(([loaded]) => loaded.startsWith('data:text/html')),
    ).toBe(true);
  } finally {
    await f.coordinator.closeAll();
  }
});

test.each([
  { moment: 'opening', outcome: 'fails' },
  { moment: 'opening', outcome: 'answers' },
  { moment: 'renewing', outcome: 'fails' },
] as const)(
  'a presentation hidden and shown while $moment keeps its new viewer when the old request $outcome late',
  async ({ moment, outcome }) => {
    vi.useFakeTimers();
    const deckUrl = 'http://cap.preview.localhost:54321/';
    const f = fixture(deckUrl);
    const answer = f.preview.getMockImplementation();
    if (!answer) throw new Error('Expected the preview double');
    const held = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    let holding = moment === 'opening';
    f.preview.mockImplementation(async (deck, command) => {
      if (command.operation !== 'state' || !holding) return answer(deck, command);
      holding = false;
      requested.resolve();
      await held.promise;
      return outcome === 'answers'
        ? answer(deck, command)
        : { ok: false, diagnostic: { code: 'runtime' }, retryable: true };
    });
    const viewers = () =>
      f.preview.mock.calls.flatMap(([, command]) =>
        command.operation === 'open' ? [command.viewerId] : [],
      );
    const released = () =>
      f.preview.mock.calls.flatMap(([, command]) =>
        command.operation === 'release' ? [command.leaseId] : [],
      );
    try {
      const opened = f.coordinator.open(spec, 'deck', copy);
      if (moment === 'renewing') {
        await opened;
        holding = true;
        await vi.advanceTimersByTimeAsync(2_000);
      }
      await requested.promise;
      f.events.emit('hide');
      f.window.loadURL.mockClear();
      f.events.emit('show');
      await vi.advanceTimersByTimeAsync(0);
      expect(viewers()).toHaveLength(2);
      expect(f.contents.getURL()).toBe(deckUrl);

      held.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(released()).toEqual([viewers()[0]]);
      expect(f.window.loadURL.mock.calls).toEqual([[deckUrl]]);
    } finally {
      held.resolve();
      await f.coordinator.closeAll();
      vi.useRealTimers();
    }
  },
);

test('authorization refusal does not schedule automatic presentation reopening', async () => {
  vi.useFakeTimers();
  const f = fixture(undefined, 'runtime', false);
  try {
    await f.coordinator.open(spec, 'deck', copy);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.preview.mock.calls.filter(([, command]) => command.operation === 'open')).toHaveLength(
      1,
    );
  } finally {
    await f.coordinator.closeAll();
    vi.useRealTimers();
  }
});

test.each(['asset', 'limit'] as const)(
  'a presentation refused with %s that no image change can clear schedules no automatic reopening',
  async (code) => {
    vi.useFakeTimers();
    const f = fixture(undefined, code, false);
    try {
      await f.coordinator.open(spec, 'deck', copy);
      expect(decodeURIComponent(f.contents.getURL())).toContain(copy[code]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(
        f.preview.mock.calls.filter(([, command]) => command.operation === 'open'),
      ).toHaveLength(1);
    } finally {
      await f.coordinator.closeAll();
      vi.useRealTimers();
    }
  },
);

test.each(['asset', 'limit'] as const)(
  'a presentation refused for a %s image keeps the refusal on screen and shows the same slide once the image is whole, without Try again',
  async (code) => {
    vi.useFakeTimers();
    const deckUrl = 'http://cap.preview.localhost:54321/';
    const f = fixture(deckUrl);
    let refused = false;
    const original = f.preview.getMockImplementation();
    f.preview.mockImplementation(async (...args) => {
      if (!original) throw new Error('Missing preview fixture');
      if (refused && args[1].operation !== 'release')
        return { ok: false, diagnostic: { code, clearedBy: 'image' }, retryable: false };
      return original(...args);
    });
    const refusalLoads = () =>
      f.window.loadURL.mock.calls.filter(([url]) => url.startsWith('data:text/html')).length;
    try {
      expect(await f.coordinator.open(spec, 'deck', copy)).toMatchObject({ ok: true });
      expect(f.contents.getURL()).toBe(deckUrl);
      const position = `${deckUrl}2?clicks=1`;
      await f.window.loadURL(position);
      refused = true;
      await vi.advanceTimersByTimeAsync(2_100);
      expect(decodeURIComponent(f.contents.getURL())).toContain(copy[code]);
      const shownWithRefusal = f.window.show.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(decodeURIComponent(f.contents.getURL())).toContain(copy[code]);
      expect(refusalLoads()).toBe(1);
      expect(f.window.show).toHaveBeenCalledTimes(shownWithRefusal);
      refused = false;
      await vi.advanceTimersByTimeAsync(4_200);
      expect(f.contents.getURL()).toBe(position);
    } finally {
      await f.coordinator.closeAll();
      vi.useRealTimers();
    }
  },
);

test.each([['runtime', 4]] as const)(
  'bounds retries for %s failures without hiding the diagnostic',
  async (failure, attempts) => {
    vi.useFakeTimers();
    const f = fixture(undefined, failure);
    try {
      await f.coordinator.open(spec, 'deck', copy);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(
        f.preview.mock.calls.filter(([, command]) => command.operation === 'open'),
      ).toHaveLength(attempts);
      const page = f.window.loadURL.mock.calls.find(([url]) =>
        url.startsWith('data:text/html'),
      )?.[0];
      expect(decodeURIComponent(page ?? '')).toContain(copy[failure]);
    } finally {
      await f.coordinator.closeAll();
      vi.useRealTimers();
    }
  },
);

test('a presentation keeps trying to reach its brain without raising its window again, and still gives up after four other failures', async () => {
  vi.useFakeTimers();
  const deckUrl = 'http://cap.preview.localhost:54321/';
  const f = fixture(deckUrl);
  const answer = f.preview.getMockImplementation();
  if (!answer) throw new Error('Expected the preview double');
  let unreachable: true | undefined = true;
  let failing = false;
  f.preview.mockImplementation(async (deck, command) =>
    failing && command.operation !== 'release'
      ? { ok: false, diagnostic: { code: 'runtime' }, retryable: true, unreachable }
      : answer(deck, command),
  );
  const attempts = () =>
    f.preview.mock.calls.filter(([, command]) => command.operation === 'open').length;
  try {
    await f.coordinator.open(spec, 'deck', copy);
    failing = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(decodeURIComponent(f.contents.getURL())).toContain(copy.runtime);
    f.preview.mockClear();
    f.window.show.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(attempts()).toBeGreaterThanOrEqual(30);
    expect(attempts()).toBeLessThanOrEqual(39);
    expect(f.window.show).not.toHaveBeenCalled();

    failing = false;
    await vi.advanceTimersByTimeAsync(20_100);
    expect(f.contents.getURL()).toBe(deckUrl);

    failing = true;
    await vi.advanceTimersByTimeAsync(2_000);
    unreachable = undefined;
    f.preview.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(attempts()).toBe(4);
  } finally {
    await f.coordinator.closeAll();
    vi.useRealTimers();
  }
});

test('a presentation whose slides do not render comes forward once, and again only for a different failure', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.contents.executeJavaScript.mockResolvedValue(false);
  const failurePages = () =>
    f.window.loadURL.mock.calls.filter(([url]) => url.startsWith('data:text/html')).length;
  const untilFailurePages = async (count: number) => {
    for (let second = 0; second < 120 && failurePages() < count; second++)
      await vi.advanceTimersByTimeAsync(1_000);
    expect(failurePages()).toBe(count);
  };
  try {
    void f.coordinator.open(spec, 'deck', copy);
    await untilFailurePages(1);
    expect(f.window.show).toHaveBeenCalledTimes(1);
    await untilFailurePages(2);
    expect(f.window.show).toHaveBeenCalledTimes(1);
    f.preview.mockImplementation(async (_deck, command) =>
      command.operation === 'release'
        ? { ok: true, kind: 'released' }
        : { ok: false, diagnostic: { code: 'capacity' }, retryable: true },
    );
    await untilFailurePages(3);
    expect(decodeURIComponent(f.contents.getURL())).toContain(copy.capacity);
    expect(f.window.show).toHaveBeenCalledTimes(2);
  } finally {
    await f.coordinator.closeAll();
    vi.useRealTimers();
  }
});

test('manual retry is confined to the native failure page, not a live deck', async () => {
  const live = fixture();
  const failed = fixture(undefined, 'asset');
  try {
    await live.coordinator.open(spec, 'deck', copy);
    const preventDefault = vi.fn();
    live.window.webContents.emit(
      'will-navigate',
      { preventDefault },
      'https://ok-slidev-retry.invalid/',
    );
    expect(preventDefault).toHaveBeenCalled();
    expect(
      live.preview.mock.calls.filter(([, command]) => command.operation === 'open'),
    ).toHaveLength(1);
    await failed.coordinator.open(spec, 'deck', copy);
    const page = decodeURIComponent(failed.window.webContents.getURL());
    expect(page).toContain('https://ok-slidev-retry.invalid/');
    expect(page).toContain(copy.retry);
    failed.window.webContents.emit(
      'will-navigate',
      { preventDefault },
      'https://ok-slidev-retry.invalid/',
    );
    await expect
      .poll(
        () =>
          failed.preview.mock.calls.filter(([, command]) => command.operation === 'open').length,
      )
      .toBe(2);
  } finally {
    await live.coordinator.closeAll();
    await failed.coordinator.closeAll();
  }
});

test('Try again starts the presentation while an older start still waits, and only once at a time', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const older = Promise.withResolvers<void>();
  const clicked = Promise.withResolvers<void>();
  const held = [undefined, older, undefined, clicked];
  let opens = 0;
  f.preview.mockImplementation(async (_deck, command) => {
    if (command.operation === 'release') return { ok: true, kind: 'released' };
    await held[opens++]?.promise;
    return { ok: false, diagnostic: { code: 'asset', clearedBy: 'image' }, retryable: false };
  });
  const tryAgain = async () => {
    expect(decodeURIComponent(f.contents.getURL())).toContain(copy.retry);
    f.contents.emit(
      'will-navigate',
      { preventDefault: () => undefined },
      'https://ok-slidev-retry.invalid/',
    );
    await vi.advanceTimersByTimeAsync(0);
  };
  try {
    await f.coordinator.open(spec, 'deck', copy);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(opens).toBe(2);
    f.events.emit('minimize');
    f.events.emit('restore');
    await vi.advanceTimersByTimeAsync(0);
    expect(opens).toBe(3);

    await tryAgain();
    expect(opens).toBe(4);

    older.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await tryAgain();
    expect(opens).toBe(4);

    clicked.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await tryAgain();
    expect(opens).toBe(5);
  } finally {
    older.resolve();
    clicked.resolve();
    await f.coordinator.closeAll();
    vi.useRealTimers();
  }
});
