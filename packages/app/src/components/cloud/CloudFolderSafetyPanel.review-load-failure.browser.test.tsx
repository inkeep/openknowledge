import type { CloudFolderSafety } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  folderState,
  installDesktop,
  renderFolderSync,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';

vi.mock('./CloudFolderReviewDialog', () => ({
  get CloudFolderReviewDialog() {
    throw new TypeError(
      'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/CloudFolderReviewDialog-missing.js',
    );
  },
}));

const PAUSED_FOR_REVIEW: CloudFolderSafety = {
  bindingId: 'binding-1',
  generation: 7,
  phase: 'paused',
  holds: [{ kind: 'bulk-review-required', since: 1, detail: { cause: 'bulk-change' } }],
  rescanRequired: false,
};

afterEach(uninstallDesktop);

test('a folder review that fails to load says so in Folder sync settings, keeps focus on its button and offers a Reload that works', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const navigations = catchPageNavigations();
  installDesktop(folderState({ phase: 'paused', safety: PAUSED_FOR_REVIEW }));
  renderFolderSync();
  const settings = page.getByRole('region', { name: 'Folder sync' });
  const review = settings.getByRole('button', { name: 'Review changes' });

  await review.click();

  const failure = settings
    .getByRole('alert')
    .filter({ hasText: 'A newer version may have been deployed since this tab opened.' })
    .last();
  await expect.element(failure).toBeVisible();
  await expect.element(review).toBeDisabled();
  await expect.element(review).toHaveFocus();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();

  await failure.getByRole('button', { name: 'Reload' }).click();
  expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']);
});
