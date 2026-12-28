import { act, screen, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { expectTabReachesEachWithFocusMark } from '@/components/ui/focus-mark.test-helper';
import { toast } from '@/lib/toast';
import { LocalBrainFolderMissing } from './LocalBrainFolderMissing';
import {
  expectNothingOutsidePage,
  narrowWindow,
  REFLOW_WIDTH,
  readIn,
  shownPage,
  showOnBrainRoute,
} from './local-brain-page.test-helper';
import type { FindFolderAnswer, FolderMissingInputs } from './local-brain-page-inputs';

const FOLDER = '/Users/sam/Documents/Team Wiki';
const WHY =
  "It may have been moved, renamed or deleted, or it may be on a drive or network share that isn't connected.";
const REFUSAL =
  "That isn't Team Wiki's folder, so nothing was changed. Choose the folder Team Wiki is in now.";

function inputs(overrides: Partial<FolderMissingInputs> = {}): FolderMissingInputs {
  return {
    brainName: 'Team Wiki',
    folder: FOLDER,
    tryAgain: vi.fn(),
    goHome: vi.fn(),
    ...overrides,
  };
}

async function showFolderMissing(shown: FolderMissingInputs) {
  const route = showOnBrainRoute(<LocalBrainFolderMissing {...shown} />);
  await screen.findByRole('heading', { name: `Couldn't find the folder for ${shown.brainName}` });
  return {
    show: (next: FolderMissingInputs) => route.show(<LocalBrainFolderMissing {...next} />),
  };
}

function pickerAnswers() {
  const pending: PromiseWithResolvers<FindFolderAnswer>[] = [];
  const findFolder = vi.fn(() => {
    const answer = Promise.withResolvers<FindFolderAnswer>();
    pending.push(answer);
    return answer.promise;
  });
  async function answer(outcome: FindFolderAnswer) {
    const next = pending.shift();
    if (next === undefined) throw new Error('the picker was not asked');
    await act(async () => {
      next.resolve(outcome);
      await next.promise;
    });
  }
  return { findFolder, answer };
}

function mainActions(): HTMLElement[] {
  return within(shownPage())
    .getAllByRole('button')
    .filter((button) => button.dataset.variant === 'default');
}

describe('a brain whose folder cannot be found', () => {
  test('says where its folder was and why it may be gone, offers Try again and Go to Home, and alerts', async () => {
    await showFolderMissing(inputs());
    const alert = within(shownPage()).getByRole('alert');
    expect(alert.textContent).toContain("Couldn't find the folder for Team Wiki");
    expect(alert.textContent).toContain(`It was at ${FOLDER}.`);
    expect(alert.textContent).toContain(WHY);
    expect(alert.textContent).toContain(
      'Put the original folder back in the same place to reopen this brain with its comments and history.',
    );
    expect(screen.getByText(FOLDER).getAttribute('dir')).toBe('ltr');
    expect(
      within(shownPage())
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Try again', 'Report a bug']);
    const home = screen.getByRole('link', { name: 'Go to Home' });
    expect(home).toHaveAttribute('href', '/this-device/');
    expect(home).not.toHaveAttribute('aria-current');
    expect(mainActions().map((button) => button.textContent)).toEqual(['Try again']);
  });

  test('Try again asks once, then reads Retrying while the route retries, keeps focus and ignores presses', async () => {
    const tryAgain = vi.fn();
    const view = await showFolderMissing(inputs({ tryAgain }));
    const button = screen.getByRole('button', { name: 'Try again' });
    await userEvent.tab();
    expect(document.activeElement).toBe(button);

    await userEvent.keyboard('{Enter}');
    expect(tryAgain).toHaveBeenCalledTimes(1);
    view.show(inputs({ tryAgain, retryPending: true }));
    expect(button.textContent).toBe('Retrying');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(button);

    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(' ');
    expect(tryAgain).toHaveBeenCalledTimes(1);

    view.show(inputs({ tryAgain, retryPending: false }));
    expect(button.textContent).toBe('Try again');
    expect(document.activeElement).toBe(button);
  });

  test('Delete brain and Report a bug each sit on a line of their own under the two ways on, which stay put while the route retries', async () => {
    const deleteAction = <button type="button">Delete brain</button>;
    const view = await showFolderMissing(inputs({ deleteAction }));
    const retry = screen.getByRole('button', { name: 'Try again' });
    const box = (role: 'button' | 'link', name: string) =>
      screen.getByRole(role, { name }).getBoundingClientRect();
    const home = box('link', 'Go to Home');
    const remove = box('button', 'Delete brain');
    const report = box('button', 'Report a bug');
    expect(home.top).toBe(retry.getBoundingClientRect().top);
    expect(remove.top).toBeGreaterThanOrEqual(home.bottom);
    expect(report.top).toBeGreaterThanOrEqual(remove.bottom);

    const { top } = retry.getBoundingClientRect();
    view.show(inputs({ deleteAction, retryPending: true }));
    expect(screen.queryByRole('button', { name: 'Delete brain' })).toBeNull();
    expect(retry).toHaveTextContent('Retrying');
    expect(retry.getBoundingClientRect().top).toBe(top);
  });

  test('nothing tries again without a press, not even when the window comes back into focus', async () => {
    const tryAgain = vi.fn();
    await showFolderMissing(inputs({ tryAgain }));
    act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(tryAgain).not.toHaveBeenCalled();
  });

  test('Go to Home asks once', async () => {
    const goHome = vi.fn();
    await showFolderMissing(inputs({ goHome }));
    await userEvent.click(screen.getByRole('link', { name: 'Go to Home' }));
    expect(goHome).toHaveBeenCalledTimes(1);
  });

  test('Go to Home asks once from the keyboard', async () => {
    const goHome = vi.fn();
    await showFolderMissing(inputs({ goHome }));
    screen.getByRole('link', { name: 'Go to Home' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(goHome).toHaveBeenCalledTimes(1);
  });

  test('Go to Home leaves a click with a modifier key to the link', async () => {
    const goHome = vi.fn();
    await showFolderMissing(inputs({ goHome }));
    const defaultPrevented: boolean[] = [];
    const onClick = (event: MouseEvent) => {
      defaultPrevented.push(event.defaultPrevented);
      event.preventDefault();
    };
    document.addEventListener('click', onClick);
    onTestFinished(() => document.removeEventListener('click', onClick));

    await userEvent.click(screen.getByRole('link', { name: 'Go to Home' }), {
      modifiers: ['ControlOrMeta'],
    });

    expect(defaultPrevented).toEqual([false]);
    expect(goHome).not.toHaveBeenCalled();
  });
});

describe('Find folder', () => {
  test('is the main action when the route offers it', async () => {
    const { findFolder } = pickerAnswers();
    await showFolderMissing(inputs({ findFolder }));
    expect(
      within(shownPage())
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Find folder', 'Try again', 'Report a bug']);
    expect(mainActions().map((button) => button.textContent)).toEqual(['Find folder']);
  });

  test('a refused pick says so in one announced line under the actions, with no toast, until Find folder is pressed again', async () => {
    const { findFolder, answer } = pickerAnswers();
    await showFolderMissing(inputs({ findFolder }));
    const known = {
      title: 'Folder notice',
      tone: 'error',
      lifetime: { kind: 'until-cleared' },
    } as const;
    const control = toast.show(known);
    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([{ title: known.title, type: 'error', description: null }]),
    );
    act(() => toast.clear(control));
    const button = screen.getByRole('button', { name: 'Find folder' });
    await userEvent.tab();
    expect(document.activeElement).toBe(button);

    await userEvent.keyboard('{Enter}');
    expect(findFolder).toHaveBeenCalledTimes(1);
    await userEvent.keyboard('{Enter}');
    expect(findFolder).toHaveBeenCalledTimes(1);
    await answer('refused');

    const line = await screen.findByText(
      (_, element) => element instanceof HTMLParagraphElement && element.textContent === REFUSAL,
    );
    expect(line.getAttribute('role')).toBe('alert');
    expect(shownPage().contains(line)).toBe(true);
    const actionsBottom = Math.max(
      ...['Find folder', 'Try again'].map(
        (name) => screen.getByRole('button', { name }).getBoundingClientRect().bottom,
      ),
    );
    expect(line.getBoundingClientRect().top).toBeGreaterThanOrEqual(actionsBottom);
    expect(screen.getByRole('region', { name: /^Notifications/ })).toBeTruthy();
    expect(shownNotices()).toEqual([]);

    await userEvent.keyboard('{Enter}');
    expect(findFolder).toHaveBeenCalledTimes(2);
    expect(shownPage().textContent).not.toContain(REFUSAL);
  });

  test.each(['opening', 'dismissed'] as const)(
    'a pick that answers %s shows nothing new',
    async (outcome) => {
      const { findFolder, answer } = pickerAnswers();
      await showFolderMissing(inputs({ findFolder }));
      const before = shownPage().textContent;
      await userEvent.click(screen.getByRole('button', { name: 'Find folder' }));
      expect(findFolder).toHaveBeenCalledTimes(1);
      await answer(outcome);
      expect(shownPage().textContent).toBe(before);
      expect(within(shownPage()).getAllByRole('alert')).toHaveLength(1);
    },
  );
});

describe('in a narrow window', () => {
  test.each(['en', 'ar'] as const)(
    'a long name and a long path stay inside the page, the path left to right, in %s',
    async (locale) => {
      readIn(locale);
      await narrowWindow(REFLOW_WIDTH);
      const brainName = 'Quarterly-planning-notes-for-the-platform-and-infrastructure-team';
      const folder =
        '/Users/sam/Library/CloudStorage/Shared-drives/Engineering/Planning/Quarterly-planning-notes-for-the-platform-and-infrastructure-team';
      const { findFolder, answer } = pickerAnswers();
      showOnBrainRoute(<LocalBrainFolderMissing {...inputs({ brainName, folder, findFolder })} />);
      const heading = await screen.findByRole('heading', { name: new RegExp(brainName) });
      const path = screen.getByText(folder);
      expect(getComputedStyle(path).direction).toBe('ltr');
      await userEvent.click(within(shownPage()).getAllByRole('button')[0]);
      await answer('refused');
      await vi.waitFor(() => expect(within(shownPage()).getAllByRole('alert')).toHaveLength(2));
      expectNothingOutsidePage([
        heading,
        path,
        ...within(shownPage()).getAllByRole('button'),
        ...within(shownPage()).getAllByRole('link'),
      ]);
    },
  );
});

describe('the keyboard', () => {
  test('reaches every action in order with a visible focus mark', async () => {
    const { findFolder } = pickerAnswers();
    await showFolderMissing(inputs({ findFolder }));
    await expectTabReachesEachWithFocusMark([
      screen.getByRole('button', { name: 'Find folder' }),
      screen.getByRole('button', { name: 'Try again' }),
      screen.getByRole('link', { name: 'Go to Home' }),
    ]);
  });
});
