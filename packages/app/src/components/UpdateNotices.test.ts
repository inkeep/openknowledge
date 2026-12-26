import type {
  OkUpdateManualCheckInfo,
  OkUpdateRelaunchFailedInfo,
  OkUpdateRelaunchResult,
  OkUpdateWaitingChat,
  OkUpdateWaitingForAgentsInfo,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { checkForUpdates } from '@/lib/update-check';
import {
  appendErrorDetail,
  attachUpdateSubscribers,
  pickActiveNotice,
  toastABody,
  type UpdateNotice,
  updateNoticeText,
} from './UpdateNotices.shared';

function bodyText(notice: UpdateNotice | undefined | null) {
  return notice && updateNoticeText(notice, (message) => t(message));
}

function labelText(label: MessageDescriptor | undefined) {
  return label && t(label);
}

type UpdateDownloadedCb = (info: { version: string | null }) => void;
type RelaunchingCb = (info: { version: string }) => void;
type FetchingLatestCb = (info: { version: string }) => void;
type RelaunchFailedCb = (info: OkUpdateRelaunchFailedInfo) => void;
type WhatsNewCb = (info: { version: string; releaseUrl: string }) => void;
type WhatsNewDismissedCb = (info: { version: string }) => void;
type StuckHintCb = (info: { downloadUrl: string }) => void;
type ManualCheckCb = (info: OkUpdateManualCheckInfo) => void;
type WaitingCb = (info: OkUpdateWaitingForAgentsInfo) => void;

interface FakeBridge {
  onUpdateDownloaded: ReturnType<typeof vi.fn>;
  onUpdateRelaunching: ReturnType<typeof vi.fn>;
  onUpdateFetchingLatest: ReturnType<typeof vi.fn>;
  onUpdateRelaunchFailed: ReturnType<typeof vi.fn>;
  onWhatsNew: ReturnType<typeof vi.fn>;
  onWhatsNewDismissed: ReturnType<typeof vi.fn>;
  onUpdateStuckHint: ReturnType<typeof vi.fn>;
  onUpdateManualCheck: ReturnType<typeof vi.fn>;
  onUpdateWaitingForAgents: ReturnType<typeof vi.fn>;
  onUpdateDownloadProgress: ReturnType<typeof vi.fn>;
  appVersion: string;
  update: {
    relaunchNow: ReturnType<typeof vi.fn>;
    cancelRelaunch: ReturnType<typeof vi.fn>;
    checkNow: ReturnType<typeof vi.fn>;
    dismissWhatsNew: ReturnType<typeof vi.fn>;
    dismissDownloaded: ReturnType<typeof vi.fn>;
  };
  state: {
    query: ReturnType<typeof vi.fn>;
    resetIncompatible: ReturnType<typeof vi.fn>;
  };
  _downloaded?: UpdateDownloadedCb;
  _relaunching?: RelaunchingCb;
  _fetchingLatest?: FetchingLatestCb;
  _relaunchFailed?: RelaunchFailedCb;
  _whatsNew?: WhatsNewCb;
  _whatsNewDismissed?: WhatsNewDismissedCb;
  _stuckHint?: StuckHintCb;
  _manualCheck?: ManualCheckCb;
  _waiting?: WaitingCb;
  _downloadProgress?: (info: { version: string; percent: number }) => void;
  _downloadedUnsub: ReturnType<typeof vi.fn>;
  _relaunchingUnsub: ReturnType<typeof vi.fn>;
  _fetchingLatestUnsub: ReturnType<typeof vi.fn>;
  _relaunchFailedUnsub: ReturnType<typeof vi.fn>;
  _whatsNewUnsub: ReturnType<typeof vi.fn>;
  _whatsNewDismissedUnsub: ReturnType<typeof vi.fn>;
  _stuckHintUnsub: ReturnType<typeof vi.fn>;
  _manualCheckUnsub: ReturnType<typeof vi.fn>;
}

function makeFakeBridge(): FakeBridge {
  const b: FakeBridge = {
    _downloadedUnsub: vi.fn(() => {}),
    _relaunchingUnsub: vi.fn(() => {}),
    _fetchingLatestUnsub: vi.fn(() => {}),
    _relaunchFailedUnsub: vi.fn(() => {}),
    _whatsNewUnsub: vi.fn(() => {}),
    _whatsNewDismissedUnsub: vi.fn(() => {}),
    _stuckHintUnsub: vi.fn(() => {}),
    _manualCheckUnsub: vi.fn(() => {}),
    onUpdateDownloaded: vi.fn(() => {}),
    onUpdateRelaunching: vi.fn(() => {}),
    onUpdateFetchingLatest: vi.fn(() => {}),
    onUpdateRelaunchFailed: vi.fn(() => {}),
    onWhatsNew: vi.fn(() => {}),
    onWhatsNewDismissed: vi.fn(() => {}),
    onUpdateStuckHint: vi.fn(() => {}),
    onUpdateManualCheck: vi.fn(() => {}),
    onUpdateWaitingForAgents: vi.fn(() => {}),
    onUpdateDownloadProgress: vi.fn(() => {}),
    appVersion: '0.3.0',
    update: {
      relaunchNow: vi.fn(() => Promise.resolve({ ok: true, status: 'installing' })),
      cancelRelaunch: vi.fn(() => Promise.resolve(undefined)),
      checkNow: vi.fn(() => Promise.resolve(undefined)),
      dismissWhatsNew: vi.fn(() => Promise.resolve(undefined)),
      dismissDownloaded: vi.fn(() => Promise.resolve(undefined)),
    },
    state: {
      query: vi.fn(() => Promise.resolve({ schemaIncompatibility: null })),
      resetIncompatible: vi.fn(() => Promise.resolve(undefined)),
    },
  };
  b.onUpdateDownloaded = vi.fn((cb: UpdateDownloadedCb) => {
    b._downloaded = cb;
    return b._downloadedUnsub;
  });
  b.onUpdateRelaunching = vi.fn((cb: RelaunchingCb) => {
    b._relaunching = cb;
    return b._relaunchingUnsub;
  });
  b.onUpdateFetchingLatest = vi.fn((cb: FetchingLatestCb) => {
    b._fetchingLatest = cb;
    return b._fetchingLatestUnsub;
  });
  b.onUpdateDownloadProgress = vi.fn((cb: (info: { version: string; percent: number }) => void) => {
    b._downloadProgress = cb;
    return () => {};
  });
  b.onUpdateRelaunchFailed = vi.fn((cb: RelaunchFailedCb) => {
    b._relaunchFailed = cb;
    return b._relaunchFailedUnsub;
  });
  b.onWhatsNew = vi.fn((cb: WhatsNewCb) => {
    b._whatsNew = cb;
    return b._whatsNewUnsub;
  });
  b.onWhatsNewDismissed = vi.fn((cb: WhatsNewDismissedCb) => {
    b._whatsNewDismissed = cb;
    return b._whatsNewDismissedUnsub;
  });
  b.onUpdateStuckHint = vi.fn((cb: StuckHintCb) => {
    b._stuckHint = cb;
    return b._stuckHintUnsub;
  });
  b.onUpdateManualCheck = vi.fn((cb: ManualCheckCb) => {
    b._manualCheck = cb;
    return b._manualCheckUnsub;
  });
  b.onUpdateWaitingForAgents = vi.fn((cb: WaitingCb) => {
    b._waiting = cb;
    return vi.fn(() => {});
  });
  return b;
}

function castBridge(fake: FakeBridge): OkDesktopBridge {
  return fake as unknown as OkDesktopBridge;
}

describe('Cloud update recovery notices', () => {
  test('a refused relaunch remains retryable without recommending a manual restart', async () => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    try {
      bridge._downloaded?.({ version: '0.3.2' });
      bridge.update.relaunchNow.mockResolvedValueOnce({
        ok: false,
        reason: 'cloud-recovery-held',
      });
      notices.get('update-downloaded')?.action?.onClick?.();
      await vi.waitFor(() =>
        expect(bodyText(notices.get('relaunch-error-0.3.2'))).toContain('unsaved edits'),
      );
      const held = notices.get('relaunch-error-0.3.2');
      expect(bodyText(held)).not.toContain('restart manually');
      expect(bodyText(held)).toContain('Keep the background process running');
      expect(labelText(held?.action?.label)).toBe('Try again');
      expect(notices.get('update-downloaded')?.dismissible).not.toBe(false);
      held?.action?.onClick?.();
      await vi.waitFor(() => expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.2')).toBe(false));
    } finally {
      detach();
    }
  });

  test.each(['result', 'event'] as const)(
    'a relaunch held by an unreadable settings file says why by its %s and keeps the card',
    async (route) => {
      const bridge = makeFakeBridge();
      const notices = new Map<string, UpdateNotice>();
      const { detach } = attachUpdateSubscribers(
        castBridge(bridge),
        (notice) => notices.set(notice.id, notice),
        (id) => notices.delete(id),
      );
      const refusal = { ok: false, reason: 'settings-unreadable' };
      const held = Promise.withResolvers<unknown>();
      try {
        bridge._downloaded?.({ version: '0.3.2' });
        bridge.update.relaunchNow.mockReturnValueOnce(
          route === 'event' ? held.promise : Promise.resolve(refusal),
        );
        notices.get('update-downloaded')?.action?.onClick?.();
        if (route === 'event') {
          expect(bridge.update.relaunchNow).toHaveBeenCalledOnce();
          expect(notices.get('update-downloaded')).toMatchObject({
            body: msg`Relaunching to update…`,
          });
          bridge._relaunchFailed?.({ version: '0.3.2', reason: 'settings-unreadable' });
        }
        await vi.waitFor(() =>
          expect(bodyText(notices.get('relaunch-error-0.3.2'))).toBe(
            "Automatic updates are paused until this device's settings file can be read.",
          ),
        );
        expect(labelText(notices.get('relaunch-error-0.3.2')?.action?.label)).toBe('Try again');
        expect(notices.get('update-downloaded')).toMatchObject({
          body: toastABody('0.3.2'),
          action: { label: msg`Relaunch` },
        });
      } finally {
        held.resolve(refusal);
        detach();
      }
    },
  );

  test('an incomplete drain event uses a stable explanation and omits raw error detail', () => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(castBridge(bridge), (notice) =>
      notices.set(notice.id, notice),
    );
    try {
      bridge._relaunchFailed?.({
        version: '0.3.2',
        reason: 'cloud-drain-incomplete',
        message: 'SYNTHETIC-PRIVATE /private/update',
      });
      const notice = notices.get('relaunch-error-0.3.2');
      expect(bodyText(notice)).toContain("The update hasn't started");
      expect(bodyText(notice)).not.toContain('SYNTHETIC-PRIVATE');
      expect(bodyText(notice)).not.toContain('restart manually');
      expect(labelText(notice?.action?.label)).toBe('Try again');
    } finally {
      detach();
    }
  });
});

test.each([
  { error: new Error('disk full'), says: 'Reset failed: disk full' },
  { error: new Error(''), says: 'Reset failed' },
  { error: 'string-throw', says: 'Reset failed' },
])('a failure with $error reads "$says"', ({ error, says }) => {
  const result = appendErrorDetail(msg`Reset failed`, error);
  expect(updateNoticeText(result, (message) => t(message))).toBe(says);
});

describe('attachUpdateSubscribers — registration', () => {
  test('returns a single unsubscribe closure that detaches all eight listeners', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const { detach: unsubscribe } = attachUpdateSubscribers(castBridge(bridge), addNotice);
    unsubscribe();
    expect(bridge._downloadedUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._relaunchingUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._fetchingLatestUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._relaunchFailedUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._whatsNewUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._whatsNewDismissedUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._stuckHintUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._manualCheckUnsub).toHaveBeenCalledTimes(1);
  });
});

describe('Notice F — ok:update:manual-check', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('repeated started events reuse the notice id and replace the pending expiry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const { detach: unsubscribe } = attachUpdateSubscribers(
      castBridge(bridge),
      addNotice,
      dismissNotice,
      15,
    );
    try {
      bridge._manualCheck?.({ phase: 'started' });
      bridge._manualCheck?.({ phase: 'started' });
      expect(addNotice).toHaveBeenCalledTimes(2);
      expect(addNotice.mock.calls.map(([notice]) => notice.id)).toEqual([
        'update-checking',
        'update-checking',
      ]);
      expect(dismissNotice).not.toHaveBeenCalled();
      vi.advanceTimersByTime(45);
      expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-checking');
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[update-notice] manual check notice expired without settled',
        { ms: 15 },
      );
    } finally {
      unsubscribe();
      warn.mockRestore();
    }
  });

  test('unsubscribe clears the manual-check expiry timer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = makeFakeBridge();
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const { detach: unsubscribe } = attachUpdateSubscribers(
      castBridge(bridge),
      () => {},
      dismissNotice,
      15,
    );
    try {
      bridge._manualCheck?.({ phase: 'started' });
      unsubscribe();
      vi.advanceTimersByTime(45);
      expect(dismissNotice).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      warn.mockRestore();
    }
  });

  test('settled clears the safety timer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const { detach: unsubscribe } = attachUpdateSubscribers(
      castBridge(bridge),
      addNotice,
      dismissNotice,
      15,
    );
    try {
      bridge._manualCheck?.({ phase: 'started' });
      bridge._manualCheck?.({ phase: 'settled' });
      expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-checking');
      dismissNotice.mockClear();
      vi.advanceTimersByTime(45);
      expect(dismissNotice).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      warn.mockRestore();
    }
  });
});

describe('Notice A cross-window relaunch — ok:update:relaunching', () => {
  test('swaps the update-downloaded card to the button-less in-progress card', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._relaunching?.({ version: '0.1.1' });
    expect(addNotice).toHaveBeenCalledTimes(1);
    const inProgress = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(inProgress.id).toBe('update-downloaded');
    expect(bodyText(inProgress)).toBe('Relaunching to update…');
    expect(inProgress.action).toBeUndefined();
    expect(inProgress.priority).toBe(3);
    expect(inProgress.dismissible).toBe(false);
  });

  test('the fetching card gives way to the relaunching card in place', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._fetchingLatest?.({ version: '0.1.1' });
    bridge._relaunching?.({ version: '0.1.1' });

    const [first, second] = addNotice.mock.calls.map((c) => c[0] as UpdateNotice);
    expect(first?.id).toBe(second?.id);
    expect(bodyText(first)).toBe('Getting the latest version…');
    expect(bodyText(second)).toBe('Relaunching to update…');
  });

  test('does NOT invoke relaunchNow — it is the echo, not the trigger (no loop)', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunching?.({ version: '0.1.1' });
    expect(bridge.update.relaunchNow).not.toHaveBeenCalled();
  });

  test('relaunch-failed with dismissPending clears the stuck fetching card', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissed: string[] = [];
    attachUpdateSubscribers(castBridge(bridge), addNotice, (id: string) => {
      dismissed.push(id);
    });

    bridge._fetchingLatest?.({ version: '0.1.1' });
    bridge._relaunchFailed?.({
      version: '0.1.1',
      message: 'the update timed out',
      dismissPending: true,
    });

    expect(dismissed).toContain('update-downloaded');
    const error = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(error.id).toBe('relaunch-error-0.1.1');
    expect(error.variant).toBe('error');
    expect(bodyText(error)).toBe(`Relaunch failed — please restart manually: the update timed out`);
  });

  test('no-longer-pending says the update is not ready and offers a check, not a manual restart', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissed: string[] = [];
    attachUpdateSubscribers(castBridge(bridge), addNotice, (id: string) => {
      dismissed.push(id);
    });

    bridge._fetchingLatest?.({ version: '0.1.1' });
    bridge._relaunchFailed?.({
      version: '0.1.1',
      reason: 'no-longer-pending',
      dismissPending: true,
    });

    expect(dismissed).toContain('update-downloaded');
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(notice.id).toBe('update-no-longer-pending');
    expect(bodyText(notice)).toBe('This update is no longer ready to install.');
    expect(bodyText(notice)).not.toContain('Relaunch failed — please restart manually');
    expect(notice.variant).toBeUndefined();
    expect(notice.priority).toBe(1);
    expect(labelText(notice.action?.label)).toBe('Check for updates');
    expect(notice.secondaryAction).toBeUndefined();
  });

  test('the no-longer-pending notice id does not depend on the version, even an empty one', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._relaunchFailed?.({ version: '', reason: 'no-longer-pending', dismissPending: true });
    bridge._relaunchFailed?.({
      version: '0.1.1',
      reason: 'no-longer-pending',
      dismissPending: true,
    });

    expect(addNotice.mock.calls.map(([n]) => n.id)).toEqual([
      'update-no-longer-pending',
      'update-no-longer-pending',
    ]);
  });

  test('Check for updates dismisses the notice and starts a check', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);
    bridge._relaunchFailed?.({ version: '', reason: 'no-longer-pending', dismissPending: true });
    dismissNotice.mockClear();

    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    await Promise.resolve();

    expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-no-longer-pending');
    expect(bridge.update.checkNow).toHaveBeenCalledTimes(1);
    expect(bridge.update.relaunchNow).not.toHaveBeenCalled();
  });

  test('a rejected check from the no-longer-pending notice is logged, not thrown', async () => {
    const bridge = makeFakeBridge();
    const failure = new Error('updater offline');
    bridge.update.checkNow = vi.fn(() => Promise.reject(failure));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({ version: '', reason: 'no-longer-pending', dismissPending: true });

    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    notice.action?.onClick?.();

    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        '[update-notice] check-for-updates from no-longer-pending rejected',
        failure,
      ),
    );
    warn.mockRestore();
  });

  test('a newly downloaded build clears a stale no-longer-pending notice so the card can show', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);
    bridge._relaunchFailed?.({ version: '', reason: 'no-longer-pending', dismissPending: true });
    dismissNotice.mockClear();

    bridge._downloaded?.({ version: '0.1.2' });

    expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-no-longer-pending');
    const card = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(card.id).toBe('update-downloaded');
  });

  test('an ordinary relaunch-failed preserves the announced ready banner', () => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );

    bridge._downloaded?.({ version: '0.1.1' });
    bridge._relaunchFailed?.({ version: '0.1.1', message: 'App Still Running Error' });
    notices.delete('relaunch-error-0.1.1');
    expect(pickActiveNotice([...notices.values()])).toMatchObject({
      body: toastABody('0.1.1'),
      action: { label: msg`Relaunch` },
    });
  });

  test('onUpdateRelaunchFailed → error notice with detail, same id as the rejection path', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({ version: '0.1.1', message: 'App Still Running Error' });
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(errorNotice.id).toBe('relaunch-error-0.1.1');
    expect(bodyText(errorNotice)).toBe(
      `Relaunch failed — please restart manually: App Still Running Error`,
    );
    expect(errorNotice.variant).toBe('error');
    expect(errorNotice.priority).toBe(1);
    expect(errorNotice.action).toBeUndefined();
  });

  test('the failed-install card says which version the person is still on', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({
      version: '0.16.0',
      downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
    });
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(notice.description && t(notice.description)).toBe("You're still on 0.3.0.");
  });

  test('failed-install Retry invokes relaunchNow; Download manually offers the installer URL', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    const url = 'https://github.com/inkeep/openknowledge/releases';
    bridge._relaunchFailed?.({ version: '0.16.0-beta.3', downloadUrl: url });
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(1);
    expect(notice.secondaryAction).toMatchObject({ kind: 'external', href: url });
  });

  test('a downloaded re-broadcast after a failed relaunch replaces the stuck in-progress card in place', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunching?.({ version: '0.1.1' });
    bridge._downloaded?.({ version: '0.1.1' });
    const reArmed = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(reArmed.id).toBe('update-downloaded');
    expect(bodyText(reArmed)).toBe(t(toastABody('0.1.1')));
    expect(labelText(reArmed.action?.label)).toBe('Relaunch');
    expect(reArmed.dismissible).toBeUndefined();
  });
});

describe('Notice A — ok:update:downloaded', () => {
  test("offers the release notes as What's new, opened without closing the card", () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '1.8.0' });
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(labelText(notice.secondaryAction?.label)).toBe("What's new");
    expect(notice.secondaryAction).toMatchObject({
      kind: 'external',
      href: 'https://github.com/inkeep/openknowledge/releases/tag/v1.8.0',
      keepOpen: true,
    });
  });

  test("leaves out What's new for a Cloud build, whose public release lists no changes", () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.90.0-cloud.29240' });
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(labelText(notice.action?.label)).toBe('Relaunch');
    expect(notice.secondaryAction).toBeUndefined();
  });

  test('relaunchNow rejection → stable retryable error + armed card restored for retry', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject(new Error('quitAndInstall failed')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const noticeA = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    noticeA.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(addNotice).toHaveBeenCalledTimes(4);
    const reArmed = addNotice.mock.calls[2]?.[0] as UpdateNotice;
    expect(reArmed.id).toBe('update-downloaded');
    expect(bodyText(reArmed)).toBe(t(toastABody('0.1.1')));
    expect(labelText(reArmed.action?.label)).toBe('Relaunch');
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(bodyText(errorNotice)).toBe("Couldn't start the update. Try again.");
    expect(bodyText(errorNotice)).not.toContain('quitAndInstall failed');
    expect(errorNotice.id).toBe('relaunch-error-0.1.1');
    expect(errorNotice.variant).toBe('error');
    expect(labelText(errorNotice.action?.label)).toBe('Try again');
    expect(errorNotice.priority).toBe(1);
  });

  test('a newer download supersedes the prior notice in place — single stable id, body advances to the latest version', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    bridge._downloaded?.({ version: '0.1.2' });
    const calls = addNotice.mock.calls.map((c) => c[0] as UpdateNotice);
    expect(calls.map((n) => n.id)).toEqual(['update-downloaded', 'update-downloaded']);
    expect(bodyText(calls[1])).toBe(t(toastABody('0.1.2')));
  });

  test('error notice after supersession carries latest version (closure freshness)', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject(new Error('quitAndInstall failed')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    bridge._downloaded?.({ version: '0.1.2' });
    const latest = addNotice.mock.calls[1]?.[0] as UpdateNotice;
    latest.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(errorNotice.id).toBe('relaunch-error-0.1.2');
  });
});

describe('Notice B — ok:update:whats-new', () => {
  test('onWhatsNewDismissed echo clears the card by id without re-notifying main (no loop)', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);
    bridge._whatsNewDismissed?.({ version: '0.3.1' });
    expect(dismissNotice).toHaveBeenCalledWith('whats-new-0.3.1');
    expect(bridge.update.dismissWhatsNew).not.toHaveBeenCalled();
  });
});

describe('pickActiveNotice', () => {
  test('of several notices at once the more urgent shows first, down to what is new, and then none', () => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    try {
      bridge._whatsNew?.({ version: '0.1.0', releaseUrl: 'https://example.test/r' });
      bridge._downloaded?.({ version: '0.1.1' });
      bridge._manualCheck?.({ phase: 'started' });
      bridge._relaunchFailed?.({ version: '0.1.1', downloadUrl: 'https://example.test/d' });
      bridge._relaunchFailed?.({ version: '0.1.1', message: 'disk full' });
      bridge._stuckHint?.({ downloadUrl: 'https://example.test/d' });
      const order: string[] = [];
      for (;;) {
        const active = pickActiveNotice([...notices.values()]);
        if (active === null) break;
        order.push(updateNoticeText(active, (message) => t(message)));
        notices.delete(active.id);
      }
      expect(order).toEqual([
        'Updates paused',
        'Relaunch failed — please restart manually: disk full',
        "Couldn't install version 0.1.1",
        'Checking for updates…',
        'Version 0.1.1 is ready',
        'Updated to version 0.1.0',
      ]);
    } finally {
      detach();
    }
  });

  test('an in-flight manual check shows over the ready card and gives it back when it settles', () => {
    const bridge = makeFakeBridge();
    let notices: UpdateNotice[] = [];
    attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => {
        notices = [...notices.filter((n) => n.id !== notice.id), notice];
      },
      (id) => {
        notices = notices.filter((n) => n.id !== id);
      },
    );

    bridge._downloaded?.({ version: '0.1.1' });
    bridge._manualCheck?.({ phase: 'started' });
    expect(pickActiveNotice(notices)?.id).toBe('update-checking');

    bridge._manualCheck?.({ phase: 'settled' });
    expect(pickActiveNotice(notices)?.id).toBe('update-downloaded');
  });

  function openWindow() {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    const checkFindsReady = async () => {
      await checkForUpdates(castBridge(bridge), { from: 'command-palette', report: 'page' });
      bridge._manualCheck?.({ phase: 'started' });
      const whileChecking = pickActiveNotice([...notices.values()]);
      bridge._manualCheck?.({ phase: 'settled', outcome: { kind: 'ready', version: '0.1.1' } });
      return [whileChecking, pickActiveNotice([...notices.values()])].map(bodyText);
    };
    return { bridge, notices, checkFindsReady };
  }

  test.each([
    ['relaunching', 'Relaunching to update…'],
    ['fetching-latest', 'Getting the latest version…'],
  ] as const)(
    'a manual check during a relaunch (%s) keeps the relaunch progress on top, also once it finds the update ready',
    async (stage, progress) => {
      const { bridge, notices, checkFindsReady } = openWindow();
      bridge._downloaded?.({ version: '0.1.1' });
      if (stage === 'relaunching') bridge._relaunching?.({ version: '0.1.1' });
      else bridge._fetchingLatest?.({ version: '0.1.1' });

      expect(await checkFindsReady()).toEqual([progress, progress]);
      expect(notices.get('update-downloaded')?.action).toBeUndefined();
    },
  );

  test.each(['the window that asked for it', 'another window'] as const)(
    'once a relaunch was called off, a check offers it again in %s',
    async (place) => {
      const { bridge, notices, checkFindsReady } = openWindow();
      bridge._downloaded?.({ version: '0.1.1' });
      if (place === 'the window that asked for it')
        notices.get('update-downloaded')?.action?.onClick?.();
      bridge._relaunching?.({ version: '0.1.1' });
      bridge._downloaded?.({ version: '0.1.1' });
      bridge._waiting?.({ version: '0.1.1', phase: 'ended', chats: [] });
      notices.clear();

      expect((await checkFindsReady()).at(-1)).toBe('Version 0.1.1 is ready');
      expect(labelText(notices.get('update-downloaded')?.action?.label)).toBe('Relaunch');
    },
  );
});

test('the window that asked for a relaunch shows the same as another window through a declined close and a failure', async () => {
  const openWindow = () => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    return { bridge, notices, detach, active: () => pickActiveNotice([...notices.values()]) };
  };
  const asking = openWindow();
  const other = openWindow();
  const windows = [asking, other];
  const shown = () => windows.map(({ active }) => bodyText(active()));
  const reply = Promise.withResolvers<OkUpdateRelaunchResult>();
  asking.bridge.update.relaunchNow.mockReturnValueOnce(reply.promise);
  const update = { version: '0.3.2' };
  try {
    for (const { bridge } of windows) bridge._downloaded?.(update);
    asking.active()?.action?.onClick?.();
    for (const { bridge } of windows) bridge._fetchingLatest?.(update);
    expect(shown()).toEqual(['Getting the latest version…', 'Getting the latest version…']);
    for (const { bridge } of windows) bridge._relaunching?.(update);
    reply.resolve({ ok: true, status: 'installing' });
    await reply.promise;
    expect(shown()).toEqual(['Relaunching to update…', 'Relaunching to update…']);
    expect(windows.map(({ active }) => active()?.dismissible)).toEqual([false, false]);

    for (const { bridge } of windows) {
      bridge._downloaded?.(update);
      bridge._waiting?.({ ...update, phase: 'ended', chats: [] });
    }
    const ready = t(toastABody('0.3.2'));
    expect(shown()).toEqual([ready, ready]);
    asking.active()?.action?.onClick?.();
    expect(asking.bridge.update.relaunchNow).toHaveBeenCalledTimes(2);
    for (const { bridge } of windows) bridge._relaunching?.(update);
    expect(shown()).toEqual(['Relaunching to update…', 'Relaunching to update…']);

    for (const { bridge } of windows) {
      bridge._downloaded?.(update);
      bridge._relaunchFailed?.({ ...update, message: 'the update timed out' });
    }
    const failure = 'Relaunch failed — please restart manually: the update timed out';
    expect(shown()).toEqual([failure, failure]);
    const offer = asking.notices.get('update-downloaded');
    expect(bodyText(offer)).toBe(ready);
    offer?.action?.onClick?.();
    expect(asking.bridge.update.relaunchNow).toHaveBeenCalledTimes(3);
  } finally {
    for (const { detach } of windows) detach();
  }
});

test('a postponed update retry shows active progress and ignores retained duplicate activation', async () => {
  const bridge = makeFakeBridge();
  const notices = new Map<string, UpdateNotice>();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const { detach } = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._relaunchFailed?.({ version: '0.3.2', reason: 'cloud-recovery-held' });
    const retry = notices.get('relaunch-error-0.3.2')?.action?.onClick;
    expect(retry).toBeTypeOf('function');
    retry?.();
    retry?.();
    expect(bridge.update.relaunchNow).toHaveBeenCalledOnce();
    bridge._downloaded?.({ version: '0.3.3' });
    const active = pickActiveNotice([...notices.values()]);
    expect(bodyText(active)).toBe('Relaunching to update…');
    expect(active?.dismissible).toBe(false);
    expect(active?.action).toBeUndefined();
    pending.resolve({ ok: false, reason: 'already-installing' });
    await pending.promise;
    await vi.waitFor(() =>
      expect(bodyText(pickActiveNotice([...notices.values()]))).toBe('Relaunching to update…'),
    );
    bridge._relaunchFailed?.({ version: '0.3.3', reason: 'cloud-drain-incomplete' });
    notices.delete('relaunch-error-0.3.3');
    expect(bodyText(pickActiveNotice([...notices.values()]))).toBe(t(toastABody('0.3.3')));
  } finally {
    pending.resolve({ ok: true, status: 'installing' });
    detach();
  }
});

test.each(['refusal', 'rejection'] as const)(
  'a postponed update retry %s clears progress and stays retryable without private detail',
  async (outcome) => {
    const bridge = makeFakeBridge();
    if (outcome === 'refusal')
      bridge.update.relaunchNow.mockResolvedValue({ ok: false, reason: 'cloud-drain-incomplete' });
    else
      bridge.update.relaunchNow.mockRejectedValue(new Error('SYNTHETIC-PRIVATE /private/update'));
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    try {
      bridge._relaunchFailed?.({ version: '0.3.2', reason: 'cloud-recovery-held' });
      notices.get('relaunch-error-0.3.2')?.action?.onClick?.();
      await vi.waitFor(() =>
        expect(bodyText(pickActiveNotice([...notices.values()]))).toBe(
          outcome === 'refusal'
            ? "Couldn't confirm that Cloud sync stopped. The update hasn't started. Try again."
            : "Couldn't start the update. Try again.",
        ),
      );
      expect(labelText(pickActiveNotice([...notices.values()])?.action?.label)).toBe('Try again');
      expect(JSON.stringify([...notices.values()])).not.toContain('SYNTHETIC-PRIVATE');
      notices.delete('relaunch-error-0.3.2');
      expect(pickActiveNotice([...notices.values()])).toBeNull();
    } finally {
      detach();
    }
  },
);

test.each(['refusal', 'rejection'] as const)(
  'a blocked retry restores the latest announced update after %s',
  async (outcome) => {
    const bridge = makeFakeBridge();
    const pending = Promise.withResolvers<unknown>();
    bridge.update.relaunchNow
      .mockResolvedValueOnce({ ok: false, reason: 'cloud-recovery-held' })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ ok: true, status: 'installing' });
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    try {
      bridge._downloaded?.({ version: '0.3.2' });
      notices.get('update-downloaded')?.action?.onClick?.();
      await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.2')).toBe(true));
      notices.get('relaunch-error-0.3.2')?.action?.onClick?.();
      bridge._downloaded?.({ version: '0.3.3' });
      expect(bodyText(pickActiveNotice([...notices.values()]))).toBe('Relaunching to update…');
      if (outcome === 'refusal') pending.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
      else pending.reject(new Error('SYNTHETIC-PRIVATE /private/update'));
      await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.3')).toBe(true));
      notices.delete('relaunch-error-0.3.3');
      const ready = pickActiveNotice([...notices.values()]);
      expect(bodyText(ready)).toBe(t(toastABody('0.3.3')));
      expect(labelText(ready?.action?.label)).toBe('Relaunch');
      expect(JSON.stringify([...notices.values()])).not.toContain('SYNTHETIC-PRIVATE');
      ready?.action?.onClick?.();
      expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(3);
      expect(bodyText(pickActiveNotice([...notices.values()]))).toBe('Relaunching to update…');
    } finally {
      pending.resolve({ ok: true, status: 'installing' });
      detach();
    }
  },
);

test('a withdrawn downloaded update is not restored after relaunch refusal', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const { detach } = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._downloaded?.({ version: '0.3.2' });
    notices.get('update-downloaded')?.action?.onClick?.();
    bridge._downloaded?.({ version: null });
    pending.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
    await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.2')).toBe(true));
    notices.delete('relaunch-error-0.3.2');
    expect(pickActiveNotice([...notices.values()])).toBeNull();
  } finally {
    pending.resolve({ ok: true, status: 'installing' });
    detach();
  }
});

test('a terminal update broadcast supersedes its older request result and leaves one latest-version warning', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const { detach } = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._downloaded?.({ version: '0.3.2' });
    notices.get('update-downloaded')?.action?.onClick?.();
    bridge._downloaded?.({ version: '0.3.3' });
    bridge._relaunchFailed?.({ version: '0.3.3', reason: 'cloud-drain-incomplete' });
    pending.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
    await pending.promise;
    expect([...notices.keys()].filter((id) => id.startsWith('relaunch-error-'))).toEqual([
      'relaunch-error-0.3.3',
    ]);
    notices.delete('relaunch-error-0.3.3');
    expect(bodyText(pickActiveNotice([...notices.values()]))).toBe(t(toastABody('0.3.3')));
  } finally {
    pending.resolve({ ok: true, status: 'installing' });
    detach();
  }
});

test.each(['event-first', 'reply-first'] as const)(
  'a terminal Cloud refusal preserves manual download after failed-install Retry with %s settlement',
  async (order) => {
    const bridge = makeFakeBridge();
    const pending = Promise.withResolvers<unknown>();
    const retry = Promise.withResolvers<unknown>();
    bridge.update.relaunchNow
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(retry.promise);
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    const version = '0.3.2';
    const downloadUrl = 'https://github.com/inkeep/openknowledge/releases';
    const refuse = async (
      attempt: typeof pending,
      reason: 'cloud-recovery-held' | 'cloud-drain-incomplete',
    ) => {
      const broadcast = () => {
        bridge._downloaded?.({ version });
        bridge._relaunchFailed?.({ version, reason });
      };
      if (order === 'event-first') broadcast();
      attempt.resolve({ ok: false, reason });
      await attempt.promise;
      if (order === 'reply-first') broadcast();
    };
    try {
      bridge._relaunchFailed?.({ version, downloadUrl });
      notices.get(`install-failed-${version}`)?.action?.onClick?.();
      await refuse(pending, 'cloud-recovery-held');
      expect(pickActiveNotice([...notices.values()])?.id).toBe(`relaunch-error-${version}`);
      notices.get(`relaunch-error-${version}`)?.action?.onClick?.();
      await refuse(retry, 'cloud-drain-incomplete');
      expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(2);
      expect(pickActiveNotice([...notices.values()])?.id).toBe(`relaunch-error-${version}`);
      notices.delete(`relaunch-error-${version}`);
      const manual = notices.get(`install-failed-${version}`);
      expect(labelText(manual?.secondaryAction?.label)).toBe('Download');
      expect(manual?.secondaryAction).toMatchObject({ kind: 'external', href: downloadUrl });
      expect(labelText(manual?.action?.label)).toBe('Try again');
      expect(bodyText(notices.get('update-downloaded'))).toBe(t(toastABody(version)));
    } finally {
      pending.resolve({ ok: true, status: 'installing' });
      retry.resolve({ ok: true, status: 'installing' });
      detach();
    }
  },
);

test('a reply-first not-pending outcome withdraws ready and manual recovery before its broadcast', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const { detach } = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._relaunchFailed?.({
      version: '0.3.2',
      downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
    });
    bridge._downloaded?.({ version: '0.3.2' });
    const staleRetry = notices.get('install-failed-0.3.2')?.action?.onClick;
    staleRetry?.();
    pending.resolve({ ok: true, status: 'not-pending' });
    await pending.promise;
    expect(notices.has('update-downloaded')).toBe(false);
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    bridge._relaunchFailed?.({
      version: '0.3.2',
      dismissPending: true,
      reason: 'no-longer-pending',
    });
    expect(notices.has('update-downloaded')).toBe(false);
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    bridge._downloaded?.({ version: '0.3.3' });
    bridge.update.relaunchNow.mockResolvedValue({ ok: false, reason: 'cloud-drain-incomplete' });
    staleRetry?.();
    await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.3')).toBe(true));
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    expect(bodyText(notices.get('update-downloaded'))).toBe(t(toastABody('0.3.3')));
  } finally {
    pending.resolve({ ok: true, status: 'not-pending' });
    detach();
  }
});

test('a newer-version retry clears the older manual card during progress and restores it after refusal', async () => {
  const bridge = makeFakeBridge();
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const notices = new Map<string, UpdateNotice>();
  const { detach } = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  const downloadUrl = 'https://github.com/inkeep/openknowledge/releases';
  try {
    bridge._relaunchFailed?.({ version: '0.3.2', downloadUrl });
    notices.get('install-failed-0.3.2')?.action?.onClick?.();
    bridge._downloaded?.({ version: '0.3.3' });
    bridge._relaunchFailed?.({ version: '0.3.3', reason: 'cloud-recovery-held' });
    first.resolve({ ok: false, reason: 'cloud-recovery-held' });
    await first.promise;
    notices.get('relaunch-error-0.3.3')?.action?.onClick?.();
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    const active = pickActiveNotice([...notices.values()]);
    expect(bodyText(active)).toBe('Relaunching to update…');
    expect(active?.dismissible).toBe(false);
    bridge._downloaded?.({ version: '0.3.3' });
    bridge._relaunchFailed?.({ version: '0.3.3', reason: 'cloud-drain-incomplete' });
    second.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
    await second.promise;
    notices.delete('relaunch-error-0.3.3');
    expect(notices.get('install-failed-0.3.2')?.secondaryAction).toMatchObject({
      kind: 'external',
      href: downloadUrl,
    });
    expect(bodyText(notices.get('update-downloaded'))).toBe(t(toastABody('0.3.3')));
  } finally {
    first.resolve({ ok: true, status: 'installing' });
    second.resolve({ ok: true, status: 'installing' });
    detach();
  }
});

test.each(['event-first', 'rejection-first'] as const)(
  'generic relaunch failure preserves manual recovery with %s settlement',
  async (order) => {
    const bridge = makeFakeBridge();
    const pending = Promise.withResolvers<unknown>();
    bridge.update.relaunchNow.mockReturnValue(pending.promise);
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    const downloadUrl = 'https://github.com/inkeep/openknowledge/releases';
    const failed = () => {
      bridge._downloaded?.({ version: '0.3.2' });
      bridge._relaunchFailed?.({ version: '0.3.2', message: 'could not save the update state' });
    };
    try {
      bridge._relaunchFailed?.({ version: '0.3.2', downloadUrl });
      notices.get('install-failed-0.3.2')?.action?.onClick?.();
      if (order === 'event-first') failed();
      pending.reject(new Error('SYNTHETIC-PRIVATE /private/update'));
      await pending.promise.catch(() => undefined);
      if (order === 'rejection-first') failed();
      expect(pickActiveNotice([...notices.values()])?.id).toBe('relaunch-error-0.3.2');
      const recovery = notices.get('install-failed-0.3.2');
      expect(labelText(recovery?.secondaryAction?.label)).toBe('Download');
      expect(recovery?.secondaryAction).toMatchObject({ kind: 'external', href: downloadUrl });
      expect(labelText(recovery?.action?.label)).toBe('Try again');
      expect(JSON.stringify([...notices.values()])).not.toContain('SYNTHETIC-PRIVATE');
    } finally {
      detach();
    }
  },
);

test.each([
  ['relaunching', 'card-first'],
  ['relaunching', 'progress-first'],
  ['fetching-latest', 'card-first'],
  ['fetching-latest', 'progress-first'],
] as const)(
  'the didn’t-install card stays ahead of %s progress started elsewhere, %s',
  (progress, order) => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    const armCard = () =>
      bridge._relaunchFailed?.({
        version: '0.3.2',
        downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
      });
    try {
      if (order === 'card-first') armCard();
      bridge._downloaded?.({ version: '0.3.2' });
      if (order === 'progress-first') armCard();
      if (progress === 'relaunching') bridge._relaunching?.({ version: '0.3.2' });
      else bridge._fetchingLatest?.({ version: '0.3.2' });
      expect(notices.get('update-downloaded')?.dismissible).toBe(false);
      expect(pickActiveNotice([...notices.values()])?.id).toBe('install-failed-0.3.2');
    } finally {
      detach();
    }
  },
);

test.each(['refusal', 'rejection'] as const)(
  'late %s from an older attempt cannot replace newer retry progress',
  async (outcome) => {
    const bridge = makeFakeBridge();
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    bridge.update.relaunchNow
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const notices = new Map<string, UpdateNotice>();
    const { detach } = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    try {
      bridge._downloaded?.({ version: '0.3.2' });
      notices.get('update-downloaded')?.action?.onClick?.();
      bridge._relaunchFailed?.({ version: '0.3.2', reason: 'cloud-recovery-held' });
      const retry = notices.get('relaunch-error-0.3.2')?.action?.onClick;
      retry?.();
      if (outcome === 'refusal') first.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
      else first.reject(new Error('SYNTHETIC-PRIVATE /private/update'));
      await first.promise.catch(() => undefined);
      const active = pickActiveNotice([...notices.values()]);
      expect(bodyText(active)).toBe('Relaunching to update…');
      expect(active?.dismissible).toBe(false);
      retry?.();
      expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(2);
    } finally {
      first.resolve({ ok: true, status: 'installing' });
      second.resolve({ ok: true, status: 'installing' });
      detach();
    }
  },
);

test('an installing acknowledgment retains manual recovery for a later generic watchdog failure', async () => {
  const bridge = makeFakeBridge();
  const reply = Promise.withResolvers<OkUpdateRelaunchResult>();
  bridge.update.relaunchNow.mockReturnValueOnce(reply.promise);
  const notices = new Map<string, UpdateNotice>();
  const { detach } = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  const downloadUrl = 'https://github.com/inkeep/openknowledge/releases';
  try {
    bridge._relaunchFailed?.({ version: '0.3.2', downloadUrl });
    notices.get('install-failed-0.3.2')?.action?.onClick?.();
    reply.resolve({ ok: true, status: 'installing' });
    await reply.promise;
    bridge._downloaded?.({ version: '0.3.2' });
    bridge._relaunchFailed?.({ version: '0.3.2', message: 'the update timed out' });
    expect(notices.get('install-failed-0.3.2')?.secondaryAction).toMatchObject({
      kind: 'external',
      href: downloadUrl,
    });
  } finally {
    detach();
  }
});

test('explicit withdrawal prevents a late rejection from restoring manual recovery', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const { detach } = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._relaunchFailed?.({
      version: '0.3.2',
      downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
    });
    notices.get('install-failed-0.3.2')?.action?.onClick?.();
    bridge._downloaded?.({ version: null });
    pending.reject(new Error('SYNTHETIC-PRIVATE /private/update'));
    await pending.promise.catch(() => undefined);
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    expect(notices.has('update-downloaded')).toBe(false);
  } finally {
    detach();
  }
});

test('a manual install outcome restores recovery and the latest announced offer', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const { detach } = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._relaunchFailed?.({
      version: '0.3.2',
      downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
    });
    notices.get('install-failed-0.3.2')?.action?.onClick?.();
    bridge._downloaded?.({ version: '0.3.3' });
    pending.resolve({ ok: true, status: 'manual' });
    await pending.promise;
    expect(labelText(notices.get('install-failed-0.3.2')?.secondaryAction?.label)).toBe('Download');
    expect(bodyText(notices.get('update-downloaded'))).toBe(t(toastABody('0.3.3')));
  } finally {
    pending.resolve({ ok: true, status: 'manual' });
    detach();
  }
});

describe('holding the relaunch for working agents', () => {
  const chat = (
    threadId: string,
    why: OkUpdateWaitingChat['why'],
    title = `Chat ${threadId}`,
  ): OkUpdateWaitingChat => ({ threadId, title, why, brain: { kind: 'folder', projectId: 'p1' } });

  function attached() {
    const bridge = makeFakeBridge();
    const added: UpdateNotice[] = [];
    const dismissed: string[] = [];
    attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => added.push(notice),
      (id) => dismissed.push(id),
    );
    return { bridge, added, dismissed };
  }

  function armed() {
    const rig = attached();
    rig.bridge._downloaded?.({ version: '0.1.1' });
    return rig;
  }

  async function relaunchIntoWaiting(rig: ReturnType<typeof armed>) {
    rig.bridge.update.relaunchNow.mockResolvedValueOnce({ ok: true, status: 'waiting-for-agents' });
    rig.added[0]?.action?.onClick?.();
    await vi.waitFor(() => expect(rig.bridge.update.relaunchNow).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await Promise.resolve();
  }

  const lastWaiting = (rig: ReturnType<typeof armed>) =>
    rig.added.findLast((n) => n.id === 'update-waiting-for-agents');

  test('a waiting result is success: no blocked or failure notice, ready card stays armed', async () => {
    const rig = armed();
    await relaunchIntoWaiting(rig);
    expect(rig.added.some((n) => n.variant === 'error')).toBe(false);
    expect(rig.added.at(-1)?.id).toBe('update-downloaded');
    expect(labelText(rig.added.at(-1)?.action?.label)).toBe('Relaunch');
  });

  test('the waiting broadcast shows a persistent notice with a row per chat and both actions', () => {
    const rig = armed();
    rig.bridge._waiting?.({
      version: '0.1.1',
      phase: 'waiting',
      chats: [chat('a', 'working'), chat('b', 'needs-you'), chat('c', 'background-command')],
    });
    const notice = lastWaiting(rig);
    expect(bodyText(notice)).toBe('Update installs when your agents finish');
    expect(notice?.persistent).toBe(true);
    expect(notice?.priority).toBeLessThan(5);
    expect(notice?.chats?.map((c) => [c.title, t(c.why), c.emphasized])).toEqual([
      ['Chat a', 'Working', false],
      ['Chat b', 'Waiting on you', true],
      ['Chat c', 'Running a background command', false],
    ]);
    expect(labelText(notice?.action?.label)).toBe('Relaunch now');
    expect(labelText(notice?.secondaryAction?.label)).toBe('Cancel');
  });

  test.each([
    ['was opened during the wait', () => {}],
    [
      'had its ready card dismissed earlier',
      (rig: ReturnType<typeof attached>) => {
        rig.bridge._downloaded?.({ version: '0.1.1' });
        rig.bridge._downloaded?.({ version: null });
      },
    ],
  ])(
    'closing the waiting notice leaves the card in a window that %s, and the card goes when the wait ends',
    (_how, before) => {
      const rig = attached();
      before(rig);
      rig.bridge._waiting?.({ version: '0.1.1', phase: 'waiting', chats: [chat('a', 'working')] });
      lastWaiting(rig)?.onDismiss?.();

      const card = rig.added.at(-1);
      expect(card?.id).toBe('update-downloaded');
      expect(bodyText(card)).toBe('Version 0.1.1 is ready');
      expect(labelText(card?.description)).toBe('Installs when your agents finish.');
      card?.action?.onClick?.();
      expect(rig.bridge.update.cancelRelaunch).toHaveBeenCalledTimes(1);

      const shown = rig.added.length;
      rig.dismissed.length = 0;
      rig.bridge._waiting?.({ version: '0.1.1', phase: 'ended', chats: [] });
      expect(rig.added).toHaveLength(shown);
      expect(rig.dismissed).toContain('update-downloaded');
    },
  );

  test('a dismissed waiting notice stays closed until the phase changes', () => {
    const rig = armed();
    rig.bridge._waiting?.({ version: '0.1.1', phase: 'waiting', chats: [chat('a', 'working')] });
    lastWaiting(rig)?.onDismiss?.();
    const before = rig.added.length;
    rig.bridge._waiting?.({ version: '0.1.1', phase: 'waiting', chats: [chat('b', 'working')] });
    expect(rig.added).toHaveLength(before);
    rig.bridge._waiting?.({ version: '0.1.1', phase: 'stopping', chats: [] });
    expect(bodyText(lastWaiting(rig))).toBe('Stopping agents…');
  });

  test('the relaunching broadcast removes the waiting notice', () => {
    const rig = armed();
    rig.bridge._waiting?.({ version: '0.1.1', phase: 'waiting', chats: [chat('a', 'working')] });
    rig.dismissed.length = 0;
    rig.bridge._relaunching?.({ version: '0.1.1' });
    expect(rig.dismissed).toContain('update-waiting-for-agents');
  });
});

describe('download progress — ok:update:download-progress', () => {
  function attach() {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissed: string[] = [];
    const progress: Array<{ version: string; percent: number } | null> = [];
    attachUpdateSubscribers(
      castBridge(bridge),
      addNotice,
      (id: string) => {
        dismissed.push(id);
      },
      undefined,
      undefined,
      (value) => {
        progress.push(value);
      },
    );
    return { bridge, addNotice, dismissed, progress };
  }

  test('a background download shows nothing', () => {
    const { bridge, addNotice, progress } = attach();
    bridge._downloadProgress?.({ version: '1.8.0', percent: 40 });
    expect(addNotice).not.toHaveBeenCalled();
    expect(progress).toEqual([]);
  });

  test('relaunching replaces the download card and later progress stays silent', () => {
    const { bridge, addNotice, progress } = attach();
    bridge._fetchingLatest?.({ version: '1.8.0' });
    bridge._downloadProgress?.({ version: '1.8.0', percent: 100 });
    bridge._relaunching?.({ version: '1.8.0' });
    const callsAfterRelaunch = addNotice.mock.calls.length;
    bridge._downloadProgress?.({ version: '1.8.0', percent: 100 });

    expect(bodyText(addNotice.mock.calls.at(-1)?.[0])).toBe('Relaunching to update…');
    expect(addNotice).toHaveBeenCalledTimes(callsAfterRelaunch);
    expect(progress.at(-1)).toEqual({ version: '1.8.0', percent: 100 });
  });

  test('a failed relaunch withdraws the download card at its last percent, and later progress stays silent', () => {
    const { bridge, addNotice, dismissed, progress } = attach();
    bridge._fetchingLatest?.({ version: '1.8.0' });
    bridge._downloadProgress?.({ version: '1.8.0', percent: 30 });
    bridge._relaunchFailed?.({ version: '1.8.0', message: 'boom', dismissPending: true });
    const callsAfterFailure = addNotice.mock.calls.length;
    bridge._downloadProgress?.({ version: '1.8.0', percent: 45 });

    expect(dismissed).toContain('update-downloaded');
    expect(progress.at(-1)).toEqual({ version: '1.8.0', percent: 30 });
    expect(addNotice).toHaveBeenCalledTimes(callsAfterFailure);
  });

  test('an update that finishes downloading during a relaunch started elsewhere ends the fetch, so a later download stays silent', () => {
    const { bridge, addNotice } = attach();
    bridge._fetchingLatest?.({ version: '1.8.0' });
    bridge._downloaded?.({ version: '1.8.0' });
    const callsAfterDownloaded = addNotice.mock.calls.length;
    bridge._downloadProgress?.({ version: '1.9.0', percent: 10 });

    expect(bodyText(addNotice.mock.calls.at(-1)?.[0])).toBe(t(toastABody('1.8.0')));
    expect(addNotice).toHaveBeenCalledTimes(callsAfterDownloaded);
  });
});
