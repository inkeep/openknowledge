import { screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { CollabUrlError } from '@/lib/use-collab-url';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConnectingBanner } from './ConnectingBanner';
import { BaseToaster } from './ui/base-toast';

const collab = vi.hoisted((): { lastError: CollabUrlError | null } => ({ lastError: null }));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: null,
    collabTerminal: true,
    collabLastError: collab.lastError,
    retryCollab: () => {},
  }),
  useOpenBlobRunner: () => null,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

test.for<{
  readonly page: 'desktop window' | 'browser tab';
  readonly lastError: CollabUrlError;
  readonly says: string;
}>([
  {
    page: 'desktop window',
    lastError: { kind: 'error', code: 'network' },
    says: "Couldn't reach collab server — network error. Try quitting and reopening OpenKnowledge Beta, or collect logs with openknowledge-beta diagnose bundle.",
  },
  {
    page: 'desktop window',
    lastError: { kind: 'null-collab' },
    says: 'No collab server for this worktree. Reopen the brain.',
  },
  {
    page: 'browser tab',
    lastError: { kind: 'null-collab' },
    says: 'No collab server for this worktree. Reopen the brain.',
  },
])('a $page that gave up on its local server says: $says', async ({ page, lastError, says }) => {
  if (page === 'desktop window')
    vi.stubGlobal('okDesktop', { cliCommandName: 'openknowledge-beta' });
  collab.lastError = lastError;
  renderWithI18n(
    <>
      <ConnectingBanner />
      <BaseToaster />
    </>,
  );

  expect(await screen.findByRole('dialog', { name: says })).toHaveAttribute('data-type', 'error');
});
