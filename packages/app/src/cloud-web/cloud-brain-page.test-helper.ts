import { act } from '@testing-library/react';
import { expect, onTestFinished, vi } from 'vitest';
import { page } from 'vitest/browser';
import type {
  SettingsApiBrainSeed,
  SettingsApiFake,
  SettingsApiStoredFile,
} from '@/lib/data/settings-api.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import {
  browserHistoryAt,
  cleanupCloudWeb,
  renderCloudWebAt,
  type UnroutedAnswer,
} from './cloud-web-shell.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
export const HANDBOOK = {
  brainId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};
export const HANDBOOK_PATH = `/${ACME.alias}/${HANDBOOK.alias}`;

interface CloudBrainPageOptions {
  readonly role?: SettingsApiBrainSeed['role'];
  readonly documents?: readonly string[];
  readonly WebSocket?: typeof WebSocket;
  readonly prepare?: (fake: SettingsApiFake) => void;
  readonly unrouted?: UnroutedAnswer;
}

function documentSeed(path: string): SettingsApiStoredFile {
  return { id: documentItem(path).id, path, size: 1, historyBytes: 0 };
}

export function textOf(documentPath: string): string {
  return `Text of ${documentPath}`;
}

export function visitCloudAddress(address: string): void {
  window.history.pushState(null, '', address);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export async function openCloudBrainPageAt(address: string, options: CloudBrainPageOptions = {}) {
  startPageSessionAfresh();
  const history = browserHistoryAt(address);
  onTestFinished(cleanupCloudWeb);
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal('WebSocket', options.WebSocket ?? brainDocumentSocket(textOf));
  await page.viewport(1280, 800);
  return renderCloudWebAt(
    address,
    {
      workspaces: [ACME],
      brains: [{ ...HANDBOOK, role: options.role ?? 'editor' }],
      files: {
        [HANDBOOK.brainId]: { documents: (options.documents ?? []).map(documentSeed), assets: [] },
      },
    },
    options.unrouted,
    options.prepare,
    { history },
  );
}

export async function goInPage(address: string): Promise<void> {
  await act(async () => visitCloudAddress(address));
}

export const treeRow = (name: string) =>
  page
    .getByRole('navigation', { name: 'File sidebar', exact: true })
    .getByRole('treeitem', { name, exact: true });

export const pageNotFound = page.getByRole('heading', { name: 'Page not found', exact: true });

export const shownEditors = page.getByRole('textbox', { name: 'Page content', exact: true });

export async function expectDocumentShown(documentPath: string): Promise<void> {
  await expect.element(page.getByText(textOf(documentPath), { exact: true })).toBeVisible();
}
