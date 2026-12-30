import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE } from '@inkeep/openknowledge-core/local-api';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { expect, onTestFinished, vi } from 'vitest';
import { page } from 'vitest/browser';
import { trackPublishedPools, unmountAndSettleReplay } from '@/components/brain-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { readRouteBrains } from '@/lib/offline-routes';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { resetBrainEntryForTests } from '../brain-entry';
import { brainDocumentSocket, servedDocuments } from './brain-document-socket.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  type OpenedDesktopWindow,
  openDesktopWindow,
} from './desktop-window.test-helper';

export interface BrainWithOnePage {
  readonly brainId: string;
  readonly name: string;
  readonly alias: string;
  readonly page: string;
  readonly text: string;
}

export const WORKSPACE = { workspaceId: 'wsp_acme', name: 'Acme', alias: 'acme' };
export const PLANS: BrainWithOnePage = {
  brainId: '0195ca00-0000-7000-8000-0000000000c1',
  name: 'Plans',
  alias: 'plans',
  page: 'roadmap.md',
  text: 'What we ship next.',
};
export const NOTES: BrainWithOnePage = {
  brainId: '0195ca00-0000-7000-8000-0000000000c2',
  name: 'Notes',
  alias: 'notes',
  page: 'README.md',
  text: 'Where the notes start.',
};
export const NEW_PLANS: BrainWithOnePage = {
  brainId: '0195ca00-0000-7000-8000-0000000000c3',
  name: 'New plans',
  alias: 'new-plans',
  page: 'start.md',
  text: 'We begin again.',
};
export const IDEAS_IN_PLANS: BrainWithOnePage = {
  ...PLANS,
  page: 'ideas.md',
  text: 'Things to try next year.',
};
const BRAINS = [PLANS, NOTES, NEW_PLANS];
const PAGES = [...BRAINS, IDEAS_IN_PLANS];

let served = servedDocuments();

export function acmeInCloud(): SettingsApiFake {
  served = { ...servedDocuments(), stampsLineage: true };
  installNotificationsApi();
  const cloud = installSettingsApi({
    workspaces: [WORKSPACE],
    brains: BRAINS.map(({ brainId, name, alias }) => ({
      brainId,
      name,
      alias,
      workspaceId: WORKSPACE.workspaceId,
      role: 'editor' as const,
    })),
    files: Object.fromEntries(
      BRAINS.map(({ brainId }) => [
        brainId,
        {
          documents: PAGES.filter((each) => each.brainId === brainId).map(({ page: path }) => ({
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
  onTestFinished(cloud.uninstall);
  return cloud;
}

export function targetAt({ brainId, page: path }: BrainWithOnePage) {
  const parsed = parseCloudBrainId(brainId);
  if (parsed === undefined) throw new Error('The fixture Cloud brain ID must be valid');
  return {
    kind: 'brain',
    brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId: parsed },
    destination: { kind: 'doc', path: storedDocumentPath(path) },
  } as const;
}

export interface OpenedOnABrain extends OpenedDesktopWindow {
  readonly saved: (brain: BrainWithOnePage) => Promise<void>;
  readonly close: () => Promise<void>;
}

export function openWindowOnPlans(
  options: { readonly accountId?: string } = {},
): Promise<OpenedOnABrain> {
  return openWindowAt(targetAt(PLANS), options);
}

export async function openWindowAt(
  startTarget: WindowTarget,
  { accountId = SETTINGS_API_ACCOUNT.id }: { readonly accountId?: string } = {},
): Promise<OpenedOnABrain> {
  await page.viewport(1600, 900);
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal(
    'WebSocket',
    brainDocumentSocket(
      (path) => PAGES.find((each) => each.page === path)?.text ?? '',
      (socket) => socket.receive(LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE),
      undefined,
      served,
    ),
  );
  const pools = trackPublishedPools();
  let closing: Promise<void> | null = null;
  const close = () =>
    (closing ??= unmountAndSettleReplay(pools, 'Cloud brain window', false).then(() => {
      queryClient.clear();
      resetBrainEntryForTests();
    }));
  onTestFinished(async () => {
    await close();
    vi.unstubAllGlobals();
  });
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget,
    answers: { recentBrains: () => [] },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_in',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
        accountId,
        email: null,
        saved: true,
      }));
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
    },
  });
  const saved = async ({ brainId, page: path }: BrainWithOnePage) => {
    await expect
      .poll(() => readRouteBrains().some((route) => route.brainId === brainId))
      .toBe(true);
    const entry = await vi.waitFor(
      () => {
        const open = [...pools].flatMap((pool) => pool.entries.get(path) ?? []);
        const [shown] = open.filter((each) => each.kind === 'active');
        if (shown?.persistence == null) throw new Error(`${path} has no copy on this computer`);
        return shown.persistence;
      },
      { timeout: 10_000 },
    );
    await entry.flushFullState();
  };
  return { ...opened, saved, close };
}

export const textOf = ({ text }: BrainWithOnePage) => page.getByText(text, { exact: true });

export const pageOf = ({ text }: BrainWithOnePage) =>
  page.getByRole('textbox', { name: 'Page content' }).filter({ hasText: text });

export async function chooseInTheSidebar({ name }: BrainWithOnePage): Promise<void> {
  const sidebar = page.getByRole('button', { name: 'Workspace sidebar', exact: true });
  if (sidebar.element().getAttribute('aria-expanded') !== 'true') await sidebar.click();
  await page
    .getByRole('navigation', { name: 'Workspace', exact: true })
    .getByRole('treeitem', { name, exact: true })
    .click();
}

export function textAtCloudOf({ page: path }: BrainWithOnePage): string {
  return served.documents.get(path)?.getXmlFragment('default').toString() ?? '';
}
