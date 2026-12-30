import { act, cleanup, screen } from '@testing-library/react';
import { type ReactNode, StrictMode } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { Input } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainSwitchFailureToast } from './BrainSwitchFailureToast';
import type { BrainSwitchFailure } from './brain-switch';
import { ShellSwitchStatus, SlowSwitchToast, UploadsStoppedToast } from './ShellSwitchFeedback';

const live = vi.hoisted(() => ({
  failure: null as BrainSwitchFailure | null,
  waitedFor: null as string | null,
  accountGone: false,
  uploadsStopped: false,
  dismissFailure: vi.fn(),
  dismissUploadsStopped: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({}),
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => string }) =>
    select({ location: { pathname: '/docs' } }),
}));

vi.mock('./brain-switch', () => ({
  useBrainSwitchFailure: () => live.failure,
  useBrainSwitchStatus: () =>
    live.waitedFor === null
      ? null
      : { kind: 'opening', name: live.waitedFor, brainPath: '/docs/guides' },
  useBrainWaitedFor: () =>
    live.waitedFor === null
      ? null
      : { name: live.waitedFor, brainPath: '/docs/guides', attempt: 1 },
  dismissBrainSwitchFailure: live.dismissFailure,
  retryBrainSwitch: vi.fn(),
}));

vi.mock(import('@/lib/page-account'), async (importOriginal) => ({
  ...(await importOriginal()),
  usePageAccountGone: () => live.accountGone,
}));

vi.mock('@/editor/image-upload/cloud-upload-queue', () => ({
  useUploadsStoppedOnLeave: () => live.uploadsStopped,
  dismissUploadsStoppedOnLeave: live.dismissUploadsStopped,
}));

afterEach(() => {
  act(() => {
    toast.clearAll();
  });
  cleanup();
  live.failure = null;
  live.waitedFor = null;
  live.accountGone = false;
  live.uploadsStopped = false;
  live.dismissFailure.mockClear();
  live.dismissUploadsStopped.mockClear();
});

function hasToast(title: string) {
  return shownNotices().some((notice) => notice.title === title);
}

async function nextFrames(): Promise<void> {
  await act(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

function renderHost(host: ReactNode) {
  const tree = (mounted: boolean) => (
    <StrictMode>
      <Input aria-label="Search" />
      <BaseToaster />
      {mounted ? host : null}
    </StrictMode>
  );
  const view = renderWithI18n(tree(true));
  return {
    unmountHost: () => view.rerender(tree(false)),
    remountHost: () => view.rerender(tree(true)),
  };
}

describe('a toast host takes its toast with it when it unmounts and brings a still-live one back', () => {
  test('the brain switch failure', async () => {
    live.failure = {
      target: {
        workspace: 'docs',
        brain: 'guides',
        brainId: null,
        name: 'Guides',
        refreshBrains: () => {},
        focus: 'stay',
      },
      reason: 'unreachable',
      shownOn: '/docs',
      leftFrom: '/acme',
    };
    const focusLost = vi.fn();
    const host = renderHost(<BrainSwitchFailureToast onFocusLost={focusLost} />);
    await vi.waitFor(() => expect(hasToast("Couldn't open Guides")).toBe(true));
    await nextFrames();
    expect(hasToast("Couldn't open Guides")).toBe(true);

    host.unmountHost();
    await vi.waitFor(() => expect(hasToast("Couldn't open Guides")).toBe(false));
    await nextFrames();
    expect(live.dismissFailure).not.toHaveBeenCalled();

    await commands.parkPointerOutsideViewport();
    const field = page.getByRole('textbox', { name: 'Search' });
    window.focus();
    expect(document.hasFocus()).toBe(true);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    host.remountHost();
    expect(hasToast("Couldn't open Guides")).toBe(true);
    field.element().focus();
    expect(field.element()).toHaveFocus();
    await act(() => vi.advanceTimersByTimeAsync(3999));
    expect(hasToast("Couldn't open Guides")).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(hasToast("Couldn't open Guides")).toBe(false);
    expect(focusLost).not.toHaveBeenCalled();
    expect(live.dismissFailure).toHaveBeenCalledTimes(1);
    expect(field.element()).toHaveFocus();
  });

  test('the uploads stopped when leaving a brain', async () => {
    live.uploadsStopped = true;
    const host = renderHost(<UploadsStoppedToast />);
    await vi.waitFor(() => expect(hasToast('Uploads stopped')).toBe(true));
    await nextFrames();
    expect(hasToast('Uploads stopped')).toBe(true);

    host.unmountHost();
    await vi.waitFor(() => expect(hasToast('Uploads stopped')).toBe(false));
    await nextFrames();
    expect(live.dismissUploadsStopped).not.toHaveBeenCalled();

    host.remountHost();
    await vi.waitFor(() => expect(hasToast('Uploads stopped')).toBe(true));
  });
});

test('a switch names the brain it opens only once the wait has lasted a second, and until the wait or the account ends', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const shell = () => (
    <>
      <BaseToaster />
      <SlowSwitchToast />
    </>
  );
  live.waitedFor = 'Guides';
  const { rerender } = renderWithI18n(shell());
  const showing = async (fields: Partial<typeof live>, ms: number) => {
    Object.assign(live, fields);
    rerender(shell());
    await act(() => vi.advanceTimersByTimeAsync(ms));
    return shownNotices().map(({ title }) => title);
  };
  expect(await showing({}, 999)).toEqual([]);
  expect(await showing({ waitedFor: null }, 1_000)).toEqual([]);

  expect(await showing({ waitedFor: 'Guides' }, 999)).toEqual([]);
  expect(await showing({}, 1)).toEqual(['Opening Guides']);
  expect(await showing({ waitedFor: null }, 1_000)).toEqual([]);

  expect(await showing({ waitedFor: 'Guides' }, 1_000)).toEqual(['Opening Guides']);
  expect(await showing({ accountGone: true }, 1_000)).toEqual([]);
});

test('the status and the notice both spell out an invisible character in a name', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  live.waitedFor = 'Gui\u200bdes';
  renderWithI18n(
    <>
      <BaseToaster />
      <ShellSwitchStatus />
      <SlowSwitchToast />
    </>,
  );
  await act(() => vi.advanceTimersByTimeAsync(1_000));

  const status = document.querySelector('[data-slot="shell-switch-status"]')?.textContent;
  expect([status, ...shownNotices().map(({ title }) => title)]).toEqual([
    'Opening Gui\\u200bdes',
    'Opening Gui\\u200bdes',
  ]);
});

test.each(['Close toast', 'Refresh list'])(
  '%s on a refused switch returns to its invoker',
  async (action) => {
    renderWithI18n(<Button>Brain list</Button>);
    const origin = screen.getByRole('button', { name: 'Brain list' });
    const refreshBrains = vi.fn();
    live.failure = {
      target: {
        workspace: 'docs',
        brain: 'guides',
        brainId: null,
        name: 'Guides',
        focus: 'stay',
        returnFocusTo: origin,
        refreshBrains,
      },
      reason: 'refused',
      shownOn: '/docs',
      leftFrom: '/acme',
    };
    renderHost(<BrainSwitchFailureToast onFocusLost={() => {}} />);
    const card = page.getByRole('dialog', { name: "Couldn't open Guides" });
    await page.getByRole('textbox', { name: 'Search' }).click();
    await card.getByRole('button', { name: action }).click();
    await expect.element(card).not.toBeInTheDocument();
    expect(origin).toHaveFocus();
    expect(live.dismissFailure).toHaveBeenCalledTimes(1);
    expect(refreshBrains).toHaveBeenCalledTimes(action === 'Refresh list' ? 1 : 0);
  },
);
