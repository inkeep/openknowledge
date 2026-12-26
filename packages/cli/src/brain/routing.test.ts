import { readFileSync } from 'node:fs';
import { serveCloudTokens } from '@inkeep/openknowledge-core/server';
import { resolveFederated } from '@inkeep/openknowledge-server/brain-forwarding';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createBrainDispatcher, createBrainRouting, hasBrainPin } from './routing.ts';
import { DEVICE_ADVICE } from './running-product.ts';
import { switchedServerFolders } from './synced-folder-registry.test-helper.ts';

test('the direct CLI ignores a folder bound to the same brain ID on a dormant server', async () => {
  const { home, env, active, dormant, fetch, registry } = switchedServerFolders();
  vi.stubEnv('OK_BRAIN_ID', 'p2');
  const before = readFileSync(registry);
  const socket = await serveCloudTokens(home, async () => ({
    kind: 'token',
    token: { token: 'test', expiresAt: Date.now() + 60000 },
  }));
  onTestFinished(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  const selected = { home, startupCwd: active, fetch, env };
  const other = { home, startupCwd: dormant, fetch, env };
  expect(await hasBrainPin(selected)).toBe(true);
  expect(await resolveFederated(createBrainRouting(selected), undefined)).toMatchObject({
    ok: true,
    project: { projectId: 'p1', folder: active },
  });
  expect.soft(await hasBrainPin(other)).toBe(false);
  expect(await resolveFederated(createBrainRouting(other), undefined)).toMatchObject({
    ok: false,
    error: { code: 'brain-required' },
  });
  expect(readFileSync(registry)).toEqual(before);
});

test('exec on a Cloud brain says that nothing ran where the installation works with local brains only', async () => {
  const { home } = switchedServerFolders();
  const dispatch = createBrainDispatcher({
    home,
    startupCwd: home,
    env: { OPENKNOWLEDGE_CHANNEL: 'oss' },
    brain: 'team/one',
  });
  const result = await dispatch({
    readOnly: false,
    tool: 'exec',
    arguments: { command: 'ls' },
    client: undefined,
    signal: new AbortController().signal,
  });
  expect(result.structuredContent).toEqual({
    error: {
      code: 'cloud-unavailable',
      message: DEVICE_ADVICE,
      retryable: false,
      data: { appliedNothing: true },
    },
  });
});
