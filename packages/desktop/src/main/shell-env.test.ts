import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { defaultSpawn } from './path-install.ts';
import { applyHarvestedAuthSock, harvestLoginShell, type ShellEnvLogger } from './shell-env.ts';

const MARK = '<<OK-AUTH-SOCK>>';

function collectingLogger(): {
  logger: ShellEnvLogger;
  events: string[];
  payloads: Array<Record<string, unknown> & { event: string }>;
} {
  const events: string[] = [];
  const payloads: Array<Record<string, unknown> & { event: string }> = [];
  return {
    logger: {
      event: (payload) => {
        events.push(payload.event);
        payloads.push(payload);
      },
    },
    events,
    payloads,
  };
}

function fakeSpawn(result: {
  code: number | null;
  stdout: string;
  stderr?: string;
  timedOut?: boolean;
}) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const spawn = async (command: string, args: string[]) => {
    calls.push({ command, args });
    return { stderr: '', ...result };
  };
  return { spawn, calls };
}

describe('harvestLoginShell', () => {
  it('returns the sock wrapped in markers', async () => {
    const { spawn } = fakeSpawn({ code: 0, stdout: `${MARK}SSH_AUTH_SOCK=/tmp/agent.sock${MARK}` });
    const harvest = await harvestLoginShell({
      env: { SHELL: '/bin/zsh' },
      platform: 'darwin',
      spawn,
    });
    expect(harvest?.authSock).toBe('/tmp/agent.sock');
  });

  it('extracts the sock despite rc-file noise around the markers', async () => {
    const { spawn } = fakeSpawn({
      code: 0,
      stdout: `Welcome!\nnvm loaded\n${MARK}SSH_AUTH_SOCK=/tmp/agent.sock${MARK}\ntrailing noise`,
    });
    const harvest = await harvestLoginShell({
      env: { SHELL: '/bin/zsh' },
      platform: 'darwin',
      spawn,
    });
    expect(harvest?.authSock).toBe('/tmp/agent.sock');
  });

  it('returns null when the login shell has no SSH_AUTH_SOCK', async () => {
    const { spawn } = fakeSpawn({ code: 0, stdout: `${MARK}SSH_AUTH_SOCK=${MARK}` });
    expect(
      await harvestLoginShell({ env: { SHELL: '/bin/zsh' }, platform: 'darwin', spawn }),
    ).toEqual({ authSock: null, toolFolders: {} });
  });

  describe.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))('in bash', () => {
    const tempDir = createTempDirFactory(afterEach);

    function harvestInBash(
      startup: string,
      env: Record<string, string> = {},
      printed = (result: Awaited<ReturnType<typeof defaultSpawn>>) => result.stdout,
    ) {
      const startupFile = join(tempDir('ok-shell-env-'), 'startup.sh');
      writeFileSync(startupFile, `${startup}\n`);
      return harvestLoginShell({
        env: { PATH: '/usr/bin:/bin', SHELL: '/bin/bash', BASH_ENV: startupFile, ...env },
        spawn: async (shell, args, opts) => {
          const result = await defaultSpawn(shell, ['-c', args.at(-1) ?? ''], opts);
          return { ...result, stdout: printed(result) };
        },
        logger: collectingLogger().logger,
        timeoutMs: 10_000,
      });
    }

    it.each(['', 'set -e', 'set -u', 'set -eu', 'echo "$BASH_EXECUTION_STRING"'])(
      'reads the socket and the absolute tool folders that the shell exports after "%s"',
      async (strictness) => {
        expect(
          await harvestInBash(`echo Welcome\n${strictness}`, {
            SSH_AUTH_SOCK: '/tmp/agent.sock',
            CODEX_HOME: '/home/ada/my tools/codex',
            CLAUDE_CONFIG_DIR: '/home/ada/claude-work',
            COPILOT_HOME: '~/copilot',
            PI_CODING_AGENT_DIR: '~/pi',
          }),
        ).toEqual({
          authSock: '/tmp/agent.sock',
          toolFolders: {
            CODEX_HOME: '/home/ada/my tools/codex',
            CLAUDE_CONFIG_DIR: '/home/ada/claude-work',
          },
        });
      },
    );

    it('keeps each folder with its own tool when a strict shell has no socket', async () => {
      expect(await harvestInBash('set -u', { CODEX_HOME: '/home/ada/codex' })).toEqual({
        authSock: null,
        toolFolders: { CODEX_HOME: '/home/ada/codex' },
      });
    });

    it('has the socket as soon as the shell has printed any value', async () => {
      const harvest = await harvestInBash(
        '',
        { SSH_AUTH_SOCK: '/tmp/agent.sock', CODEX_HOME: '/home/ada/codex' },
        ({ stdout }) => stdout.split(MARK).slice(0, 2).concat('').join(MARK),
      );
      expect(harvest?.authSock).toBe('/tmp/agent.sock');
    });

    it('has the values while a background job of the profile keeps the output open', async () => {
      let timedOut: boolean | undefined;
      const harvest = await harvestInBash(
        'sleep 15 &',
        { SSH_AUTH_SOCK: '/tmp/agent.sock', CODEX_HOME: '/home/ada/codex' },
        (result) => {
          timedOut = result.timedOut;
          return result.stdout;
        },
      );
      expect(harvest).toEqual({
        authSock: '/tmp/agent.sock',
        toolFolders: { CODEX_HOME: '/home/ada/codex' },
      });
      expect(timedOut).toBeUndefined();
    });

    it('ignores a folder that the shell sets without exporting it', async () => {
      expect(
        await harvestInBash('CODEX_HOME=/home/ada/not-exported', {
          COPILOT_HOME: '/home/ada/copilot',
        }),
      ).toEqual({ authSock: null, toolFolders: { COPILOT_HOME: '/home/ada/copilot' } });
    });
  });

  it('returns null and logs on non-zero exit, carrying bounded stderr', async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const spawn = async (command: string, args: string[]) => {
      calls.push({ command, args });
      return { code: 1, stdout: '', stderr: `zsh: bad substitution${'x'.repeat(400)}` };
    };
    const { logger, events, payloads } = collectingLogger();
    expect(
      await harvestLoginShell({
        env: { SHELL: '/bin/zsh' },
        platform: 'darwin',
        spawn,
        logger,
      }),
    ).toBeNull();
    expect(events).toContain('shell-authsock-harvest-failed');
    const failure = payloads.find((p) => p.event === 'shell-authsock-harvest-failed');
    expect(failure?.stderr).toMatch(/^zsh: bad substitution/);
    expect((failure?.stderr as string | undefined)?.length).toBeLessThanOrEqual(300);
  });

  it('returns null and logs on timeout', async () => {
    const { spawn } = fakeSpawn({ code: null, stdout: '', timedOut: true });
    const { logger, events } = collectingLogger();
    expect(
      await harvestLoginShell({
        env: { SHELL: '/bin/zsh' },
        platform: 'darwin',
        spawn,
        logger,
      }),
    ).toBeNull();
    expect(events).toContain('shell-authsock-harvest-failed');
  });

  it('returns the sock when the shell timed out after printing both markers', async () => {
    const { spawn } = fakeSpawn({
      code: null,
      stdout: `${MARK}SSH_AUTH_SOCK=/tmp/agent.sock${MARK}`,
      timedOut: true,
    });
    expect(
      await harvestLoginShell({ env: { SHELL: '/bin/zsh' }, platform: 'darwin', spawn }),
    ).toEqual({ authSock: '/tmp/agent.sock', toolFolders: {} });
  });

  it('returns null and logs bounded stdout when the markers are missing', async () => {
    const { spawn } = fakeSpawn({ code: 0, stdout: `rc noise only, no marker${'y'.repeat(400)}` });
    const { logger, events, payloads } = collectingLogger();
    expect(
      await harvestLoginShell({
        env: { SHELL: '/bin/zsh' },
        platform: 'darwin',
        spawn,
        logger,
      }),
    ).toBeNull();
    expect(events).toContain('shell-authsock-harvest-failed');
    const failure = payloads.find((p) => p.event === 'shell-authsock-harvest-failed');
    expect(failure?.reason).toBe('marker-missing');
    expect(failure?.stdout).toMatch(/^rc noise only/);
    expect((failure?.stdout as string | undefined)?.length).toBeLessThanOrEqual(300);
  });

  it('returns null and logs when spawn throws', async () => {
    const { logger, events } = collectingLogger();
    expect(
      await harvestLoginShell({
        env: { SHELL: '/bin/zsh' },
        platform: 'darwin',
        spawn: async () => {
          throw new Error('ENOENT');
        },
        logger,
      }),
    ).toBeNull();
    expect(events).toContain('shell-authsock-harvest-failed');
  });

  it('skips win32 without spawning', async () => {
    const { spawn, calls } = fakeSpawn({ code: 0, stdout: `${MARK}SSH_AUTH_SOCK=/tmp/x${MARK}` });
    expect(await harvestLoginShell({ env: {}, platform: 'win32', spawn })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('spawns $SHELL as an interactive login shell', async () => {
    const { spawn, calls } = fakeSpawn({ code: 0, stdout: `${MARK}SSH_AUTH_SOCK=/tmp/x${MARK}` });
    await harvestLoginShell({
      env: { SHELL: '/opt/homebrew/bin/fish' },
      platform: 'darwin',
      spawn,
    });
    expect(calls[0]?.command).toBe('/opt/homebrew/bin/fish');
    expect(calls[0]?.args[0]).toBe('-ilc');
  });

  it('falls back to zsh on darwin and bash on linux when SHELL is unset', async () => {
    const darwin = fakeSpawn({ code: 0, stdout: `${MARK}SSH_AUTH_SOCK=/tmp/x${MARK}` });
    await harvestLoginShell({ env: {}, platform: 'darwin', spawn: darwin.spawn });
    expect(darwin.calls[0]?.command).toBe('/bin/zsh');

    const linux = fakeSpawn({ code: 0, stdout: `${MARK}SSH_AUTH_SOCK=/tmp/x${MARK}` });
    await harvestLoginShell({ env: {}, platform: 'linux', spawn: linux.spawn });
    expect(linux.calls[0]?.command).toBe('/bin/bash');
  });
});

describe('applyHarvestedAuthSock', () => {
  it('patches env when the harvested sock differs, logging previous and new values', () => {
    const env: Record<string, string | undefined> = { SSH_AUTH_SOCK: '/launchd/Listeners' };
    const { logger, events, payloads } = collectingLogger();
    expect(applyHarvestedAuthSock(env, '/tmp/agent.sock', logger)).toBe(true);
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/agent.sock');
    expect(events).toContain('shell-authsock-harvested');
    const harvested = payloads.find((p) => p.event === 'shell-authsock-harvested');
    expect(harvested?.from).toBe('/launchd/Listeners');
    expect(harvested?.to).toBe('/tmp/agent.sock');
  });

  it('logs from: null when no prior sock existed', () => {
    const env: Record<string, string | undefined> = {};
    const { logger, payloads } = collectingLogger();
    expect(applyHarvestedAuthSock(env, '/tmp/agent.sock', logger)).toBe(true);
    const harvested = payloads.find((p) => p.event === 'shell-authsock-harvested');
    expect(harvested?.from).toBeNull();
    expect(harvested?.to).toBe('/tmp/agent.sock');
  });

  it('sets env when no sock was present at all', () => {
    const env: Record<string, string | undefined> = {};
    expect(applyHarvestedAuthSock(env, '/tmp/agent.sock', collectingLogger().logger)).toBe(true);
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/agent.sock');
  });

  it('no-ops when the harvested sock matches the current value', () => {
    const env: Record<string, string | undefined> = { SSH_AUTH_SOCK: '/tmp/agent.sock' };
    expect(applyHarvestedAuthSock(env, '/tmp/agent.sock', collectingLogger().logger)).toBe(false);
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/agent.sock');
  });

  it('never downgrades: null harvest leaves the existing value untouched', () => {
    const env: Record<string, string | undefined> = { SSH_AUTH_SOCK: '/launchd/Listeners' };
    expect(applyHarvestedAuthSock(env, null, collectingLogger().logger)).toBe(false);
    expect(env.SSH_AUTH_SOCK).toBe('/launchd/Listeners');
  });

  it('never downgrades: empty-string harvest leaves the existing value untouched', () => {
    const env: Record<string, string | undefined> = { SSH_AUTH_SOCK: '/launchd/Listeners' };
    expect(applyHarvestedAuthSock(env, '', collectingLogger().logger)).toBe(false);
    expect(env.SSH_AUTH_SOCK).toBe('/launchd/Listeners');
  });
});
