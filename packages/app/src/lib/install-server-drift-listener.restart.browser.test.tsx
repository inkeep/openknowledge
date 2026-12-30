import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
} from '@/components/header-banner-toast.test-helper';
import { ServerRestartOfferBanner } from '@/components/ServerRestartOfferBanner';
import * as support from '@/lib/brain-api-support';
import type { OkDesktopBridge, OkServerRestartOutcome } from '@/lib/desktop-bridge-types';
import * as drift from '@/lib/install-server-drift-listener';
import { restartCollabServer } from '@/lib/restart-collab-server';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const shown = vi.spyOn(toast, 'show');
const cleared = vi.spyOn(toast, 'clear');
const publications = () => shown.mock.calls.map(([notice]) => notice);
const errors = () => publications().filter(({ tone }) => tone === 'error');
const progress = () => publications().find(({ lifetime }) => lifetime?.kind === 'loading');

const RESTART_LABEL = "Restart with this app's version";

const searchEvidence = { procedure: 'brains.search', source: 'gateway', status: 200 } as const;

function makeBridge(restart: () => Promise<OkServerRestartOutcome> = async () => ({ ok: true })) {
  const restartServer = vi.fn(restart);
  const bridge = {
    onServerRestarted: () => () => {},
    restartServer,
  } as unknown as OkDesktopBridge;
  return { bridge, restartServer };
}

async function showOffer() {
  if (drift.serverRestartOffer.getSnapshot() === null)
    throw new Error('no restart prompt was offered');
  renderWithI18n(
    <>
      <BannerToaster />
      <ServerRestartOfferBanner />
    </>,
  );
  const prompt = await screen.findByTestId('server-restart-offer-banner');
  return {
    prompt,
    gone: () =>
      waitFor(() => expect(screen.queryByTestId('server-restart-offer-banner')).toBeNull()),
    restart: () => fireEvent.click(within(prompt).getByRole('button', { name: RESTART_LABEL })),
    dismiss: () => fireEvent.click(closeToastButton(prompt)),
  };
}

afterEach(async () => {
  drift.serverRestartOffer.getSnapshot()?.onDismiss();
  await closeBannerToasts();
  support.resetBrainApiReportsForTests();
  vi.clearAllMocks();
});

describe('the restart prompt', () => {
  test('pressing restart dismisses the prompt, and a restart that then fails shows the failure in place of its progress', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = Promise.withResolvers<OkServerRestartOutcome>();
    const h = makeBridge(() => outcome.promise);
    const stop = drift.installServerDriftListener({ bridge: h.bridge });
    support.reportServerWithoutBrainApi(searchEvidence);

    const offer = await showOffer();
    await act(async () => offer.restart());

    await offer.gone();
    expect(await screen.findByRole('dialog', { name: 'Restarting the server…' })).toBeVisible();
    await act(async () => outcome.resolve({ ok: false, reason: 'other' }));
    expect(h.restartServer).toHaveBeenCalledExactlyOnceWith();
    const title =
      "Couldn't restart the server. Wait a moment, then try again. If that doesn't help, restart your computer.";
    const failure = await screen.findByRole('dialog', { name: title });
    expect(failure).toBeVisible();
    expect(screen.queryByText('Restarting the server…')).toBeNull();
    expect(errors()).toEqual([
      expect.objectContaining({ title, lifetime: { kind: 'until-closed' } }),
    ]);

    await act(async () =>
      fireEvent.click(within(failure).getByRole('button', { name: 'Try again' })),
    );
    expect(h.restartServer).toHaveBeenCalledTimes(2);
    stop?.();
    warn.mockRestore();
  });

  test('the notice of a failed restart goes once the server was restarted another way', async () => {
    const h = makeBridge(async () => ({ ok: false, reason: 'other' }));
    const stop = drift.installServerDriftListener({ bridge: h.bridge });
    renderWithI18n(<BannerToaster />);
    await act(() => drift.restartServerWithAppVersion(h.bridge));
    const failure = await screen.findByRole('dialog', { name: /^Couldn't restart the server/ });

    await act(async () => {
      await restartCollabServer(makeBridge().bridge);
    });

    await waitFor(() => expect(failure).not.toBeInTheDocument());
    stop?.();
  });

  test('a server without the brain API shows the restart prompt once, and a restart that succeeds clears its progress toast', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = makeBridge();
    const stop = drift.installServerDriftListener({ bridge: h.bridge });

    const offers: unknown[] = [];
    const stopRecording = drift.serverRestartOffer.subscribe(() => {
      const offer = drift.serverRestartOffer.getSnapshot();
      if (offer !== null) offers.push(offer);
    });
    support.reportServerWithoutBrainApi(searchEvidence);
    support.reportServerWithoutBrainApi(searchEvidence);

    expect(offers).toHaveLength(1);
    const offer = await showOffer();
    const { prompt } = offer;
    expect(prompt.dataset.type).toBe('warning');
    expect(prompt.textContent).toContain(drift.serverWithoutBrainApiToastBody());
    expect(prompt.textContent).toContain(drift.restartDisruptionWarning());
    await act(async () => offer.restart());
    await offer.gone();
    expect(h.restartServer).toHaveBeenCalledExactlyOnceWith();
    expect(progress()?.id).toEqual(expect.any(String));
    expect(cleared).toHaveBeenCalledWith(progress()?.id);
    expect(errors()).toEqual([]);

    stop?.();
    support.resetBrainApiReportsForTests();
    support.reportServerWithoutBrainApi(searchEvidence);
    expect(offers).toHaveLength(1);
    stopRecording();
    warn.mockRestore();
  });

  test('a restart that recreates the window (invoke rejects) shows no failure toast and clears its progress toast', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = makeBridge(() => Promise.reject(new Error('channel closed')));
    const stop = drift.installServerDriftListener({ bridge: h.bridge });
    support.reportServerWithoutBrainApi(searchEvidence);

    const offer = await showOffer();
    await act(async () => offer.restart());

    const progressId = progress()?.id;
    expect(progressId).toEqual(expect.any(String));
    expect(errors()).toEqual([]);
    expect(cleared).toHaveBeenCalledWith(progressId);
    stop?.();
    warn.mockRestore();
  });

  test('dismissing the prompt hides it without restarting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = makeBridge();
    const stop = drift.installServerDriftListener({ bridge: h.bridge });
    support.reportServerWithoutBrainApi(searchEvidence);

    const offer = await showOffer();
    offer.dismiss();

    await offer.gone();
    expect(drift.serverRestartOffer.getSnapshot()).toBeNull();
    expect(h.restartServer).not.toHaveBeenCalled();
    stop?.();
    warn.mockRestore();
  });
});
