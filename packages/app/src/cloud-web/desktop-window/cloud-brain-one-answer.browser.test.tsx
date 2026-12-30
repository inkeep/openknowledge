import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOperation,
} from '@/lib/data/settings-api.test-helper';
import { readOfflineBootstrapFor } from '@/lib/offline-bootstrap';
import {
  acmeInCloud,
  type BrainWithOnePage,
  chooseInTheSidebar,
  NOTES,
  openWindowOnPlans,
  PLANS,
  pageOf,
  targetAt,
  textOf,
  WORKSPACE,
} from './one-page-brains.test-helper';

beforeEach(() => {
  localStorage.clear();
});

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
