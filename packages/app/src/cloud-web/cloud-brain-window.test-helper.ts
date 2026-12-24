import { expect, onTestFinished, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { SettingsApiBrainSeed } from '@/lib/data/settings-api.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';

interface CloudBrainWithPages extends Pick<SettingsApiBrainSeed, 'brainId' | 'name' | 'alias'> {
  readonly pages: readonly string[];
}

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

export const filesSidebar = page.getByRole('navigation', { name: 'File sidebar', exact: true });

export async function openCloudBrainWindow(
  brain: CloudBrainWithPages,
  ...others: readonly CloudBrainWithPages[]
) {
  onTestFinished(cleanupCloudWeb);
  vi.stubGlobal('WebSocket', brainDocumentSocket('A page in this brain.'));
  const brains = [brain, ...others];
  const opened = renderCloudWebAt(`/${ACME.alias}/${brain.alias}/`, {
    workspaces: [ACME],
    brains: brains.map(({ brainId, name, alias }) => ({
      brainId,
      name,
      alias,
      workspaceId: ACME.workspaceId,
    })),
    files: Object.fromEntries(
      brains.map(({ brainId, pages }) => [
        brainId,
        {
          documents: pages.map((path) => ({
            id: documentItem(path).id,
            path,
            size: 1,
            historyBytes: 0,
          })),
          assets: [],
        },
      ]),
    ),
  });
  await expect.element(filesSidebar.getByRole('treeitem').first()).toBeVisible();
  return opened;
}

export async function openWorkspaceSidebar(): Promise<void> {
  const toggle = page.getByRole('button', { name: 'Workspace sidebar', exact: true });
  await toggle.click();
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'true');
}
