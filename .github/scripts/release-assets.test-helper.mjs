import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { parse } from 'yaml';

export function releaseAssets(channel, required) {
  const workflow = parse(
    readFileSync(new URL('../workflows/desktop-release.yml', import.meta.url), 'utf8'),
  );
  const inventoryStep = workflow.jobs['publish-assets'].steps.find(
    (step) => step.name === 'Define the expected asset inventory',
  );
  const dir = mkdtempSync(join(tmpdir(), 'ok-release-inventory-'));
  try {
    const envFile = join(dir, 'env');
    const result = spawnSync('bash', ['--norc', '-c', inventoryStep.run], {
      cwd: dir,
      env: {
        ...process.env,
        BASH_ENV: undefined,
        GITHUB_ENV: envFile,
        CHANNEL: channel,
        REQUIRED: required,
        ARTIFACT_NAME: channel === 'beta' ? 'OpenKnowledge-Beta' : 'OpenKnowledge',
        VERSION: channel === 'beta' ? '0.78.0-beta.6' : '0.78.0',
      },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    const contents = readFileSync(envFile, 'utf8');
    return {
      required: contents
        .split('EXPECTED_ASSETS<<OK_INVENTORY_EOF\n')[1]
        .split('\nOK_INVENTORY_EOF')[0]
        .split('\n'),
      allowed: contents
        .split('ALLOWED_ASSETS<<OK_ALLOWED_EOF\n')[1]
        .split('\nOK_ALLOWED_EOF')[0]
        .split('\n'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
