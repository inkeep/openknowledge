import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { withTempDir } from '../../../../test-support/temp-dir.test-helper.ts';

const __filename = fileURLToPath(import.meta.url);
const SCRIPT_PATH = join(dirname(__filename), '..', '..', 'scripts', 'smoke-mock-update.mjs');

interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runSmoke(env: Record<string, string>): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [SCRIPT_PATH], {
      env: { ...process.env, OK_UPDATER_FORCE_DEV: '1', MOCK_UPDATE_TIMEOUT_MS: '5000', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (buf: Buffer) => {
      stdout += buf.toString('utf-8');
    });
    child.stderr.on('data', (buf: Buffer) => {
      stderr += buf.toString('utf-8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('smoke-mock-update.mjs — self-test round-trip', () => {
  test('default (latest) channel: spawns, self-tests, exits 0', async () => {
    const result = await runSmoke({});

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('[mock-updater] event=start channel=latest');
    expect(result.stdout).toMatch(/\[mock-updater\] port=\d+/);
    expect(result.stdout).toContain('[mock-updater] event=served path=/latest-mac.yml status=200');
    expect(result.stdout).toContain(
      '[mock-updater] event=served path=/OpenKnowledge-mock.zip status=200',
    );
    expect(result.stdout).toContain('[mock-updater] event=self-test-ok');
    expect(result.stdout).toContain('[mock-updater] event=shutdown reason=done');
    expect(result.stderr).toBe('');
  }, 15000);

  test('beta-product channel: serves /beta-product-mac.yml with default 0.4.0-beta.0 version', async () => {
    const result = await runSmoke({ OK_UPDATER_MOCK_CHANNEL: 'beta-product' });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      '[mock-updater] event=start channel=beta-product version=0.4.0-beta.0',
    );
    expect(result.stdout).toContain(
      '[mock-updater] event=served path=/beta-product-mac.yml status=200',
    );
    expect(result.stdout).toContain('[mock-updater] event=self-test-ok');
    expect(result.stdout).toContain('[mock-updater] event=shutdown reason=done');
    expect(result.stdout).not.toContain('event=served path=/latest-mac.yml');
    expect(result.stderr).toBe('');
  }, 15000);

  test('cloud channel: serves only /cloud-mac.yml with a cloud version', async () => {
    const result = await runSmoke({ OK_UPDATER_MOCK_CHANNEL: 'cloud' });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      '[mock-updater] event=start channel=cloud version=0.4.0-cloud.0',
    );
    expect(result.stdout).toContain('[mock-updater] event=served path=/cloud-mac.yml status=200');
    expect(result.stdout).not.toContain('event=served path=/latest-mac.yml');
    expect(result.stdout).not.toContain('event=served path=/beta-product-mac.yml');
    expect(result.stdout).toContain('[mock-updater] event=self-test-ok');
    expect(result.stderr).toBe('');
  }, 15000);

  test('unsupported channel rejected with exit code 2', async () => {
    const result = await runSmoke({ OK_UPDATER_MOCK_CHANNEL: 'rc' });

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('unsupported OK_UPDATER_MOCK_CHANNEL=rc');
    expect(result.stdout).not.toContain('event=start');
  }, 15000);

  test.skipIf(process.platform === 'win32').for([
    { act: 'removes the dev-app-update.yml it wrote', laterConfig: undefined },
    {
      act: 'keeps the dev-app-update.yml of a server started later',
      laterConfig: 'provider: generic\nurl: http://127.0.0.1:1\n',
    },
  ])(
    'Ctrl+C on a kept-alive server $act',
    { timeout: 15_000 },
    async ({ laterConfig }, { onTestFinished }) => {
      await withTempDir('ok-smoke-mock-update-', async (desktopRoot) => {
        const script = join(desktopRoot, 'scripts', 'smoke-mock-update.mjs');
        const devConfig = join(desktopRoot, 'dev-app-update.yml');
        mkdirSync(dirname(script));
        copyFileSync(SCRIPT_PATH, script);
        const endWithTheTest =
          "data:text/javascript,process.stdin.on('end',()=>process.exit(3)).resume()";
        const child = spawn(
          process.execPath,
          ['--import', endWithTheTest, script, '--keep-alive'],
          {
            env: {
              ...process.env,
              OK_UPDATER_MOCK_CHANNEL: 'latest',
              MOCK_UPDATE_TIMEOUT_MS: '10000',
            },
            stdio: ['pipe', 'pipe', 'inherit'],
          },
        );
        const exited = once(child, 'exit');
        onTestFinished(async () => {
          child.stdin.end();
          await exited;
        });
        let stdout = '';
        child.stdout.setEncoding('utf8').on('data', (text: string) => {
          stdout += text;
        });
        await expect.poll(() => stdout, { timeout: 10_000 }).toContain('event=keep-alive');
        expect(existsSync(devConfig)).toBe(true);
        if (laterConfig !== undefined) writeFileSync(devConfig, laterConfig);
        child.kill('SIGINT');
        expect(await exited).toEqual([0, null]);
        expect(existsSync(devConfig)).toBe(laterConfig !== undefined);
      });
    },
  );
});
