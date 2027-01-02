import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import { gitCleanEnv } from '../../scripts/git-clean-env.mjs';
import { configureTestGitRepository } from '../../test-support/configure-git-fixture.test-helper.ts';
import { releaseAssets } from './release-assets.test-helper.mjs';
import { smokeHistoricalUpgrade } from './smoke-historical-upgrade.mjs';

const workflow = parse(
  readFileSync(new URL('../workflows/desktop-release.yml', import.meta.url), 'utf8'),
);
const releaseWorkflow = parse(
  readFileSync(new URL('../workflows/release.yml', import.meta.url), 'utf8'),
);
const catalogCompileSteps = [
  ...Object.entries(workflow.jobs).map(([job, { steps }]) => [`desktop-release ${job}`, steps]),
  ...Object.entries(releaseWorkflow.jobs).map(([job, { steps }]) => [`release ${job}`, steps]),
].flatMap(([label, steps]) =>
  (steps ?? [])
    .filter((step) => step.name === 'Compile the i18n catalogs from the .po files this build ships')
    .map((step) => [label, step]),
);

function runCatalogCompileStep(step, i18nCompile) {
  const dir = mkdtempSync(join(tmpdir(), 'ok-release-i18n-'));
  try {
    const app = join(dir, step['working-directory']);
    const calls = join(dir, 'calls');
    mkdirSync(app, { recursive: true });
    writeFileSync(
      join(app, 'package.json'),
      JSON.stringify({ scripts: i18nCompile ? { 'i18n:compile': i18nCompile } : {} }),
    );
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'pnpm'),
      `#!/bin/sh\necho "pnpm $* with $pnpm_config_script_shell" >> '${calls}'\n`,
    );
    chmodSync(join(bin, 'pnpm'), 0o755);
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
      cwd: app,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('legacy desktop release compatibility', () => {
  test('the historical upgrade gate refuses a developer machine', async () => {
    vi.stubEnv('GITHUB_ACTIONS', undefined);
    try {
      await expect(smokeHistoricalUpgrade([])).rejects.toThrow('isolated GitHub macOS runner');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('requires the complete OpenKnowledge Beta family and nothing Stable-named before publishing', () => {
    const { required, allowed } = releaseAssets('beta', 'mac,windows,linux');
    expect(required).toEqual(allowed);
    expect(required).toHaveLength(14);
    expect(new Set(required).size).toBe(14);
    for (const suffix of ['.yml', '-mac.yml', '-linux.yml', '-linux-arm64.yml']) {
      expect(required).toContain(`beta-product${suffix}`);
      expect(required).not.toContain(`beta${suffix}`);
    }
    expect(required).toContain('OpenKnowledge-Beta-0.78.0-beta.6-arm64-mac.zip');
    expect(required).toContain('OpenKnowledge-Beta-Setup-x64.exe');
    expect(required).toContain('OpenKnowledge-Beta-arm64.deb');
    expect(
      required.every(
        (name) => !name.startsWith('OpenKnowledge-') || name.startsWith('OpenKnowledge-Beta-'),
      ),
    ).toBe(true);
  });

  test('does not change Stable asset names or manifests', () => {
    const { required } = releaseAssets('latest', 'mac,windows,linux');
    expect(required).toHaveLength(14);
    expect(required).toContain('latest-mac.yml');
    expect(required).toContain('OpenKnowledge-0.78.0-arm64-mac.zip');
    expect(required.some((name) => name.includes('Beta') || name.includes('beta'))).toBe(false);
  });

  test('a platform override still requires the complete macOS Beta family', () => {
    const { required, allowed } = releaseAssets('beta', 'mac');
    expect(required).toHaveLength(5);
    expect(required).toContain('beta-product-mac.yml');
    expect(required).toContain('OpenKnowledge-Beta-arm64.dmg');
    expect(allowed).toHaveLength(14);
  });

  test('all platform matrices build one Beta and one Stable variant', () => {
    const matrices = ['build-macos', 'build-windows', 'build-linux'].map(
      (name) => workflow.jobs[name].strategy.matrix,
    );
    expect(new Set(matrices.map((matrix) => matrix.variant)).size).toBe(1);
    expect(matrices[0].variant).toContain(`'["beta"]'`);
    expect(matrices[0].variant).toContain(`'["stable"]'`);
    expect(matrices[2].runner).toEqual(['ubuntu-26.04', 'ubuntu-24.04-arm']);
  });
});

describe('i18n catalog compile against the tag being built', () => {
  test('every build job compiles its catalogs', () => {
    expect(catalogCompileSteps.map(([label]) => label)).toEqual([
      'desktop-release prepare',
      'desktop-release build-macos',
      'desktop-release build-windows',
      'desktop-release build-linux',
      'release build',
    ]);
  });

  test.each(catalogCompileSteps)(
    '%s runs the compile script through bash, which expands its catalog glob on Windows too',
    (_label, step) => {
      const bash = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim();
      expect(
        runCatalogCompileStep(
          step,
          'pnpm run i18n:compile:catalogs && biome format --write src/locales/*/messages.json',
        ),
      ).toEqual([`pnpm run i18n:compile with ${bash}`]);
    },
  );

  test.each(catalogCompileSteps)(
    '%s compiles nothing for a tag without a compile script',
    (_label, step) => {
      expect(runCatalogCompileStep(step, undefined)).toEqual([]);
    },
  );
});

function createReleaseCommitFixture(dir, { official = true } = {}) {
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const env = { ...gitCleanEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      env: {
        ...env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.com',
      },
      encoding: 'utf8',
    }).trim();
  const commit = (message, files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--object-format=sha1', '-b', 'main');
  configureTestGitRepository(repo, (args) => git(...args));
  git('remote', 'add', 'origin', repo);
  const releaseFiles = official
    ? {
        'packages/desktop/package.json': JSON.stringify({
          scripts: { 'build:desktop:official': 'node scripts/compile-desktop.mjs official build' },
        }),
        'packages/desktop/scripts/compile-desktop.mjs': 'export {};\n',
        'packages/desktop/scripts/run-electron-builder.mjs': 'export {};\n',
      }
    : {
        'packages/desktop/package.json': JSON.stringify({
          scripts: { 'build:desktop': 'electron-vite build' },
        }),
      };
  const release = commit('release', releaseFiles);
  return { repo, env, git, commit, release };
}

function commitsSeenByDesktopBuild(job) {
  const dir = mkdtempSync(join(tmpdir(), 'ok-release-commit-'));
  try {
    const bin = join(dir, 'bin');
    const seen = join(dir, 'seen');
    for (const path of [bin, join(dir, 'runner-temp')]) mkdirSync(path);
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\necho "compile $GITHUB_SHA" >> '${seen}'\n`);
    chmodSync(join(bin, 'pnpm'), 0o755);

    const { repo, env, git, commit, release } = createReleaseCommitFixture(dir);
    const dispatch = commit('dispatch', {
      '.github/scripts/package-desktop.mjs': 'export {};\n',
      '.github/scripts/retry-transient.mjs': `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(seen)}, \`package \${process.env.GITHUB_SHA}\\n\`);
`,
    });
    git('checkout', '-q', '--detach', release);

    const { steps } = workflow.jobs[job];
    for (const step of [
      steps.find(({ name }) => name === 'Build desktop main/preload/renderer'),
      steps.find((candidate) => candidate.env?.PKG_CMD),
    ]) {
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
        cwd: join(repo, step['working-directory']),
        env: {
          ...env,
          ...Object.fromEntries(Object.keys(step.env).map((name) => [name, 'fixture'])),
          PATH: `${bin}:${process.env.PATH}`,
          PACKAGING_DEADLINE_EPOCH_MS: 'fixture',
          RUNNER_TEMP: join(dir, 'runner-temp'),
          GITHUB_WORKSPACE: repo,
          GITHUB_WORKFLOW_SHA: dispatch,
          GITHUB_SHA: dispatch,
        },
        encoding: 'utf8',
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    return { release, seen: readFileSync(seen, 'utf8').trim().split('\n') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCompiledCommitCheck(step, { repo, env, dispatch }) {
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
    cwd: join(repo, step['working-directory']),
    env: { ...env, GITHUB_WORKSPACE: repo, GITHUB_SHA: dispatch },
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('a release tag built from a later dispatch commit', () => {
  test.each(['build-macos', 'build-windows', 'build-linux'])(
    '%s compiles and packages with the commit it checked out',
    (job) => {
      const { release, seen } = commitsSeenByDesktopBuild(job);
      expect(seen).toEqual([`compile ${release}`, `package ${release}`]);
    },
  );

  test.each([
    ['build-macos', 'Prepare signing keychain (CSC_KEYCHAIN)'],
    ['build-windows', 'Sign in to Azure through the GitHub OIDC federated credential'],
    ['build-linux', undefined],
  ])(
    '%s refuses to proceed when compiled desktop-build.json does not record the checked-out commit',
    (job, signingStepName) => {
      const { steps } = workflow.jobs[job];
      const compileIndex = steps.findIndex(
        ({ name }) => name === 'Build desktop main/preload/renderer',
      );
      const checkIndex = steps.findIndex(
        ({ name }) => name === 'Assert compiled build records the checked-out commit',
      );
      const packIndex = steps.findIndex((candidate) => candidate.env?.PKG_CMD);
      expect(checkIndex).toBeGreaterThan(compileIndex);
      expect(checkIndex).toBeLessThan(packIndex);
      if (signingStepName !== undefined) {
        const signingIndex = steps.findIndex(({ name }) => name === signingStepName);
        expect(checkIndex).toBeLessThan(signingIndex);
      }

      const checkStep = steps[checkIndex];
      expect(checkStep.if).toBeUndefined();
      expect(checkStep['continue-on-error']).toBeUndefined();

      const officialDir = mkdtempSync(join(tmpdir(), 'ok-release-commit-check-'));
      try {
        const { repo, env, git, commit, release } = createReleaseCommitFixture(officialDir, {
          official: true,
        });
        const dispatch = commit('dispatch', { '.github/marker': 'later\n' });
        git('checkout', '-q', '--detach', release);
        const manifestPath = join(repo, 'packages/desktop/out/main/desktop-build.json');
        mkdirSync(dirname(manifestPath), { recursive: true });

        writeFileSync(manifestPath, JSON.stringify({ buildSha: release }));
        const matching = runCompiledCommitCheck(checkStep, { repo, env, dispatch });
        expect(matching.status, matching.stdout + matching.stderr).toBe(0);

        for (const badSha of [dispatch, null, '']) {
          writeFileSync(manifestPath, JSON.stringify({ buildSha: badSha }));
          const bad = runCompiledCommitCheck(checkStep, { repo, env, dispatch });
          expect(bad.status).not.toBe(0);
          expect(bad.stderr).toContain('buildSha');
        }

        rmSync(manifestPath);
        const missing = runCompiledCommitCheck(checkStep, { repo, env, dispatch });
        expect(missing.status).not.toBe(0);
      } finally {
        rmSync(officialDir, { recursive: true, force: true });
      }

      const legacyDir = mkdtempSync(join(tmpdir(), 'ok-release-commit-legacy-'));
      try {
        const { repo, env, git, commit, release } = createReleaseCommitFixture(legacyDir, {
          official: false,
        });
        const dispatch = commit('dispatch', { '.github/marker': 'later\n' });
        git('checkout', '-q', '--detach', release);
        const legacy = runCompiledCommitCheck(checkStep, { repo, env, dispatch });
        expect(legacy.status, legacy.stdout + legacy.stderr).toBe(0);
      } finally {
        rmSync(legacyDir, { recursive: true, force: true });
      }
    },
  );
});
