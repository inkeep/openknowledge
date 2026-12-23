import { screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { sharedDocument } from '@/lib/data/brain-document-shares.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

withAppStylesheet();
afterEach(cleanupCloudWeb);
const workspaceId = 'ws_acme';
const brainId = '11111111-2222-4333-8444-555555555555';
const documentId = '22222222-2222-4333-8444-555555555555';
const guest = {
  user: { id: 'user_leo', name: 'Leo Park', email: null, image: null },
  brainCount: 2,
  documentCount: 2,
  etag: '"grants1"',
};

test.each(['team', 'personal'] as const)(
  '%s Guests loads grants on demand and confirms removing all access with the reviewed etag',
  async (kind) => {
    await page.viewport(1280, 800);
    const { fake } = renderCloudWebAt(
      '/acme/~/settings/guests',
      {
        workspaceGuests: {
          [workspaceId]: [
            {
              ...guest,
              grants: [
                { kind: 'brain', brainId, role: 'editor' },
                { kind: 'document', brainId, documentId, role: 'viewer' },
              ],
            },
          ],
        },
        workspaces: [
          {
            workspaceId,
            name: 'Acme',
            alias: 'acme',
            kind,
            role: kind === 'team' ? 'admin' : 'owner',
          },
        ],
        brains: [{ workspaceId, brainId, name: 'Field studies', alias: 'field', role: 'owner' }],
      },
      undefined,
      (fake) =>
        fake.replaceEveryAnswer('brains.documents.get', {
          ...sharedDocument(brainId, documentId, 'Plans/Outline'),
          title: 'An unrelated heading',
        }),
    );
    const details = () =>
      fake.requests
        .filter((r) => r.operation === 'workspaces.guests.get')
        .map((r) => r.params.includeGrants);
    const removes = () =>
      fake.requests
        .filter((r) => r.operation === 'workspaces.guests.remove')
        .map((r) => r.params.ifMatch);
    const table = await screen.findByRole('table', { name: 'Guests' });
    const expand = within(table).getByRole('button', { name: 'Leo Park', expanded: false });
    expect(table.textContent).toContain('2 brains · 2 pages');
    expect(details()).toEqual([]);
    expand.focus();
    await userEvent.keyboard('{Enter}');
    await within(table).findByText('Outline');
    expect(details()).toEqual(['true']);
    expect(table.textContent).toContain('Field studies');
    expect(table.textContent).toContain('Editor');
    expect(table.textContent).toContain('Viewer');
    expect(table.textContent).toContain('1 restricted brain hidden');
    expect(table.textContent).toContain('1 restricted page hidden');
    expect((await axe.run(table)).violations).toEqual([]);
    const remove = within(table).getByRole('button', { name: /Remove all/ });
    remove.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = await screen.findByRole('alertdialog', { name: /Leo Park.*Acme/ });
    expect(dialog.textContent).toContain('2 brains · 2 pages');
    expect(dialog.textContent).toContain('All their pending invitations will be canceled.');
    await Promise.all(
      dialog.getAnimations({ subtree: true }).map((animation) => animation.finished),
    );
    expect((await axe.run(dialog)).violations).toEqual([]);
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => document.activeElement === remove).toBe(true);
    expect(removes()).toEqual([]);
    await userEvent.click(remove);
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove all' }),
    );
    await screen.findByText('No guests');
    expect(removes()).toEqual([guest.etag]);
  },
);
