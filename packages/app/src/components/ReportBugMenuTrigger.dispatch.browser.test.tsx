import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { BugReportCapture } from '@/lib/bug-report-capture';
import { KEYBOARD_SHORTCUTS } from '@/lib/keyboard-shortcuts';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { installPointerPositionTracker } from '@/lib/pointer-position';
import { setReportBugPrefill, takeReportBugPrefill } from '@/lib/report-bug-prefill';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ReportBugMenuTrigger } from './ReportBugMenuTrigger';

vi.mock('./ReportBugDialog', () => ({
  ReportBugDialog: ({
    capture,
    prefill,
  }: {
    capture: BugReportCapture | null;
    prefill?: string;
  }) =>
    capture !== null ? (
      <div
        aria-label="Report a bug"
        data-pointer-marked={String(capture.pointerMarked)}
        data-prefill={prefill ?? ''}
        role="dialog"
      />
    ) : null,
}));

function fireMenuAction(
  action: Parameters<typeof emitLocalMenuAction>[0],
  origin?: Parameters<typeof emitLocalMenuAction>[1],
): void {
  act(() => emitLocalMenuAction(action, origin));
}

function installCaptureBridge(): { calls: number } {
  const log = { calls: 0 };
  vi.stubGlobal('okDesktop', {
    bugReport: {
      captureScreenshot: async () => {
        log.calls += 1;
        return { dataUrl: 'data:image/png;base64,iVBORw0KGgo=', width: 1, height: 1 };
      },
    },
  });
  return log;
}

describe('ReportBugMenuTrigger', () => {
  let stopPointerTracking: (() => void) | undefined;

  afterEach(() => {
    cleanup();
    __resetLocalMenuActionBusForTests();
    takeReportBugPrefill();
    stopPointerTracking?.();
    stopPointerTracking = undefined;
    vi.unstubAllGlobals();
  });

  function trackPointerAt(x: number, y: number): void {
    stopPointerTracking = installPointerPositionTracker();
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y }));
  }

  test('the dialog stays closed until the report action opens it without a prefill', async () => {
    renderWithI18n(<ReportBugMenuTrigger />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireMenuAction('report-bug');
    expect((await screen.findByRole('dialog')).dataset.prefill).toBe('');
  });

  function controlDispatchTime() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  test('unrelated menu actions do not open the dialog', async () => {
    renderWithI18n(<ReportBugMenuTrigger />);
    controlDispatchTime();
    setReportBugPrefill('Waiting');

    fireMenuAction('new-doc');
    fireMenuAction('toggle-sidebar');

    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(takeReportBugPrefill()?.text).toBe('Waiting');
    vi.useRealTimers();
    fireMenuAction('report-bug');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  test('pressing the chord in the renderer does not open the dialog', async () => {
    renderWithI18n(<ReportBugMenuTrigger />);

    controlDispatchTime();
    setReportBugPrefill('Waiting');
    const binding = KEYBOARD_SHORTCUTS.find((shortcut) => shortcut.id === 'report-bug')
      ?.bindings[0];
    if (!binding) throw new Error('Missing report shortcut');
    const key = binding.mac.trim().slice(-1).toLowerCase();
    expect(key).toMatch(/^[a-z]$/);
    const code = `Key${key.toUpperCase()}`;
    fireEvent.keyDown(window, { key, code, metaKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key, code, ctrlKey: true, shiftKey: true });

    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(takeReportBugPrefill()?.text).toBe('Waiting');
    vi.useRealTimers();
    fireMenuAction('report-bug');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  test('a native-menu dispatch opens a report whose shot marks the pointer', async () => {
    trackPointerAt(120, 80);
    const log = installCaptureBridge();
    renderWithI18n(<ReportBugMenuTrigger />);

    fireMenuAction('report-bug');

    const dialog = await screen.findByRole('dialog');
    expect(log.calls).toBe(1);
    expect(dialog.dataset.pointerMarked).toBe('true');
  });

  test('an in-app menubar dispatch opens a report whose shot leaves the pointer unmarked', async () => {
    trackPointerAt(120, 80);
    const log = installCaptureBridge();
    renderWithI18n(<ReportBugMenuTrigger />);

    fireMenuAction('report-bug', { launcherBorne: true });

    const dialog = await screen.findByRole('dialog');
    expect(log.calls).toBe(1);
    expect(dialog.dataset.pointerMarked).toBe('false');
    await waitFor(() =>
      expect(document.documentElement.hasAttribute('data-bug-report-capturing')).toBe(false),
    );
  });

  test('a second dispatch while open keeps the capture the first one took', async () => {
    trackPointerAt(120, 80);
    const log = installCaptureBridge();
    renderWithI18n(<ReportBugMenuTrigger />);

    fireMenuAction('report-bug');
    await screen.findByRole('dialog');
    fireMenuAction('report-bug', { launcherBorne: true });

    for (let frame = 0; frame < 3; frame++)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(screen.getByRole('dialog').dataset.pointerMarked).toBe('true');
    expect(log.calls).toBe(1);
  });

  test('a pending prefill seeds the dialog and is consumed once', async () => {
    renderWithI18n(<ReportBugMenuTrigger />);
    setReportBugPrefill('Cloud sync incident abc-123');

    fireMenuAction('report-bug');

    const dialog = await screen.findByRole('dialog');
    expect(dialog.dataset.prefill).toBe('Cloud sync incident abc-123');
    expect(takeReportBugPrefill()).toBeNull();
  });

  test('unsubscribes from the bus on unmount', () => {
    const { unmount } = renderWithI18n(<ReportBugMenuTrigger />);
    unmount();
    setReportBugPrefill('For the next report');

    fireMenuAction('report-bug');

    expect(takeReportBugPrefill()?.text).toBe('For the next report');
  });
});
