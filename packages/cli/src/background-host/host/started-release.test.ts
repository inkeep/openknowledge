import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  CLOUD_RELEASE_PATH,
  cloudReleaseDocument,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  LOCAL_CLOUD_RELEASE_PATH,
  LocalCloudReleaseSchema,
} from '@inkeep/openknowledge-core/local-api';
import {
  connectControlSocket,
  LOCAL_ENDPOINT_REQUEST,
  LocalEndpointReplySchema,
} from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test } from 'vitest';
import { stageReleaseCli } from '../../../tests/support/release-cli.test-helper.ts';
import { startCloudStandIn } from '../endpoint/cloud-stand-in.test-helper.ts';
import { openPageSession } from '../endpoint/page-stand-in.test-helper.ts';
import { createHostHome, startHostProcess } from '../testing/host-process.test-helper.ts';

async function releaseToldToTheWindow(installed: string, inherited?: string) {
  const install = realpathSync.native(
    mkdtempSync(join(import.meta.dirname, '../../../node_modules/.started-release-')),
  );
  onTestFinished(() => rmSync(install, { recursive: true, force: true }));
  stageReleaseCli(install, installed, 'npm');
  const cloud = await startCloudStandIn();
  onTestFinished(() => cloud.close());
  cloud.answerApi((call, reply) =>
    call.target === CLOUD_RELEASE_PATH
      ? reply.send(
          200,
          JSON.stringify(cloudReleaseDocument('build-1', { migrationHashes: ['m1'] }, '2.0.0', 7)),
        )
      : reply.send(404, '{}'),
  );
  const hostHome = createHostHome();
  onTestFinished(() => hostHome.remove());
  const { OK_RELEASE_VERSION: _ambient, ...env } = hostHome.env;
  const host = startHostProcess(hostHome, ['--host-kind', 'app', '--trigger', 'app'], {
    entry: join(install, 'dist', 'cli.mjs'),
    env: {
      ...env,
      ...(inherited === undefined ? {} : { OK_RELEASE_VERSION: inherited }),
      OK_CLOUD_ORIGIN: cloud.origin,
      OK_CLOUD_ISSUER: cloud.issuer,
    },
  });
  onTestFinished(async () => {
    host.sigkill();
    await host.exited;
  });
  (await host.confirmed()).control.close();
  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
    unprovenForTest: true,
  });
  onTestFinished(() => control.close());
  const page = await openPageSession(
    LocalEndpointReplySchema.parse(await control.request(LOCAL_ENDPOINT_REQUEST, {})),
  );
  onTestFinished(() => page.close());
  const answer = await page.request({ path: LOCAL_CLOUD_RELEASE_PATH });
  return LocalCloudReleaseSchema.parse(JSON.parse(answer.body));
}

test('a background process started with no version in its environment tells the window that its release is below the Cloud’s minimum', async () => {
  expect(await releaseToldToTheWindow('1.0.0-beta.1')).toEqual({
    kind: 'outdated',
    appVersion: '1.0.0-beta.1',
    minAppVersion: '2.0.0',
  });
});

test('a background process that the version before it starts, as an icon left running through an update does, goes by its own release', async () => {
  expect(await releaseToldToTheWindow('2.1.0', '1.0.0')).toEqual({ kind: 'current' });
});
