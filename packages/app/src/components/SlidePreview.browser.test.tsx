import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { SUPPORTED_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import { I18nProvider } from '@lingui/react';
import { QueryObserver } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import {
  ASK_COMPOSER_HEIGHT_RESERVE_PX,
  publishAskComposerHeight,
} from '@/editor/ask-composer-inset';
import { evictCmEditor } from '@/editor/editor-cache';
import { getMarkdownSourceViewForDoc } from '@/editor/full-page-cm-views';
import {
  applyRemoteChange,
  buildSeededPatternDProvider,
} from '@/editor/pattern-d-provider.test-helper';
import { SourceEditor } from '@/editor/SourceEditor';
import { dynamicActivate } from '@/lib/activate-locale';
import { queryClient } from '@/lib/data/query-client';
import type { OkServerRestartOutcome } from '@/lib/desktop-bridge-types';
import { i18n } from '@/lib/i18n';
import {
  restartDisruptionWarning,
  restartWithAppVersionLabel,
} from '@/lib/install-server-drift-listener';
import { pollWhileActive, watchScreenLock } from '@/lib/page-polling';
import { onServerRestartSucceeded, restartCollabServer } from '@/lib/restart-collab-server';
import { createSlidevSettingFixture } from '@/settings/root/slidev-setting.test-helper';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { SlidePreview } from './SlidePreview';
import { SLIDE_DECK_GRID_CLASS, SLIDE_DECK_SOURCE_CLASS } from './slide-deck-layout';

const RESTART_LABEL = "Restart with this app's version";
const OUTDATED_REASON =
  "This brain's server is running an older version of OpenKnowledge, which can't preview slides.";

let visible = true;
const calls: Array<{
  operation: string;
  viewerId?: string;
  leaseId?: string;
  documentId?: string;
}> = [];
beforeEach(() => {
  visible = true;
  calls.length = 0;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() =>
    visible ? 'visible' : 'hidden',
  );
  vi.stubGlobal('okDesktop', {
    slides: {
      preview: vi.fn(async (body) => {
        calls.push(body);
        if (body.operation === 'open')
          return {
            ok: true,
            kind: 'session',
            session: {
              leaseId: body.viewerId,
              docId: 'deck-id',
              previewUrl: `http://${body.viewerId}.preview.localhost/1`,
              expiresAt: Date.now() + 30_000,
              heartbeatMs: 1000,
            },
          };
        if (body.operation === 'state')
          return {
            ok: true,
            kind: 'state',
            state: {
              status: 'ready',
              requested: { epoch: 'epoch', seq: 1 },
              rendered: 'unknown',
            },
          };
        return { ok: true, kind: 'released' };
      }),
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function deckProvider(documentId = 'deck'): HocuspocusProvider {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, documentId);
  onTestFinished(() => document.destroy());
  return { document } as HocuspocusProvider;
}
async function mount(documentId = 'deck') {
  const { Wrapper } = await createSlidevSettingFixture(true);
  const provider = deckProvider(documentId);
  const view = (shown: HocuspocusProvider, active: boolean) => (
    <I18nProvider i18n={i18n}>
      <Wrapper>
        <SlidePreview provider={shown} visible={active} />
      </Wrapper>
    </I18nProvider>
  );
  const result = render(view(provider, true));
  return {
    ...result,
    provider,
    update: (active: boolean, shown = provider) => result.rerender(view(shown, active)),
  };
}

test('hiding a pooled viewer releases its known lease and removes executable content', async () => {
  const mounted = await mount();
  const frame = await screen.findByTestId('slide-preview-frame');
  const first = calls.find((call) => call.operation === 'open')?.viewerId;
  expect(first).toMatch(/^[a-f0-9]{48}$/);
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(frame.getAttribute('allow')).toBe("fullscreen 'none'");
  mounted.update(false);
  await waitFor(() =>
    expect(calls.some((call) => call.operation === 'release' && call.leaseId === first)).toBe(true),
  );
  expect(screen.queryByTestId('slide-preview-frame')).toBeNull();
  mounted.update(true);
  await screen.findByTestId('slide-preview-frame');
  expect(calls.filter((call) => call.operation === 'open').at(-1)?.viewerId).not.toBe(first);
  mounted.provider.document.destroy();
});

test('locking a visible window pauses routine checks and keeps the preview lease alive', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let locked = false;
  const onChange = vi.fn<(listener: (locked: boolean) => void) => () => void>();
  vi.stubGlobal('okDesktop', {
    ...window.okDesktop,
    screenLock: { isLocked: () => locked, onChange },
  });
  watchScreenLock(queryClient);
  const [notify] = onChange.mock.calls[0];
  const read = vi.fn(async () => 'ok');
  const poll = new QueryObserver(queryClient, {
    queryKey: ['routine'],
    queryFn: read,
    refetchInterval: pollWhileActive(1000),
  });
  onTestFinished(poll.subscribe(() => {}));
  await mount();
  await vi.waitFor(() => screen.getByTestId('slide-preview-frame'));
  const heartbeats = () => calls.filter((call) => call.operation === 'state').length;
  const before = heartbeats();
  const reads = read.mock.calls.length;
  locked = true;
  notify(locked);
  try {
    await act(() => vi.advanceTimersByTimeAsync(2020));
    expect(heartbeats()).toBeGreaterThan(before);
    expect(read).toHaveBeenCalledTimes(reads);
  } finally {
    locked = false;
    notify(locked);
  }
  expect(read).toHaveBeenCalledTimes(reads + 1);
});

test('a stale snapshot keeps its existing frame and displays offline feedback', async () => {
  vi.useFakeTimers();
  const bridge = window.okDesktop?.slides.preview;
  if (!bridge) throw new Error('Preview bridge fixture missing');
  const preview = vi.mocked(bridge);
  const original = preview.getMockImplementation();
  const mounted = await mount();
  try {
    const frame = await vi.waitFor(() => screen.getByTestId('slide-preview-frame'));
    preview.mockImplementation(async (body) => {
      if (!original) throw new Error('Preview fixture missing');
      const result = await original(body);
      return result.ok && result.kind === 'state'
        ? { ...result, state: { ...result.state, stale: true } }
        : result;
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1020);
    });
    expect(screen.getByTestId('slide-preview-frame')).toBe(frame);
    expect(screen.getByRole('status').textContent).toBe('Preview offline');
  } finally {
    mounted.provider.document.destroy();
    vi.useRealTimers();
  }
});

test('runtime retries reveal the failure and remove stale frames, with an immediate manual restart', async () => {
  vi.useFakeTimers();
  const bridge = window.okDesktop?.slides.preview;
  if (!bridge) throw new Error('Preview bridge fixture missing');
  const preview = vi.mocked(bridge);
  const original = preview.getMockImplementation();
  const mounted = await mount();
  try {
    expect(await vi.waitFor(() => screen.getByTestId('slide-preview-frame'))).toBeTruthy();
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    let refused = true;
    preview.mockImplementation(async (body) => {
      if (body.operation === 'open' && refused) {
        calls.push(body);
        return { ok: false, diagnostic: { code: 'runtime' }, retryable: true };
      }
      if (!original) throw new Error('Preview fixture missing');
      return original(body);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1020);
    });
    expect(screen.queryByTestId('slide-preview-frame')).toBeNull();
    expect(screen.getByText('Slide runtime unavailable')).toBeTruthy();
    expect(screen.getByTestId('slide-preview-retry')).toBeTruthy();
    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toContain('Retrying');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_020);
    });
    expect(screen.getByRole('status').textContent).not.toContain('Retrying');
    const retry = screen.getByRole('button', { name: 'Try again' });
    expect(screen.queryByRole('button', { name: RESTART_LABEL })).toBeNull();
    refused = false;
    await act(async () => {
      retry.click();
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(screen.getByTestId('slide-preview-frame')).toBeTruthy();
    expect(calls.filter((call) => call.operation === 'open')).toHaveLength(6);
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Slide preview' }));
  } finally {
    mounted.unmount();
    mounted.provider.document.destroy();
    vi.useRealTimers();
  }
});

test.each([
  () => `${location.origin}/preview`,
  () => 'http://alice:credential@isolated.localhost:7777/preview',
])('a non-isolated preview URL never reaches an executable frame', async (url) => {
  const bridge = window.okDesktop?.slides.preview;
  if (!bridge) throw new Error('Preview bridge fixture missing');
  const preview = vi.mocked(bridge);
  const original = preview.getMockImplementation();
  preview.mockImplementation(async (body) => {
    if (!original) throw new Error('Preview fixture missing');
    const result = await original(body);
    return result.ok && result.kind === 'session'
      ? { ...result, session: { ...result.session, previewUrl: url() } }
      : result;
  });
  const mounted = await mount();
  try {
    await screen.findByText('Preview unavailable. Source editing still works.');
    expect(screen.queryByTestId('slide-preview-frame')).toBeNull();
    expect(calls.some((call) => call.operation === 'state')).toBe(false);
  } finally {
    mounted.unmount();
    mounted.provider.document.destroy();
  }
});

test('background tabs release their viewer rather than retaining a heartbeat', async () => {
  const mounted = await mount();
  await screen.findByTestId('slide-preview-frame');
  const id = calls.find((call) => call.operation === 'open')?.viewerId;
  await act(async () => {
    visible = false;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitFor(() =>
    expect(calls.some((call) => call.operation === 'release' && call.leaseId === id)).toBe(true),
  );
  expect(screen.queryByTestId('slide-preview-frame')).toBeNull();
  mounted.provider.document.destroy();
});

test('document changes receive a new viewer identity without sharing navigation', async () => {
  const mounted = await mount('first');
  const firstFrame = await screen.findByTestId('slide-preview-frame');
  const firstUrl = firstFrame.getAttribute('src');
  mounted.update(true, deckProvider('second'));
  await waitFor(() =>
    expect(screen.getByTestId('slide-preview-frame').getAttribute('src')).not.toBe(firstUrl),
  );
  const opens = calls.filter((call) => call.operation === 'open');
  expect(opens.at(-1)?.documentId).toBe('second');
  expect(opens.at(-1)?.viewerId).not.toBe(opens[0].viewerId);
  mounted.provider.document.destroy();
});

function serveFromOutdatedServer() {
  const bridge = window.okDesktop;
  if (!bridge) throw new Error('Desktop bridge fixture missing');
  const preview = vi.mocked(bridge.slides.preview);
  const original = preview.getMockImplementation();
  let outdated = true;
  preview.mockImplementation(async (body) => {
    if (body.operation === 'open' && outdated) {
      calls.push(body);
      return { ok: false, diagnostic: { code: 'outdated' }, retryable: false };
    }
    if (!original) throw new Error('Preview fixture missing');
    return original(body);
  });
  const finishes: Array<(outcome: OkServerRestartOutcome) => void> = [];
  const restartServer = vi.fn(
    () =>
      new Promise<OkServerRestartOutcome>((resolve) => {
        finishes.push(resolve);
      }),
  );
  Object.assign(bridge, { restartServer });
  onTestFinished(async () => {
    for (const resolve of finishes.splice(0)) resolve({ ok: false, reason: 'other' });
    await Promise.resolve();
  });
  return {
    bridge,
    restartServer,
    finish(outcome: OkServerRestartOutcome) {
      const resolve = finishes.shift();
      if (!resolve) throw new Error('No restart is running');
      if (outcome.ok) outdated = false;
      resolve(outcome);
    },
  };
}

test('a deck served by an older brain server offers the warned restart, shows it running, and opens the preview after it', async () => {
  const server = serveFromOutdatedServer();
  const mounted = await mount();
  try {
    await screen.findByText(OUTDATED_REASON);
    const restart = screen.getByRole('button', {
      name: RESTART_LABEL,
      description: restartDisruptionWarning(),
    });
    expect(server.restartServer).not.toHaveBeenCalled();

    restart.focus();
    fireEvent.click(restart);
    const running = screen.getByRole('button', { name: 'Restarting the server…' });
    expect(running.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(running);
    expect(server.restartServer).toHaveBeenCalledOnce();

    await act(async () => server.finish({ ok: true }));

    await screen.findByTestId('slide-preview-frame');
    expect(calls.filter((call) => call.operation === 'open')).toHaveLength(2);
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Slide preview' }));
  } finally {
    mounted.unmount();
    mounted.provider.document.destroy();
  }
});

test.each(SUPPORTED_LOCALES)(
  'at the smallest Desktop window the restart offer fits the stacked preview width in %s',
  async (locale) => {
    serveFromOutdatedServer();
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(720, 480);
    await act(() => dynamicActivate(locale));
    onTestFinished(async () => {
      await act(() => dynamicActivate('en'));
    });
    expect(i18n.locale).toBe(locale);
    const { Wrapper } = await createSlidevSettingFixture(true);
    const provider = deckProvider();
    render(
      <I18nProvider i18n={i18n}>
        <Wrapper>
          <div style={{ width: 357, height: 320 }}>
            <div className={SLIDE_DECK_GRID_CLASS}>
              <div className={SLIDE_DECK_SOURCE_CLASS} />
              <SlidePreview provider={provider} visible />
            </div>
          </div>
        </Wrapper>
      </I18nProvider>,
    );
    const restart = await screen.findByRole('button', {
      name: i18n._(restartWithAppVersionLabel),
    });
    const box = restart.getBoundingClientRect();
    const pane = screen.getByRole('region').getBoundingClientRect();

    expect(box.left).toBeGreaterThanOrEqual(pane.left);
    expect(box.right).toBeLessThanOrEqual(pane.right);
    expect(restart.scrollWidth).toBeLessThanOrEqual(restart.clientWidth);
  },
);

test('a restart another surface starts shows as running in the preview and reopens the deck once it succeeds', async () => {
  const server = serveFromOutdatedServer();
  const mounted = await mount();
  try {
    await screen.findByText(OUTDATED_REASON);
    expect(document.activeElement).toBe(document.body);
    let elsewhere: Promise<unknown> = Promise.resolve();
    await act(async () => {
      elsewhere = restartCollabServer(server.bridge);
    });
    expect(
      screen.getByRole('button', { name: 'Restarting the server…' }).getAttribute('aria-disabled'),
    ).toBe('true');

    await act(async () => {
      server.finish({ ok: true });
      await elsewhere;
    });

    await screen.findByTestId('slide-preview-frame');
    expect(server.restartServer).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: RESTART_LABEL })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Slide preview' }));
  } finally {
    mounted.unmount();
    mounted.provider.document.destroy();
  }
});

test('a restart that succeeds while the preview is showing the deck keeps the same frame and opens nothing', async () => {
  const bridge = window.okDesktop;
  if (!bridge) throw new Error('Desktop bridge fixture missing');
  const restartServer = vi.fn(async (): Promise<OkServerRestartOutcome> => ({ ok: true }));
  Object.assign(bridge, { restartServer });
  const succeeded = vi.fn();
  onTestFinished(onServerRestartSucceeded(succeeded));
  const mounted = await mount();
  try {
    const frame = await screen.findByTestId('slide-preview-frame');

    await act(async () => {
      await restartCollabServer(bridge);
    });

    expect(succeeded).toHaveBeenCalledOnce();
    expect(screen.getByTestId('slide-preview-frame')).toBe(frame);
    expect(calls.filter((call) => call.operation === 'open')).toHaveLength(1);
  } finally {
    mounted.unmount();
    mounted.provider.document.destroy();
  }
});

test('a restart that finishes after the person moved on to the deck source leaves focus in the source', async () => {
  const server = serveFromOutdatedServer();
  const source = document.body.appendChild(document.createElement('textarea'));
  onTestFinished(() => source.remove());
  const mounted = await mount();
  try {
    await screen.findByText(OUTDATED_REASON);
    fireEvent.click(screen.getByRole('button', { name: RESTART_LABEL }));
    source.focus();

    await act(async () => server.finish({ ok: true }));

    await screen.findByTestId('slide-preview-frame');
    expect(document.activeElement).toBe(source);
  } finally {
    mounted.unmount();
    mounted.provider.document.destroy();
  }
});

test('a refused restart keeps the older-server reason, the restart offer and focus on it', async () => {
  const server = serveFromOutdatedServer();
  const mounted = await mount();
  try {
    await screen.findByText(OUTDATED_REASON);
    const restart = screen.getByRole('button', { name: RESTART_LABEL });
    restart.focus();
    fireEvent.click(restart);

    await act(async () => server.finish({ ok: false, reason: 'other' }));

    expect(screen.getByText(OUTDATED_REASON)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: RESTART_LABEL }));
    expect(screen.queryByTestId('slide-preview-frame')).toBeNull();
  } finally {
    mounted.unmount();
    mounted.provider.document.destroy();
  }
});

test.each([
  { code: 'syntax', reason: 'Unsupported slide syntax' },
  {
    code: 'asset',
    reason: 'Slide images must be PNG, JPEG, GIF, WebP or AVIF files available in this brain',
  },
  { code: 'limit', reason: 'Slide preview exceeds the size limit' },
] as const)(
  'a preview refused with $code that no image change can clear stops automatic retries and a source correction retries without cancelling an in-flight open',
  async ({ code, reason }) => {
    vi.useFakeTimers();
    const bridge = window.okDesktop?.slides.preview;
    if (!bridge) throw new Error('Preview bridge fixture missing');
    const preview = vi.mocked(bridge);
    const original = preview.getMockImplementation();
    let refused = true;
    preview.mockImplementation(async (body) => {
      if (body.operation === 'open' && refused) {
        calls.push(body);
        return { ok: false, diagnostic: { code }, retryable: false };
      }
      if (!original) throw new Error('Preview fixture missing');
      return original(body);
    });
    const mounted = await mount();
    try {
      expect(await vi.waitFor(() => screen.getByText(reason))).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: RESTART_LABEL })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(calls.filter((call) => call.operation === 'open')).toHaveLength(1);
      refused = false;
      await act(async () => {
        const text = mounted.provider.document.getText('source');
        text.insert(0, 'Corrected');
        text.insert(text.length, ' source');
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(screen.getByTestId('slide-preview-frame')).toBeTruthy();
      expect(calls.filter((call) => call.operation === 'open')).toHaveLength(2);
    } finally {
      mounted.unmount();
      mounted.provider.document.destroy();
      vi.useRealTimers();
    }
  },
);

test.each([
  {
    code: 'asset',
    reason: 'Slide images must be PNG, JPEG, GIF, WebP or AVIF files available in this brain',
  },
  { code: 'limit', reason: 'Slide preview exceeds the size limit' },
] as const)(
  'a preview refused with $code while an image is missing or partial shows again once the image is whole, with no edit or Try again',
  async ({ code, reason }) => {
    vi.useFakeTimers();
    const bridge = window.okDesktop?.slides.preview;
    if (!bridge) throw new Error('Preview bridge fixture missing');
    const preview = vi.mocked(bridge);
    const original = preview.getMockImplementation();
    let imageWhole = true;
    preview.mockImplementation(async (body) => {
      if (body.operation === 'open' && !imageWhole) {
        calls.push(body);
        return { ok: false, diagnostic: { code, clearedBy: 'image' }, retryable: false };
      }
      if (!original) throw new Error('Preview fixture missing');
      return original(body);
    });
    const mounted = await mount();
    try {
      await vi.waitFor(() => screen.getByTestId('slide-preview-frame'));
      imageWhole = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1020);
      });
      expect(screen.queryByTestId('slide-preview-frame')).toBeNull();
      expect(screen.getByText(reason)).toBeTruthy();
      imageWhole = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(screen.queryByTestId('slide-preview-frame')).not.toBeNull();
      expect(screen.queryByText(reason)).toBeNull();
    } finally {
      mounted.unmount();
      mounted.provider.document.destroy();
      vi.useRealTimers();
    }
  },
);

test.each([
  { start: 'refused on open', shownFirst: false },
  { start: 'refused after showing', shownFirst: true },
])(
  'an image preview $start keeps checking with its reason steady, then shows once the image is whole',
  async ({ shownFirst }) => {
    vi.useFakeTimers();
    const reason =
      'Slide images must be PNG, JPEG, GIF, WebP or AVIF files available in this brain';
    const bridge = window.okDesktop?.slides.preview;
    if (!bridge) throw new Error('Preview bridge fixture missing');
    const preview = vi.mocked(bridge);
    const original = preview.getMockImplementation();
    let imageWhole = shownFirst;
    preview.mockImplementation(async (body) => {
      if (body.operation === 'open' && !imageWhole) {
        calls.push(body);
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { ok: false, diagnostic: { code: 'asset', clearedBy: 'image' }, retryable: false };
      }
      if (!original) throw new Error('Preview fixture missing');
      return original(body);
    });
    const mounted = await mount();
    const status = screen.getByRole('status');
    const seen: string[] = [];
    const recorder = new MutationObserver(() => seen.push(status.textContent ?? ''));
    recorder.observe(status, { subtree: true, childList: true, characterData: true });
    try {
      if (shownFirst) {
        await vi.waitFor(() => screen.getByTestId('slide-preview-frame'));
        imageWhole = false;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1020);
        });
      }
      await vi.waitFor(() => screen.getByText(reason));
      const settled = seen.length;
      const opens = () => calls.filter((call) => call.operation === 'open').length;
      const opensWhileRefused = opens();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(seen.slice(0, settled).some((text) => text.includes(reason))).toBe(true);
      expect(opens() - opensWhileRefused).toBeGreaterThanOrEqual(2);
      expect(
        seen
          .slice(settled)
          .filter((text) => text.includes('Retrying') || text.includes('Loading preview')),
      ).toEqual([]);
      expect(screen.getByText(reason)).toBeTruthy();
      imageWhole = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(screen.queryByTestId('slide-preview-frame')).not.toBeNull();
    } finally {
      recorder.disconnect();
      mounted.unmount();
      mounted.provider.document.destroy();
      vi.useRealTimers();
    }
  },
);

test('a preview refused for an image re-checks at once when the deck text changes', async () => {
  vi.useFakeTimers();
  const reason = 'Slide images must be PNG, JPEG, GIF, WebP or AVIF files available in this brain';
  const bridge = window.okDesktop?.slides.preview;
  if (!bridge) throw new Error('Preview bridge fixture missing');
  const preview = vi.mocked(bridge);
  const original = preview.getMockImplementation();
  let imageReferenced = true;
  preview.mockImplementation(async (body) => {
    if (body.operation === 'open' && imageReferenced) {
      calls.push(body);
      return { ok: false, diagnostic: { code: 'asset', clearedBy: 'image' }, retryable: false };
    }
    if (!original) throw new Error('Preview fixture missing');
    return original(body);
  });
  const mounted = await mount();
  try {
    await vi.waitFor(() => screen.getByText(reason));
    imageReferenced = false;
    await act(async () => {
      mounted.provider.document.getText('source').insert(0, 'Deck without the image');
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(screen.queryByTestId('slide-preview-frame')).not.toBeNull();
  } finally {
    mounted.unmount();
    mounted.provider.document.destroy();
    vi.useRealTimers();
  }
});

test.each([
  { code: 'access', reason: 'Access was refused. Check your sign-in and brain permissions.' },
  { code: 'outdated', reason: OUTDATED_REASON },
] as const)(
  'a preview refused with $code does not reopen on timers or source edits',
  async ({ code, reason }) => {
    vi.useFakeTimers();
    const bridge = window.okDesktop?.slides.preview;
    if (!bridge) throw new Error('Preview bridge fixture missing');
    const preview = vi.mocked(bridge);
    preview.mockImplementation(async (body) => {
      calls.push(body);
      return { ok: false, diagnostic: { code }, retryable: false };
    });
    const mounted = await mount();
    try {
      expect(await vi.waitFor(() => screen.getByText(reason))).toBeTruthy();
      await act(async () => {
        mounted.provider.document.getText('source').insert(0, 'Edit');
        await vi.advanceTimersByTimeAsync(60000);
      });
      expect(calls.filter((call) => call.operation === 'open')).toHaveLength(1);
      expect(screen.queryByTestId('slide-preview-frame')).toBeNull();
    } finally {
      mounted.unmount();
      mounted.provider.document.destroy();
      vi.useRealTimers();
    }
  },
);

test.each(['syntax', 'image', 'shown', 'access'])(
  'an edit while a shown preview refreshes retries only a fixable result (%s)',
  async (outcome) => {
    vi.useFakeTimers({
      toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const mounted = await mount();
    const frame = await vi.waitFor(() => screen.getByTestId('slide-preview-frame'));
    const bridge = window.okDesktop?.slides.preview;
    if (!bridge) throw new Error('Preview bridge fixture missing');
    const preview = vi.mocked(bridge);
    const original = preview.getMockImplementation();
    if (!original) throw new Error('Preview fixture missing');
    const text = mounted.provider.document.getText('source');
    const revisions: string[] = [];
    const { promise: held, resolve: finish } = Promise.withResolvers<void>();
    onTestFinished(() => finish());
    preview.mockImplementation(async (body) => {
      if (body.operation !== 'open') return original(body);
      revisions.push(text.toString());
      if (revisions.length === 1) {
        await held;
        if (outcome === 'syntax')
          return { ok: false, diagnostic: { code: 'syntax', line: 3 }, retryable: false };
        if (outcome === 'image')
          return { ok: false, diagnostic: { code: 'asset', clearedBy: 'image' }, retryable: false };
        if (outcome === 'access')
          return { ok: false, diagnostic: { code: 'access' }, retryable: false };
      }
      return original(body);
    });
    await act(async () => {
      text.insert(0, 'Revision A');
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(revisions).toEqual(['Revision A']);
    expect(screen.getByTestId('slide-preview-frame')).toBe(frame);
    await act(async () => {
      text.delete(0, text.length);
      text.insert(0, 'Revision B');
    });
    expect(revisions).toEqual(['Revision A']);
    await act(async () => {
      finish();
      await vi.advanceTimersByTimeAsync(999);
    });
    const fixable = outcome === 'syntax' || outcome === 'image';
    expect(revisions).toEqual(fixable ? ['Revision A', 'Revision B'] : ['Revision A']);
    if (outcome === 'access') {
      expect(screen.getByRole('status').textContent).toContain('Access was refused');
      expect(screen.queryByTestId('slide-preview-frame')).toBeNull();
    } else {
      expect(screen.getByTestId('slide-preview-frame')).toBeTruthy();
      expect(screen.getByRole('status').textContent).toBe('');
    }
  },
);

test('a source edit during a held correction is coalesced into a follow-up without cancellation', async () => {
  vi.useFakeTimers();
  const bridge = window.okDesktop?.slides.preview;
  if (!bridge) throw new Error('Preview bridge fixture missing');
  const preview = vi.mocked(bridge);
  const original = preview.getMockImplementation();
  let attempts = 0;
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  preview.mockImplementation(async (body) => {
    if (body.operation === 'open') {
      attempts += 1;
      if (attempts < 3) {
        calls.push(body);
        if (attempts === 2) await held;
        return { ok: false, diagnostic: { code: 'syntax' }, retryable: false };
      }
    }
    if (!original) throw new Error('Preview fixture missing');
    return original(body);
  });
  const mounted = await mount();
  try {
    await vi.waitFor(() => screen.getByText('Unsupported slide syntax'));
    await act(async () => {
      mounted.provider.document.getText('source').insert(0, 'First correction');
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(attempts).toBe(2);
    await act(async () => {
      mounted.provider.document.getText('source').insert(0, 'Second correction');
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(attempts).toBe(2);
    await act(async () => {
      release();
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(attempts).toBe(3);
    expect(screen.getByTestId('slide-preview-frame')).toBeTruthy();
  } finally {
    release();
    mounted.unmount();
    mounted.provider.document.destroy();
    vi.useRealTimers();
  }
});

async function mountDeckAboveAskAi(width: number, inset: number) {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, 640);
  publishAskComposerHeight(inset);
  onTestFinished(() => publishAskComposerHeight(null));
  const { Wrapper } = await createSlidevSettingFixture(true);
  const deck = buildSeededPatternDProvider('lecture', (doc) => {
    doc.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'lecture');
    const slides = Array.from(
      { length: 20 },
      (_, i) => `# Night sky · ${i + 1}\n\nLooking for stars`,
    );
    doc.getText('source').insert(0, `---\nslides: true\n---\n\n${slides.join('\n\n---\n\n')}`);
  });
  onTestFinished(deck.cleanup);
  onTestFinished(() => {
    evictCmEditor(deck.documentPath);
  });
  render(
    <I18nProvider i18n={i18n}>
      <Wrapper>
        <div className="editor-doc-scroll h-[600px] overflow-y-auto" data-testid="scrollport">
          <div className={SLIDE_DECK_GRID_CLASS} data-slide-deck-editor="">
            <div className={SLIDE_DECK_SOURCE_CLASS} data-testid="source-pane">
              <div className="relative flex-1">
                <SourceEditor
                  documentPath={deck.documentPath}
                  provider={deck.provider}
                  ytext={deck.ydoc.getText('source')}
                  isSourceModeActive
                  isSlideDeck
                />
              </div>
            </div>
            <SlidePreview provider={deck.provider} visible />
          </div>
        </div>
      </Wrapper>
    </I18nProvider>,
  );
  const frame = await screen.findByTestId('slide-preview-frame');
  const view = getMarkdownSourceViewForDoc(deck.documentPath);
  if (!view) throw new Error('Missing source editor');
  await userEvent.click(screen.getByText('slides: true'));
  return { deck, frame, view, port: screen.getByTestId('scrollport') };
}

test('jumping to the last slide keeps the side-by-side preview and caret above Ask AI', async () => {
  const inset = 124;
  const { frame, view, port } = await mountDeckAboveAskAi(1100, inset);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}');
  await expect.poll(() => view.state.selection.main.head).toBe(view.state.doc.length);
  await expect.poll(() => port.scrollTop).toBeGreaterThan(0);
  const { top, bottom } = port.getBoundingClientRect();
  const box = frame.getBoundingClientRect();
  expect.soft(box.top).toBeGreaterThanOrEqual(top);
  expect.soft(box.bottom).toBeCloseTo(bottom - inset, 0);
  await expect
    .poll(() => view.coordsAtPos(view.state.doc.length)?.bottom)
    .toBeLessThanOrEqual(bottom - inset + 1);
});

test('a jump while Ask AI grows keeps the last slide line above the expanded card', async () => {
  const { view, port } = await mountDeckAboveAskAi(1100, ASK_COMPOSER_HEIGHT_RESERVE_PX);
  const inset = 124;
  publishAskComposerHeight(inset);
  const resizing = view.contentDOM
    .getAnimations()
    .filter(
      (animation) =>
        animation instanceof CSSTransition && animation.transitionProperty === 'padding-bottom',
    );
  for (const animation of resizing) {
    animation.pause();
    animation.currentTime = 0;
  }
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}');
  await expect.poll(() => view.state.selection.main.head).toBe(view.state.doc.length);
  await expect.poll(() => port.scrollTop).toBeGreaterThan(0);
  for (const animation of resizing) animation.finish();
  await expect
    .poll(() => view.coordsAtPos(view.state.doc.length)?.bottom)
    .toBeLessThanOrEqual(port.getBoundingClientRect().bottom - inset + 1);
});

test('a tall Ask AI draft leaves the side-by-side slide in sight', async () => {
  const { frame, port } = await mountDeckAboveAskAi(1100, 124);
  const before = frame.getBoundingClientRect().height;
  publishAskComposerHeight(560);
  const { height } = frame.getBoundingClientRect();
  expect(height).toBeLessThan(before);
  expect(height).toBeGreaterThan(port.clientHeight / 3);
  const pane = screen.getByRole('region', { name: 'Slide preview' });
  expect(pane.getBoundingClientRect().height).toBeGreaterThanOrEqual(height);
});

test('in a stacked deck the line one writes in stays in place when an agent adds slides at the end', async ({
  signal,
}) => {
  const { deck, view } = await mountDeckAboveAskAi(720, 124);
  const source = screen.getByTestId('source-pane');
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}');
  await expect.poll(() => source.scrollTop).toBeGreaterThan(0);
  await document.fonts.ready;
  source.scrollTop = source.scrollHeight;
  await framesPassed(signal);
  const topOfCaret = () => view.coordsAtPos(view.state.selection.main.head)?.top;
  const place = topOfCaret();
  assert(place !== undefined);

  applyRemoteChange(deck.ydoc, (remote) => {
    const text = remote.getText('source');
    text.insert(text.length, '\n\n---\n\n# One more\n\nLooking for stars'.repeat(10));
  });

  await framesPassed(signal);
  expect(view.state.doc.toString()).toContain('One more');
  expect(topOfCaret()).toBeCloseTo(place, 0);
});

test('a stacked deck reserves the room for Ask AI once', async () => {
  const inset = 124;
  const { frame, view, port } = await mountDeckAboveAskAi(720, inset);
  const source = screen.getByTestId('source-pane');
  expect(frame.getBoundingClientRect().top).toBeGreaterThan(source.getBoundingClientRect().top);
  expect(frame.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    port.getBoundingClientRect().bottom - inset + 1,
  );
  await userEvent.keyboard('{ArrowDown>40}');
  await expect.poll(() => source.scrollTop).toBeGreaterThan(0);
  const below = () => {
    const caret = view.coordsAtPos(view.state.selection.main.head);
    return source.getBoundingClientRect().bottom - (caret?.bottom ?? 0);
  };
  await expect.poll(below).toBeGreaterThanOrEqual(0);
  expect(below()).toBeLessThan(inset / 2);
});
