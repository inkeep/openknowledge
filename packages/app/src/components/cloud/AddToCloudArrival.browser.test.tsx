import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BannerToaster, closeBannerToasts } from '@/components/header-banner-toast.test-helper';
import { Textarea } from '@/components/ui/textarea';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { CONVERT_STATUS_POLL_MS } from '@/lib/cloud-convert';
import type { CloudConvertPreview, CloudConvertStatus } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AddToCloudArrival } from './AddToCloudArrival';
import { LazyAddToCloudDialog } from './LazyAddToCloudDialog';

const ORIGIN = 'https://cloud.example';
const CLOUD_SERVER = parseCloudServer(ORIGIN);
const MOVED_BRAIN = parseCloudBrainId('3f1c2b7a-9d4e-4c61-8a2f-5b6d7e8f9a01');
const OTHER_BRAIN = parseCloudBrainId('7a2e4c19-0b3d-4f58-9c6e-1d2f3a4b5c6d');
const LOCAL_BRAIN = parseDeviceBrainId('9b2d3c4e-5f60-4a7b-8c9d-0e1f2a3b4c5d');

beforeAll(async () => {
  await page.viewport(1280, 800);
  await LazyAddToCloudDialog.preload();
});

afterEach(async () => {
  await closeBannerToasts();
  switchBrainScope({ brainPath: null });
});

function arriveAt(brainId: typeof MOVED_BRAIN): void {
  if (CLOUD_SERVER === undefined || brainId === undefined)
    throw new Error('a fixture value was refused');
  act(() => {
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: CLOUD_SERVER, accountId: 'account-a' },
        workspaceId: 'workspace',
        brainId,
      },
      name: 'Team Notes',
    });
  });
}

async function expectDialogClosed(name?: string): Promise<void> {
  await expect.element(page.getByRole('dialog', { name })).not.toBeInTheDocument();
}

function showLocalBrain(): void {
  if (LOCAL_BRAIN === undefined) throw new Error('a fixture value was refused');
  act(() => {
    enterBrain({
      brain: { host: 'device', brainId: LOCAL_BRAIN },
      server: 'http://127.0.0.1:54321',
    });
  });
}

function leaveBrain(): void {
  act(() => {
    switchBrainScope({ brainPath: null });
  });
}

function moveInto(brainId: typeof MOVED_BRAIN, stage: CloudConvertStatus['stage']) {
  if (brainId === undefined) throw new Error('a fixture value was refused');
  const status: { current: CloudConvertStatus } = {
    current: {
      attemptId: crypto.randomUUID(),
      stage,
      progress: null,
      problem: null,
      planLimit: null,
      message: null,
      projectUrl: cloudBrainBaseUrl(ORIGIN, brainId),
      canStop: false,
      canResume: false,
      waiting: [],
    },
  };
  const bridge = {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(
        async (): Promise<CloudConvertPreview> => ({
          ok: false,
          reason: 'converting',
        }),
      ),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: status.current.attemptId })),
      convertStatus: vi.fn(async (): Promise<CloudConvertStatus | null> => status.current),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
      convertResume: vi.fn(async () => ({ ok: true as const })),
    },
  };
  return { bridge, status };
}

async function readsSettled(bridge: ReturnType<typeof moveInto>['bridge']) {
  await act(async () => {
    await Promise.all(bridge.cloud.convertStatus.mock.results.map((result) => result.value));
  });
}

async function statusAnswered(bridge: ReturnType<typeof moveInto>['bridge']) {
  expect(bridge.cloud.convertStatus).toHaveBeenCalled();
  await readsSettled(bridge);
}

function expectNoMoveShown(): void {
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
}

test('a window that reaches the cloud brain its move created after the move finished shows that it is done, not again once closed when its host mounts again, and still shows its next move', async () => {
  const { bridge, status } = moveInto(MOVED_BRAIN, 'ready');
  arriveAt(MOVED_BRAIN);
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);

  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('This brain is now in the cloud');
  await userEvent.click(within(dialog).getByTestId('add-to-cloud-close'));
  await expectDialogClosed();

  cleanup();
  bridge.cloud.convertStatus.mockClear();
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await statusAnswered(bridge);

  expectNoMoveShown();

  status.current = { ...status.current, attemptId: crypto.randomUUID(), stage: 'uploading' };
  showLocalBrain();
  leaveBrain();

  await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
});

test('a move still running shows again when the window host mounts again before its dialog was closed', async () => {
  const { bridge } = moveInto(MOVED_BRAIN, 'uploading');
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });

  cleanup();
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);

  const dialog = await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  expect(within(dialog).getByTestId('add-to-cloud-stage-uploading').dataset.state).toBe('current');
});

test('a dialog the window opens for a running move starts on that move, not on setup', async () => {
  const { bridge, status } = moveInto(MOVED_BRAIN, 'uploading');
  bridge.cloud.convertStatus
    .mockImplementation(() => new Promise<CloudConvertStatus | null>(() => {}))
    .mockResolvedValueOnce(status.current);
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);

  const dialog = await screen.findByRole('dialog');

  expect(screen.getByRole('dialog', { name: 'Moving this brain to the cloud' })).toBe(dialog);
});

test('a window whose local brain page goes away mid-move keeps showing the move, through the switch to the cloud brain', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { bridge, status } = moveInto(MOVED_BRAIN, 'uploading');
  showLocalBrain();
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await readsSettled(bridge);
  expectNoMoveShown();

  leaveBrain();

  const dialog = await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  expect(within(dialog).getByTestId('add-to-cloud-stage-uploading').dataset.state).toBe('current');
  status.current = { ...status.current, stage: 'connecting' };
  arriveAt(MOVED_BRAIN);
  status.current = { ...status.current, stage: 'ready' };
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));

  await waitFor(() => {
    expect(dialog.textContent).toContain('This brain is now in the cloud');
  });
  expect(dialog.isConnected).toBe(true);
});

test('Home shows a paused upload even when the disk check finished before launch', async () => {
  const { bridge, status } = moveInto(MOVED_BRAIN, 'needs-attention');
  status.current = { ...status.current, problem: 'upload-paused', canResume: false };
  renderWithI18n(
    <>
      <BannerToaster />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  const show = await screen.findByRole('button', { name: 'Show details' });
  expect(screen.queryByRole('dialog', { name: 'Moving this brain to the cloud' })).toBeNull();
  await userEvent.click(show);
  const dialog = await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  await expect.element(page.getByTestId('move-recovery')).not.toBeInTheDocument();
  expect(within(dialog).getByTestId('add-to-cloud-problem').textContent).toContain('restart');
  expect(within(dialog).queryByTestId('add-to-cloud-retry')).toBeNull();
  expect(dialog.textContent).toContain('24 hours');
  await userEvent.keyboard('{Escape}');
  await expectDialogClosed('Moving this brain to the cloud');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Show details' })).toHaveFocus());
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();
});

test('a pause reaches Home after hiding the running upload and can itself be hidden', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { bridge, status } = moveInto(MOVED_BRAIN, 'exporting');
  renderWithI18n(
    <>
      <BannerToaster />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  await userEvent.click(await screen.findByTestId('add-to-cloud-hide'));
  await expectDialogClosed();
  await waitFor(expectNoMoveShown);
  status.current = { ...status.current, stage: 'needs-attention', problem: 'upload-paused' };
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
  const show = await screen.findByRole('button', { name: 'Show details' });
  expect(screen.queryByRole('dialog', { name: 'Moving this brain to the cloud' })).toBeNull();
  await userEvent.click(show);
  const paused = await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  expect(paused.textContent).toContain('Upload paused');
  await userEvent.click(within(paused).getByRole('button', { name: 'Hide' }));
  await expectDialogClosed('Moving this brain to the cloud');
  await screen.findByRole('button', { name: 'Show details' });
  await closeBannerToasts();
  renderWithI18n(
    <>
      <BannerToaster />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Show details' }));
  expect(
    (await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' })).textContent,
  ).toContain('Upload paused');
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();
});

test('only Cancel upload discards the pause, and the notice stays off other brains', async () => {
  const { bridge, status } = moveInto(MOVED_BRAIN, 'needs-attention');
  status.current = { ...status.current, problem: 'upload-paused' };
  arriveAt(OTHER_BRAIN);
  renderWithI18n(
    <>
      <BannerToaster />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  await statusAnswered(bridge);
  expectNoMoveShown();
  expect(screen.queryByTestId('move-recovery')).toBeNull();
  leaveBrain();
  await userEvent.click(await screen.findByRole('button', { name: 'Show details' }));
  bridge.cloud.convertDismiss.mockImplementation(async () => {
    bridge.cloud.convertStatus.mockResolvedValue(null);
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Cancel upload' }));
  expect(bridge.cloud.convertDismiss).toHaveBeenCalledWith(status.current.attemptId);
  await expectDialogClosed();
  await waitFor(expectNoMoveShown);
});

test('a notice cancelled elsewhere returns keyboard focus to Home without opening details', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { bridge, status } = moveInto(MOVED_BRAIN, 'needs-attention');
  status.current = { ...status.current, problem: 'upload-paused' };
  renderWithI18n(
    <>
      <main data-slot="shell-content" tabIndex={-1}>
        Home
      </main>
      <BannerToaster />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  const show = await screen.findByRole('button', { name: 'Show details' });
  show.focus();
  expect(show).toHaveFocus();
  bridge.cloud.convertStatus.mockResolvedValue(null);
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
  await expect.element(page.getByTestId('move-recovery')).not.toBeInTheDocument();
  expect(screen.getByRole('main')).toHaveFocus();
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();
});

test('after cancelling an upload, Home offers the other paused upload', async () => {
  const { bridge, status } = moveInto(MOVED_BRAIN, 'needs-attention');
  status.current = { ...status.current, problem: 'upload-paused' };
  const older = crypto.randomUUID();
  bridge.cloud.convertDismiss
    .mockImplementationOnce(async () => {
      status.current = { ...status.current, attemptId: older };
    })
    .mockImplementationOnce(async () => {
      bridge.cloud.convertStatus.mockResolvedValue(null);
    });
  renderWithI18n(
    <>
      <BannerToaster />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  for (const id of [status.current.attemptId, older]) {
    await userEvent.click(await screen.findByRole('button', { name: 'Show details' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel upload' }));
    await expectDialogClosed('Moving this brain to the cloud');
    expect(bridge.cloud.convertDismiss).toHaveBeenLastCalledWith(id);
  }
});

test('a paused upload cancelled in another window disappears from Home', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { bridge, status } = moveInto(MOVED_BRAIN, 'needs-attention');
  status.current = { ...status.current, problem: 'upload-paused' };
  renderWithI18n(
    <>
      <BannerToaster />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Show details' }));
  await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  bridge.cloud.convertStatus.mockResolvedValue(null);
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
  await expectDialogClosed('Moving this brain to the cloud');
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();
});

test('when cancellation leaves a folder offline, Try again retries recovery without starting setup', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { bridge, status } = moveInto(MOVED_BRAIN, 'needs-attention');
  status.current = { ...status.current, problem: 'upload-paused' };
  const cancelled = Promise.withResolvers<void>();
  bridge.cloud.convertDismiss
    .mockImplementationOnce(() => cancelled.promise)
    .mockImplementation(async () => {
      bridge.cloud.convertStatus.mockResolvedValue(null);
    });
  renderWithI18n(
    <>
      <BannerToaster />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Show details' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Cancel upload' }));
  await userEvent.keyboard('{Escape}');
  expect(
    screen.getByRole('dialog', { name: 'Moving this brain to the cloud' }),
  ).toBeInTheDocument();
  status.current = { ...status.current, stage: 'failed', problem: 'move-unconfirmed' };
  act(() => cancelled.reject(new Error('Folder offline')));
  await screen.findByTestId('add-to-cloud-close-error');
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
  const dialog = screen.getByRole('dialog', { name: 'Moving this brain to the cloud' });
  expect(dialog.textContent).not.toContain('Upload paused');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
  await expectDialogClosed('Moving this brain to the cloud');
  expect(bridge.cloud.convertDismiss).toHaveBeenCalledTimes(2);
  expect(bridge.cloud.convertPreview).not.toHaveBeenCalled();
});

test('a window showing no brain offers to open the cloud brain of a move that finished while no window held it', async () => {
  const { bridge, status } = moveInto(MOVED_BRAIN, 'needs-attention');
  status.current = {
    ...status.current,
    problem: 'cloud-open-failed',
    message: 'The cloud did not answer.',
    canResume: true,
  };
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);

  const dialog = await screen.findByRole('dialog');
  await userEvent.click(within(dialog).getByTestId('add-to-cloud-resume'));

  expect(bridge.cloud.convertResume).toHaveBeenCalledWith(status.current.attemptId);
});

test('a window that lands on any other cloud brain shows no move', async () => {
  const { bridge } = moveInto(MOVED_BRAIN, 'ready');
  arriveAt(OTHER_BRAIN);
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await statusAnswered(bridge);

  expectNoMoveShown();

  arriveAt(MOVED_BRAIN);
  await screen.findByRole('dialog');
});

const HIDDEN_OVER = [
  { where: 'Home', arrive: () => {} },
  { where: 'its cloud brain', arrive: () => arriveAt(MOVED_BRAIN) },
];

test.each(HIDDEN_OVER)(
  'a move hidden over $where that ends well stays hidden',
  async ({ arrive }) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { bridge, status } = moveInto(MOVED_BRAIN, 'connecting');
    arrive();
    renderWithI18n(<AddToCloudArrival bridge={bridge} />);
    await userEvent.click(await screen.findByTestId('add-to-cloud-hide'));
    await expectDialogClosed();

    status.current = { ...status.current, stage: 'ready' };
    bridge.cloud.convertStatus.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
    await statusAnswered(bridge);
    expectNoMoveShown();
  },
);

test.each(HIDDEN_OVER)(
  'a move hidden over $where that ends with brain settings left behind comes back at its last step, once',
  async ({ arrive }) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { bridge, status } = moveInto(MOVED_BRAIN, 'connecting');
    arrive();
    renderWithI18n(<AddToCloudArrival bridge={bridge} />);
    await userEvent.click(await screen.findByTestId('add-to-cloud-hide'));
    await expectDialogClosed();

    status.current = { ...status.current, stage: 'ready', settingsNotMoved: true };
    await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
    const ended = await screen.findByTestId('add-to-cloud-ready');
    expect(ended.textContent).toContain('Brain settings still need attention.');

    await userEvent.click(screen.getByTestId('add-to-cloud-close'));
    await expectDialogClosed();
    await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
    await statusAnswered(bridge);
    expectNoMoveShown();
  },
);

test('a move watched to its end with brain settings left behind does not come back once closed', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { bridge, status } = moveInto(MOVED_BRAIN, 'connecting');
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await screen.findByTestId('add-to-cloud-hide');
  status.current = { ...status.current, stage: 'ready', settingsNotMoved: true };
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));

  await userEvent.click(await screen.findByTestId('add-to-cloud-close'));
  await expectDialogClosed();
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
  await statusAnswered(bridge);
  expectNoMoveShown();
});

test('a move waiting for the answer to Stop setup goes away with its question when the window opens a local brain', async () => {
  const { bridge, status } = moveInto(MOVED_BRAIN, 'uploading');
  status.current = { ...status.current, canStop: true };
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await userEvent.click(await screen.findByTestId('add-to-cloud-stop'));
  await screen.findByRole('alertdialog', { name: 'Stop setup?' });

  showLocalBrain();
  await expectDialogClosed('Moving this brain to the cloud');
  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
});

test('a stopped move shown over Home goes away when the window opens a local brain, and does not come back with Home', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { bridge, status } = moveInto(MOVED_BRAIN, 'uploading');
  renderWithI18n(<AddToCloudArrival bridge={bridge} />);
  await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  status.current = { ...status.current, stage: 'stopped' };
  await act(() => vi.advanceTimersByTimeAsync(CONVERT_STATUS_POLL_MS));
  await screen.findByTestId('add-to-cloud-stopped');

  showLocalBrain();
  await expectDialogClosed('Moving this brain to the cloud');
  expect(bridge.cloud.convertDismiss).not.toHaveBeenCalled();

  leaveBrain();
  await statusAnswered(bridge);
  expectNoMoveShown();
});

test('hiding a move the window opened over a note puts the caret back in the note', async () => {
  const { bridge } = moveInto(MOVED_BRAIN, 'uploading');
  showLocalBrain();
  renderWithI18n(
    <>
      <Textarea aria-label="Note" />
      <AddToCloudArrival bridge={bridge} />
    </>,
  );
  const note = screen.getByRole('textbox', { name: 'Note' });
  await userEvent.click(note);
  expect(document.activeElement).toBe(note);

  leaveBrain();
  const dialog = await screen.findByRole('dialog', { name: 'Moving this brain to the cloud' });
  await waitFor(() => {
    expect(dialog.contains(document.activeElement)).toBe(true);
  });
  await userEvent.click(within(dialog).getByTestId('add-to-cloud-hide'));

  await expect.element(page.getByRole('textbox', { name: 'Note' })).toHaveFocus();
});
