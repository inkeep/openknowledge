import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShareReceiveMissPanel } from './ShareReceiveMissPanel';

test.each([
  {
    nav: { kind: 'doc', path: storedDocumentPath('notes/plan.md') },
    description: 'Document notes/plan.md could not be found.',
  },
  {
    nav: { kind: 'folder', path: 'notes/plan' },
    description: 'Folder notes/plan could not be found.',
  },
] as const)('a missing $nav.kind offers local navigation', async ({ nav, description }) => {
  const { href } = window.location;
  const state: unknown = window.history.state;
  onTestFinished(() => window.history.replaceState(state, '', href));
  window.history.replaceState(state, '', '#/other/');

  renderWithI18n(<ShareReceiveMissPanel nav={nav} />);
  const browse = page.getByRole('button', { name: 'Browse folder' });
  await expect.element(browse).toHaveFocus();
  await expect.element(browse).toHaveAccessibleDescription(description);
  await expect.element(page.getByRole('button', { name: 'Report a bug' })).toBeVisible();
  await browse.click();
  expect(window.location.hash).toBe('#/notes/');
});
