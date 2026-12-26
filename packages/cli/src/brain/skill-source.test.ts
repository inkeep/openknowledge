import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  const actual = await vi.importActual<typeof import('../../../core/src/git/git-executable.ts')>(
    '../../../core/src/git/git-executable.ts',
  );
  vi.mocked(gitReadExecutables).mockImplementation((env) =>
    actual.gitReadExecutables(env, [], null),
  );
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

test('a skill at the top of a cloned repository is recorded under its own name, and one in a folder under the folder name', async () => {
  const caller = await context();
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', `url.${caller.home}/.insteadOf`);
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://example.test/');
  const recorded = async (repo: string, folder: string) => {
    const root = join(caller.home, repo);
    await mkdir(join(root, folder), { recursive: true });
    await writeFile(
      join(root, folder, 'SKILL.md'),
      '---\nname: writer\ndescription: Writes.\n---\n# Writer\n',
    );
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'skill');
    const acquired = await acquireSkillSource(
      `https://example.test/${repo}`,
      undefined,
      caller,
      false,
    );
    acquired.cleanup();
    return acquired.upstreamSkill;
  };

  expect([await recorded('top.git', '.'), await recorded('nested.git', 'skills/scribe')]).toEqual([
    'writer',
    'scribe',
  ]);
});
