import { act, screen, within } from '@testing-library/react';
import { afterEach, assert, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import { dismissRenameLinkRepair, recordRenameLinkRepair } from '@/lib/rename-link-repair';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { RenameLinkWarning } from './RenameLinkWarning';

afterEach(() => {
  dismissRenameLinkRepair();
  switchBrainScope({ brainPath: null });
});

test('a clean move stays silent; an incomplete search names the old path and clears on brain switch', async () => {
  const { container } = renderWithI18n(<RenameLinkWarning onDismiss={() => {}} />);
  const status = container.querySelector('[aria-live="polite"]');
  assert(status);
  expect(status).toHaveAttribute('aria-atomic', 'true');
  expect(screen.queryByRole('status')).toBeNull();
  expect(status).toBeEmptyDOMElement();
  act(() => {
    recordRenameLinkRepair({
      fromPath: 'Inbox/clean',
      toPath: 'Archive/clean',
      links: { skippedPages: [], incomplete: false },
    });
  });
  expect(status).toBeEmptyDOMElement();
  act(() => {
    recordRenameLinkRepair({
      fromPath: 'Inbox/note',
      toPath: 'Archive/note',
      links: { skippedPages: [], incomplete: true },
    });
  });
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Move completed. Some links need repair.');
  const notice = screen.getByRole('region', {
    name: 'Move completed. Some links need repair.',
  });
  expect(notice.textContent).toContain('Inbox/note');
  expect(notice.textContent).toContain('Some affected pages could not be listed.');
  await userEvent.tab();
  expect(
    screen.getByRole('list', { name: 'Move completed. Some links need repair.' }),
  ).toHaveFocus();
  act(() => switchBrainScope({ brainPath: '/projects/next' }));
  expect(status).toBeEmptyDOMElement();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('region')).toBeNull();
});

test('accumulated repairs update the short live summary and retain navigable details', async () => {
  renderWithI18n(<RenameLinkWarning onDismiss={() => {}} />);
  act(() => {
    recordRenameLinkRepair({
      fromPath: 'Inbox/first',
      toPath: 'Archive/first',
      links: { skippedPages: ['First referrer.md'], incomplete: false },
    });
  });
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Move completed. Some links need repair.');
  const changes = new MutationObserver(() => {});
  onTestFinished(() => changes.disconnect());
  changes.observe(status, { childList: true, subtree: true, characterData: true });
  act(() => {
    recordRenameLinkRepair({
      fromPath: 'Inbox/second',
      toPath: 'Archive/second',
      links: { skippedPages: ['Second referrer.mdx'], incomplete: false },
    });
  });
  expect(
    changes
      .takeRecords()
      .some((change) => change.type === 'characterData' || change.addedNodes.length > 0),
  ).toBe(true);
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Move completed. Some links need repair.');
  const notice = screen.getByRole('region', {
    name: 'Move completed. Some links need repair.',
  });
  expect(within(notice).getByText('Inbox/first')).toBeVisible();
  expect(within(notice).getByText('Archive/first')).toBeVisible();
  expect(within(notice).getByText('First referrer.md')).toBeVisible();
  expect(within(notice).getByText('Inbox/second')).toBeVisible();
  expect(within(notice).getByText('Archive/second')).toBeVisible();
  expect(within(notice).getByText('Second referrer.mdx')).toBeVisible();
  expect(within(notice).getByText('Fix the remaining links by hand.')).toBeVisible();
  expect(status).not.toContainElement(notice);
  await userEvent.tab();
  expect(
    within(notice).getByRole('list', { name: 'Move completed. Some links need repair.' }),
  ).toHaveFocus();
  await userEvent.tab();
  expect(within(notice).getByRole('button', { name: 'Dismiss' })).toHaveFocus();
});
