import { expect, onTestFinished, test, vi } from 'vitest';
import { bootFolderHostRig } from './folder-host-rig.test-helper.ts';

vi.mock(import('@inkeep/openknowledge-server'), async (load) => ({
  ...(await load()),
  RUNTIME_VERSION: '4.2.7-fixture',
}));

test('a folder brain’s server answers the version of the release that runs it', async () => {
  const folder = await bootFolderHostRig({ 'alpha.md': '# Alpha\n' });
  onTestFinished(() => folder.close());

  const response = await fetch(`${folder.url}/v1/brains/local/server`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ runtimeVersion: '4.2.7-fixture' });
});
