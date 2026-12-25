import { act } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { DESKTOP_CLOUD_SERVER } from './desktop-window.test-helper';
import { CLOUD_P_ID, openTwoBrainsAndHome } from './two-brains-and-home.test-helper';

const GRACE = 'usr_grace';
const SIGNED_OUT_OF_P = {
  view: {
    kind: 'signed-out-cloud-brain',
    brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId: CLOUD_P_ID },
  },
  toasts: null,
};

test('a window on a Cloud brain signed out elsewhere shows the signed-out page, keeps its place through a visit Home and stays signed out when another account signs in', async () => {
  const { desktop, navigate } = await openTwoBrainsAndHome(
    { p: { threads: [] }, q: { threads: [] }, home: { threads: [] } },
    { pInCloud: true },
  );
  const { endpoint, bridge, router } = desktop;
  const file = page.getByRole('treeitem', { name: 'P doc.md' });
  await expect.element(file).toBeVisible();
  await expect
    .poll(() => bridge.requests.reports.at(-1)?.view)
    .toMatchObject({ kind: 'brain', name: 'P' });

  await act(async () => {
    endpoint.answerLocal('account.get', () => ({
      kind: 'signed_out',
      cloudOrigin: DESKTOP_CLOUD_SERVER,
    }));
    for (const operation of ['me.get', 'brains.get', 'workspaces.brains.get'] as const)
      endpoint.answerCloud(operation, () => endpoint.stateAnswer('signed_out'));
    endpoint.sendEvent('account');
    window.dispatchEvent(new Event('online'));
  });

  await expect.element(page.getByRole('heading', { name: "You're signed out" })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await expect.element(file).not.toBeInTheDocument();
  await expect.poll(() => bridge.requests.reports.at(-1)).toMatchObject(SIGNED_OUT_OF_P);

  await navigate('home');
  await expect.poll(() => bridge.requests.reports.at(-1)?.view).toMatchObject({ kind: 'home' });
  await act(async () => router.history.back());
  await expect.poll(() => bridge.requests.reports.at(-1)).toMatchObject(SIGNED_OUT_OF_P);

  await act(async () => {
    endpoint.answerLocal('account.get', () => ({
      kind: 'signed_in',
      cloudOrigin: DESKTOP_CLOUD_SERVER,
      accountId: GRACE,
      email: null,
      saved: true,
    }));
    endpoint.answerCloud('me.get', () => ({ ...SETTINGS_API_ACCOUNT, id: GRACE }));
    endpoint.sendEvent('account');
  });

  await expect
    .element(page.getByRole('dialog', { name: 'Reload to check your account' }))
    .toBeVisible();
  await expect.element(file).not.toBeInTheDocument();
  expect(bridge.requests.reports.at(-1)).toMatchObject(SIGNED_OUT_OF_P);
  expect(document.title.split(' · ')[0]?.toLowerCase()).toBe('p');
});
