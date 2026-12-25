import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { gitReadExecutables } from '../../../core/src/git/git-executable.ts';
import { acquireSkillSource } from './skill-source.ts';

vi.mock('../../../core/src/git/git-executable.ts', { spy: true });

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function context() {
  const home = await mkdtemp(join(tmpdir(), 'ok-cli-website-policy-'));
  roots.push(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  return { cwd: home, home };
}

test('caller-local website acquisition reports the public-address refusal', async () => {
  const refusal = await acquireSkillSource('127.0.0.1', 'writer', await context(), false).catch(
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({
    code: 'import-acquisition-failed',
    message: 'Website skills require public addresses: 127.0.0.1',
  });
  expect(refusal).toMatchObject({ message: expect.not.stringContaining('git credentials') });
});

test('caller-local acquisition from a git address on a computer without Git says that Git is needed', async () => {
  const caller = await context();
  vi.stubEnv('PATH', caller.home);
  vi.mocked(gitReadExecutables).mockImplementation(function* () {});
  onTestFinished(() => {
    vi.mocked(gitReadExecutables).mockReset();
  });
  const refusal = await acquireSkillSource(
    'https://example.test/team/skills.git',
    undefined,
    caller,
    false,
  ).catch((error: unknown) => error);
  expect(refusal).toMatchObject({
    code: 'import-acquisition-failed',
    message: expect.stringContaining('needs Git'),
  });
});

test('ordinary caller-local acquisition failures retain the generic redacted message', async () => {
  const refusal = await acquireSkillSource('./missing', undefined, await context(), false).catch(
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({
    code: 'import-acquisition-failed',
    message:
      'Could not acquire the skill using caller-local access. Check the source and your local git credentials. Nothing was sent.',
  });
});
