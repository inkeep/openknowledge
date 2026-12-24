import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const HARNESS = fileURLToPath(new URL('./pty-flood.harness.ts', import.meta.url));

describe.skipIf(process.platform === 'win32')(
  'PTY flood — backpressure + UTF-8 integrity (Node runtime)',
  () => {
    test('sustained multibyte floods stay responsive, bound in-flight via pause/resume, deliver bytes uncorrupted, and isolate concurrent sessions', () => {
      const proc = spawnSync(process.execPath, [HARNESS], { encoding: 'utf8' });
      const output = `${proc.stdout}${proc.stderr}`;
      if (proc.status !== 0) {
        throw new Error(`flood harness failed (exit ${proc.status}):\n${output}`);
      }
      expect(output).toContain('HARNESS_RESULT ok=4 fail=0');
    }, 120_000);
  },
);
