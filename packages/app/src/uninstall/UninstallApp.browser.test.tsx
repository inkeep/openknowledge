import {
  type OkUninstallBridge,
  UNINSTALL_RESULT_WAIT_TIMEOUT_MS,
  type UninstallDispatchResult,
  type UninstallIntent,
  type UninstallScreenSpec,
} from '@inkeep/openknowledge-core';
import { act, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  advanceTime,
  clickAndFlush,
  framesPassed,
  useControlledTime,
} from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallApp } from './UninstallApp';

type Answer = () => Promise<UninstallDispatchResult>;

const answersWith = (result: UninstallDispatchResult): Answer => vi.fn(async () => result);
const shows = (spec: UninstallScreenSpec): Answer => answersWith({ kind: 'screen', screen: spec });
const refuses = answersWith({ kind: 'refused', reason: 'unknown-window' });
const losesTheChannel: Answer = () => Promise.reject(new Error('ipc channel closed'));
const neverAnswers: Answer = () => new Promise(() => {});
const progress = shows({ kind: 'progress', awaitResult: true });
const succeeded = shows({ kind: 'result', outcome: 'success' });

const UNAVAILABLE = 'Unable to show the cleanup result';

function mainAnswering(
  ...answers: readonly [Answer, ...Answer[]]
): OkUninstallBridge & { readonly asked: () => number } {
  let asked = 0;
  return {
    ready: () => {
      const answer = answers[Math.min(asked, answers.length - 1)] ?? answers[0];
      asked += 1;
      return answer();
    },
    send: async () => ({ kind: 'accepted' }),
    asked: () => asked,
  };
}

async function openWindow(bridge: OkUninstallBridge | undefined): Promise<void> {
  window.okUninstall = bridge;
  await act(async () => {
    renderWithI18n(<UninstallApp />);
  });
}

afterEach(() => {
  window.okUninstall = undefined;
});

const press = (name: string) => page.getByRole('button', { name, exact: true }).click();

test.for<{
  readonly screen: UninstallScreenSpec;
  readonly answers: readonly (readonly [act: () => Promise<void>, told: UninstallIntent])[];
}>([
  {
    screen: {
      kind: 'picker',
      projects: [
        { path: '/Users/dev/Notes', open: true, recent: true, running: true },
        { path: '/Users/dev/Journal', open: false, recent: true, running: false },
      ],
    },
    answers: [
      [() => press('Cancel'), { kind: 'picker-cancel' }],
      [
        async () => {
          await page
            .getByRole('checkbox', { name: 'Remove OpenKnowledge from /Users/dev/Journal' })
            .click();
          await press('Uninstall OpenKnowledge');
        },
        { kind: 'picker-confirm', selectedIndexes: [1] },
      ],
    ],
  },
  {
    screen: { kind: 'survey', accountEmail: 'reader@example.test' },
    answers: [
      [
        async () => {
          await page.getByRole('radio', { name: 'Something else' }).click();
          await press('Send & continue');
        },
        { kind: 'survey-send', reason: 'other', email: 'reader@example.test' },
      ],
    ],
  },
  {
    screen: { kind: 'survey' },
    answers: [
      [() => press('Skip'), { kind: 'survey-skip' }],
      [
        async () => {
          await page.getByRole('radio', { name: 'Bugs, crashes, or it felt unreliable' }).click();
          await page.getByLabelText("Anything you'd like to add? (optional)").fill('it crashed');
          await page.getByRole('checkbox', { name: 'Let us follow up by email' }).click();
          await page.getByRole('textbox', { name: 'Email address' }).fill('dev@example.test');
          await press('Send & continue');
        },
        {
          kind: 'survey-send',
          reason: 'unreliable',
          note: 'it crashed',
          email: 'dev@example.test',
        },
      ],
    ],
  },
  {
    screen: {
      kind: 'notice',
      notice: {
        title: 'Uninstall OpenKnowledge?',
        paragraphs: ['OpenKnowledge will quit before cleanup starts.'],
        confirmLabel: 'Uninstall OpenKnowledge',
        cancelLabel: 'Cancel',
      },
    },
    answers: [
      [() => press('Cancel'), { kind: 'notice-cancel' }],
      [() => press('Uninstall OpenKnowledge'), { kind: 'notice-confirm' }],
    ],
  },
  {
    screen: { kind: 'result', outcome: 'success' },
    answers: [
      [() => press('Cleanup log'), { kind: 'notice-reveal-log' }],
      [() => userEvent.keyboard('{Escape}'), { kind: 'notice-cancel' }],
      [() => press('Reveal in Finder'), { kind: 'notice-confirm' }],
    ],
  },
  {
    screen: { kind: 'result', outcome: 'failure' },
    answers: [
      [() => press('Cleanup log'), { kind: 'notice-reveal-log' }],
      [() => press('Close'), { kind: 'notice-confirm' }],
    ],
  },
])('main is told exactly what the person answered on the $screen.kind screen', async (row) => {
  const bridge = mainAnswering(shows(row.screen));
  const told = vi.spyOn(bridge, 'send');
  await openWindow(bridge);

  for (const [answer, intent] of row.answers) {
    await answer();
    expect(told).toHaveBeenLastCalledWith(intent);
  }
  expect(told).toHaveBeenCalledTimes(row.answers.length);
});

test('a running cleanup says what is kept and outlasts lost answers until its result replaces it', async ({
  signal,
}) => {
  useControlledTime();
  const bridge = mainAnswering(
    losesTheChannel,
    progress,
    neverAnswers,
    losesTheChannel,
    progress,
    losesTheChannel,
    losesTheChannel,
    succeeded,
  );
  const told = vi
    .spyOn(bridge, 'send')
    .mockImplementation(() => Promise.reject(new Error('ipc channel closed')));
  await openWindow(bridge);

  await advanceTime(250);
  const status = screen.getByRole('status');
  expect(status).toHaveTextContent(
    'Removing OpenKnowledge files…This may take a moment. Your markdown content is kept.',
  );
  await framesPassed(signal);
  expect(told).toHaveBeenCalledExactlyOnceWith({ kind: 'progress-shown' });

  await advanceTime(6_000);
  expect(status).toBeVisible();
  await advanceTime(1_000);
  const result = screen.getByRole('heading', { name: 'OpenKnowledge files were removed' });
  expect(result).toBeVisible();
  expect(screen.queryByRole('status')).toBeNull();
  await advanceTime(UNINSTALL_RESULT_WAIT_TIMEOUT_MS);
  expect(result).toBeVisible();
});

test('a cleanup that never ends stops waiting at its deadline although main keeps answering', async () => {
  useControlledTime();
  const bridge = mainAnswering(progress);
  await openWindow(bridge);

  await advanceTime(2_000);
  expect(bridge.asked()).toBeGreaterThan(5);
  await act(async () => {
    vi.advanceTimersByTime(UNINSTALL_RESULT_WAIT_TIMEOUT_MS - 2_001);
  });
  expect(screen.getByRole('status')).toBeVisible();
  await advanceTime(1);

  expect(screen.getByRole('heading', { name: UNAVAILABLE })).toBeVisible();
  expect(screen.queryByRole('status')).toBeNull();
});

test('a progress window that the quitting app will close itself does not ask for a result', async () => {
  useControlledTime();
  const bridge = mainAnswering(shows({ kind: 'progress' }), refuses);
  await openWindow(bridge);

  await advanceTime(2_000);

  expect(screen.getByRole('status')).toBeVisible();
  expect(bridge.asked()).toBe(1);
});

test.for<{
  readonly main: string;
  readonly answers: readonly [Answer, ...Answer[]] | null;
  readonly asked: number;
}>([
  { main: 'refuses the window', answers: [refuses], asked: 1 },
  { main: 'answers something else', answers: [answersWith({ kind: 'accepted' })], asked: 1 },
  { main: 'cannot be reached', answers: [losesTheChannel], asked: 3 },
  { main: 'refuses during cleanup', answers: [progress, refuses], asked: 2 },
  { main: 'is lost during cleanup', answers: [progress, losesTheChannel], asked: 4 },
  { main: 'has no bridge', answers: null, asked: 0 },
])(
  'when main $main, the window stops asking, says cleanup may still be running and can be closed',
  async ({ answers, asked }) => {
    useControlledTime();
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    onTestFinished(() => close.mockRestore());
    const bridge = answers === null ? undefined : mainAnswering(...answers);
    await openWindow(bridge);

    await advanceTime(1_000);
    expect(screen.getByRole('alertdialog', { name: UNAVAILABLE })).toHaveAccessibleDescription(
      'Cleanup may still be running. To report a bug, email support@openknowledge.com.',
    );
    await advanceTime(60_000);
    expect(bridge?.asked() ?? 0).toBe(asked);

    await clickAndFlush(screen.getByRole('button', { name: 'Close' }));
    expect(close).toHaveBeenCalledOnce();
  },
);
