import { APP_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import { parseCloudBrainId, parseCloudServer, storageName } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test } from 'vitest';
import {
  forgetRouteBrain,
  forgetRoutesOfBrain,
  readRouteBrains,
  rememberRouteBrain,
} from './offline-routes';

const server = parseCloudServer(location.origin) ?? expect.unreachable('a Cloud server');
const brainId =
  parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ?? expect.unreachable('a brain id');
const otherBrainId =
  parseCloudBrainId('9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77') ?? expect.unreachable('a brain id');
const routesName =
  storageName(APP_BASES_REMOVED_AT_SIGN_OUT.offlineRoutes, { per: 'app' }) ??
  expect.unreachable('the routes record has a name');

function remember(brainPath: string, id = brainId): void {
  rememberRouteBrain(brainPath, {
    host: 'cloud',
    account: { server, accountId: 'usr_1' },
    workspaceId: 'w1',
    brainId: id,
  });
}

function stored(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(routesName) ?? '{}');
}

afterEach(() => {
  localStorage.clear();
});

test('an address this build cannot read does not hide the others, stays through a write and can be forgotten', () => {
  remember('/acme/roadmap');
  localStorage.setItem(routesName, JSON.stringify({ ...stored(), '/acme/notes': { brainId: 7 } }));
  remember('/acme/docs', otherBrainId);

  expect(readRouteBrains()).toEqual([
    { brainPath: '/acme/roadmap', accountId: 'usr_1', workspaceId: 'w1', brainId },
    { brainPath: '/acme/docs', accountId: 'usr_1', workspaceId: 'w1', brainId: otherBrainId },
  ]);
  expect(stored()['/acme/notes']).toEqual({ brainId: 7 });

  forgetRouteBrain('/acme/notes');

  expect(Object.keys(stored())).toEqual(['/acme/roadmap', '/acme/docs']);
});

test('forgetting a brain by its ID keeps the other brains, and the same brain of another account', () => {
  remember('/acme/roadmap');
  remember('/acme/notes', otherBrainId);

  forgetRoutesOfBrain(brainId, 'usr_2');
  expect(Object.keys(stored())).toEqual(['/acme/roadmap', '/acme/notes']);

  forgetRoutesOfBrain(brainId, 'usr_1');
  expect(Object.keys(stored())).toEqual(['/acme/notes']);
});

test('a brain is remembered at its last address only', () => {
  remember('/acme/roadmap');
  remember('/acme/notes', otherBrainId);
  remember('/acme/roadmap-2027');

  expect(Object.keys(stored())).toEqual(['/acme/notes', '/acme/roadmap-2027']);
});

test('forgetting a brain forgets every address an earlier version kept for it, and no other brain', () => {
  remember('/acme/roadmap');
  const { '/acme/roadmap': roadmap } = stored();
  localStorage.setItem(
    routesName,
    JSON.stringify({ '/acme/roadmap': roadmap, '/acme/roadmap-2027': roadmap }),
  );
  remember('/acme/notes', otherBrainId);

  forgetRouteBrain('/acme/roadmap-2027');

  expect(Object.keys(stored())).toEqual(['/acme/notes']);
});
