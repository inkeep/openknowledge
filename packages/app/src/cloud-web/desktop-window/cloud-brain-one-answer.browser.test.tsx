import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE } from '@inkeep/openknowledge-core/local-api';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { trackPublishedPools, unmountAndSettleReplay } from '@/components/brain-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOperation,
} from '@/lib/data/settings-api.test-helper';
import { readOfflineBootstrapFor } from '@/lib/offline-bootstrap';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  type OpenedDesktopWindow,
  openDesktopWindow,
} from './desktop-window.test-helper';

interface BrainWithOnePage {
  readonly brainId: string;
  readonly name: string;
  readonly alias: string;
  readonly page: string;
  readonly text: string;
}

const WORKSPACE = { workspaceId: 'wsp_acme', name: 'Acme', alias: 'acme' };
const PLANS: BrainWithOnePage = {
  brainId: '0195ca00-0000-7000-8000-0000000000c1',
  name: 'Plans',
  alias: 'plans',
  page: 'roadmap.md',
  text: 'What we ship next.',
};
const NOTES: BrainWithOnePage = {
  brainId: '0195ca00-0000-7000-8000-0000000000c2',
  name: 'Notes',
  alias: 'notes',
  page: 'README.md',
  text: 'Where the notes start.',
};
const BRAINS = [PLANS, NOTES];

function acmeInCloud(): SettingsApiFake {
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
      BRAINS.map(({ brainId, page: path }) => [
        brainId,
        {
          documents: [{ id: documentItem(path).id, path, size: 1, historyBytes: 0 }],
          assets: [],
        },
      ]),
    ),
  });
  onTestFinished(cloud.uninstall);
  return cloud;
}

function targetAt({ brainId, page: path }: BrainWithOnePage) {
  const parsed = parseCloudBrainId(brainId);
  if (parsed === undefined) throw new Error('The fixture Cloud brain ID must be valid');
  return {
    kind: 'brain',
    brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId: parsed },
    destination: { kind: 'doc', path: storedDocumentPath(path) },
  } as const;
}

async function openWindowOnPlans(): Promise<OpenedDesktopWindow> {
  await page.viewport(1600, 900);
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal(
    'WebSocket',
    brainDocumentSocket(
      (path) => BRAINS.find((brain) => brain.page === path)?.text ?? '',
      (socket) => socket.receive(LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE),
    ),
  );
  const pools = trackPublishedPools();
  onTestFinished(async () => {
    await unmountAndSettleReplay(pools, 'Cloud brain window', false);
    queryClient.clear();
    vi.unstubAllGlobals();
  });
  return openDesktopWindow({
    windowKind: 'main',
    startTarget: targetAt(PLANS),
    answers: { recentBrains: () => [] },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
    },
  });
}

const textOf = ({ text }: BrainWithOnePage) => page.getByText(text, { exact: true });

const pageOf = ({ text }: BrainWithOnePage) =>
  page.getByRole('textbox', { name: 'Page content' }).filter({ hasText: text });

async function chooseInTheSidebar({ name }: BrainWithOnePage): Promise<void> {
  const sidebar = page.getByRole('button', { name: 'Workspace sidebar', exact: true });
  if (sidebar.element().getAttribute('aria-expanded') !== 'true') await sidebar.click();
  await page
    .getByRole('navigation', { name: 'Workspace', exact: true })
    .getByRole('treeitem', { name, exact: true })
    .click();
}

function readsOf(cloud: SettingsApiFake, operation: SettingsApiOperation): number {
  return cloud.requests.filter((request) => request.operation === operation).length;
}

function holdReadsAbout({ brainId, alias }: BrainWithOnePage, cloud: SettingsApiFake) {
  const about =
    (path: string) =>
    ({ url }: { readonly url: string }) =>
      [brainId, alias].some((name) => url.endsWith(`/brains/${name}${path}`));
  const membership = cloud.hold('brains.get', { only: about('') });
  const server = cloud.hold('brains.server.get', { only: about('/server') });
  const later = Array.from({ length: 6 }, () => cloud.hold('brains.get', { only: about('') }));
  onTestFinished(() => {
    for (const { release } of [membership, server, ...later]) release();
  });
  return {
    bothAsked: Promise.all([membership.reached, server.reached]),
    answerBoth: () => {
      membership.release();
      server.release();
    },
  };
}

test('a Cloud brain shows its page after one round of answers, while every later one about it is still out', async () => {
  const cloud = acmeInCloud();
  const reads = holdReadsAbout(PLANS, cloud);
  await openWindowOnPlans();
  await reads.bothAsked;
  await expect.element(textOf(PLANS)).not.toBeInTheDocument();

  reads.answerBoth();

  await expect.element(textOf(PLANS)).toBeVisible();
  expect(readsOf(cloud, 'brains.server.get')).toBe(1);
});

test('a Cloud brain chosen in the sidebar shows its page after one round of answers', async () => {
  const cloud = acmeInCloud();
  await openWindowOnPlans();
  await expect.element(textOf(PLANS)).toBeVisible();
  const serverReads = readsOf(cloud, 'brains.server.get');
  const reads = holdReadsAbout(NOTES, cloud);

  await chooseInTheSidebar(NOTES);
  await reads.bothAsked;
  reads.answerBoth();

  await expect.element(textOf(NOTES)).toBeVisible();
  expect(readsOf(cloud, 'brains.server.get')).toBe(serverReads + 1);
});

test('someone removed from a brain they had open a moment ago is told so when the app sends the window there again', async () => {
  const cloud = acmeInCloud();
  const window = await openWindowOnPlans();
  await expect.element(textOf(PLANS)).toBeVisible();
  await chooseInTheSidebar(NOTES);
  await expect.element(textOf(NOTES)).toBeVisible();

  cloud.brains.delete(PLANS.brainId);
  window.bridge.sendTarget(targetAt(PLANS));

  await expect
    .element(page.getByRole('heading', { name: "This page isn't available" }))
    .toBeVisible();
  await expect.element(textOf(PLANS)).not.toBeInTheDocument();
});

test('an editor made a viewer while another brain was open can only view the brain on coming back', async () => {
  const cloud = acmeInCloud();
  await openWindowOnPlans();
  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'true');
  await chooseInTheSidebar(NOTES);
  await expect.element(textOf(NOTES)).toBeVisible();

  cloud.setBrainRole(PLANS.brainId, 'viewer');
  await chooseInTheSidebar(PLANS);

  await expect.element(textOf(PLANS)).toBeVisible();
  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'false');
});

function configurationAppliedAt({ brainId }: BrainWithOnePage): number {
  const { server, brainId: parsed } = targetAt({ ...PLANS, brainId }).brain;
  return (
    readOfflineBootstrapFor({
      host: 'cloud',
      account: { server, accountId: SETTINGS_API_ACCOUNT.id },
      workspaceId: WORKSPACE.workspaceId,
      brainId: parsed,
    })?.savedAt ?? 0
  );
}

test('an editor made a viewer can only view the brain once the connection has come back', async () => {
  const cloud = acmeInCloud();
  await openWindowOnPlans();
  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'true');
  await expect.poll(() => configurationAppliedAt(PLANS)).toBeGreaterThan(0);
  const applied = configurationAppliedAt(PLANS);

  cloud.setBrainRole(PLANS.brainId, 'viewer');
  const server = cloud.hold('brains.server.get');
  onTestFinished(server.release);
  window.dispatchEvent(new Event('online'));
  await server.reached;
  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'false');

  server.release();

  await expect.poll(() => configurationAppliedAt(PLANS)).toBeGreaterThan(applied);
  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'false');
});
