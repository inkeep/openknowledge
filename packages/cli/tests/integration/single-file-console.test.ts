import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { CLI_ENTRY } from '../../src/background-host/testing/host-process.test-helper.ts';

test.for([
  { args: [], infoLines: false },
  { args: ['--log-level', 'info'], infoLines: true },
])(
  'opening a loose Markdown file with $args shows info logs: $infoLines',
  { timeout: 120_000 },
  async ({ args, infoLines }, { onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'ok-loose-file-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    await mkdir(home);
    await writeFile(join(root, 'page.md'), '# Orchard\n');
    const child = spawn(process.execPath, [CLI_ENTRY, ...args, 'page.md'], {
      cwd: root,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        NODE_ENV: 'production',
        OK_FORCE_BROWSER: '1',
        OK_SINGLE_FILE_NO_OPEN: '1',
        OK_CONSOLE_LEVEL: undefined,
        LOG_LEVEL: undefined,
      },
    });
    const closed = once(child, 'close');
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk;
      });
    }
    try {
      await expect
        .poll(() => output.includes('Serving page.md') || child.exitCode !== null, {
          timeout: 60_000,
        })
        .toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    }
    expect(output).toContain('Serving page.md (headless) at: http://127.0.0.1:');
    expect(output.includes('INFO ('), output).toBe(infoLines);
  },
);
