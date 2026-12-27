import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, type TestContext, test } from 'vitest';
import { isProcessAlive } from '../process-alive.ts';
import type { SettledOpen } from './open-timeline.ts';
import { setup, writeResumableAgentEntry } from './thread-manager.test-helper.ts';
import type { AcpThreadManager } from './thread-manager.ts';

describe('AcpThreadManager persistence + resume', () => {
  describe.concurrent('a reopen whose agent stops answering', () => {
    const linesIn = (path: string): string[] =>
      existsSync(path)
        ? readFileSync(path, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
        : [];

    type HungStep = 'initialize' | 'session/resume' | 'session/load' | 'session/set_config_option';

    async function stuckReopen(
      ctx: TestContext,
      opts: {
        readonly caps: string;
        readonly hangOn: HungStep;
        readonly replayMs?: number;
        readonly trailMs?: number;
        readonly loadAnswersBeforeWindowEndMs?: number;
        readonly initDelayMs?: number;
        readonly savedModelPick?: string;
        readonly savedModePick?: string;
        readonly handshakeTimeoutMs: number;
        readonly retryReplyWithinMs: number;
      },
    ) {
      const { expect, tmp, makeManager, runOneTurn, waitUntil } = setup(ctx);
      const contentDir = tmp();
      const localDir = tmp();
      const pidFile = join(localDir, 'pids.txt');
      const hangFile = join(localDir, 'hang');
      writeResumableAgentEntry(localDir, 'stuck-reopen', {
        FAKE_CAPS: opts.caps,
        FAKE_CONFIG: opts.savedModelPick === undefined ? '' : '1',
        FAKE_MODES: opts.savedModePick === undefined ? '' : 'ask,plan',
        FAKE_HANG_METHOD: opts.hangOn,
        FAKE_HANG_FILE: hangFile,
        FAKE_PID_FILE: pidFile,
        FAKE_INIT_DELAY_MS: String(opts.initDelayMs ?? ''),
        FAKE_LOAD_REPLAY_MS: String(opts.replayMs ?? ''),
        FAKE_LOAD_TRAIL_MS: String(opts.trailMs ?? ''),
      });
      const opens: SettledOpen[] = [];
      const manager = makeManager(contentDir, localDir, {
        handshakeTimeoutMs: opts.handshakeTimeoutMs,
        retryReplyWithinMs: opts.retryReplyWithinMs,
        onOpenSettled: (open) => opens.push(open),
      });
      await manager.init();
      const threadId = await runOneTurn(manager, 'stuck-reopen', 'first message');
      await manager.closeThread(threadId);
      if (opts.savedModelPick !== undefined) {
        await manager.setConfigOption(threadId, 'model', opts.savedModelPick);
      }
      if (opts.savedModePick !== undefined) {
        await manager.setMode(threadId, opts.savedModePick);
      }
      const reopenAfterRestart = async (): Promise<AcpThreadManager> => {
        await manager.destroy();
        const restarted = makeManager(contentDir, localDir, {
          handshakeTimeoutMs: opts.handshakeTimeoutMs,
        });
        await restarted.init();
        return restarted;
      };
      writeFileSync(hangFile, 'hang');
      if (opts.loadAnswersBeforeWindowEndMs !== undefined) {
        writeFileSync(
          `${hangFile}.answer-at`,
          String(Date.now() + opts.retryReplyWithinMs - opts.loadAnswersBeforeWindowEndMs),
        );
      }
      const startedAt = performance.now();
      const failure = await manager.resumeThread(threadId).then(
        () => null,
        (err: unknown) => err,
      );
      const elapsedMs = performance.now() - startedAt;
      const pids = linesIn(pidFile).map(Number);
      expect(pids).toHaveLength(2);
      const hungPid = pids[1];
      if (hungPid === undefined) throw new Error('expected the reopened agent pid');
      const heldSteps = linesIn(`${hangFile}.received`);
      return {
        expect,
        waitUntil,
        manager,
        reopenAfterRestart,
        opens,
        threadId,
        failure,
        elapsedMs,
        hungPid,
        heldSteps,
        hangFile,
      };
    }

    async function expectCleanEndThenReopen(
      stuck: Awaited<ReturnType<typeof stuckReopen>>,
    ): Promise<void> {
      const { manager, threadId, expect } = stuck;
      expect(stuck.failure).toMatchObject({ code: 'spawn-failed' });
      expect(manager.getInfo(threadId)).toMatchObject({ archived: true, status: 'exited' });
      await stuck.waitUntil(
        () => !isProcessAlive(stuck.hungPid),
        10_000,
        'the stuck agent stopped',
      );
      rmSync(stuck.hangFile);
      await manager.resumeThread(threadId);
      await stuck.waitUntil(
        () => manager.getInfo(threadId)?.status === 'ready',
        15_000,
        'the second reopen ready',
      );
      expect(manager.getInfo(threadId)?.archived).toBe(false);
    }

    const ranOutOfTime =
      "couldn't resume the previous session: the agent didn't answer before this attempt ran out of time";

    test.for([
      {
        hangOn: 'initialize',
        caps: 'resume',
        message: "initialize failed: the agent didn't answer before this attempt ran out of time",
      },
      { hangOn: 'session/resume', caps: 'resume', message: ranOutOfTime },
      { hangOn: 'session/load', caps: 'load', message: ranOutOfTime },
    ] as const)(
      'a reopen whose agent never answers $hangOn ends within the reply window and the next reopen works',
      { timeout: 45_000 },
      async ({ hangOn, caps, message }, ctx) => {
        const { expect } = ctx;
        const stuck = await stuckReopen(ctx, {
          caps,
          hangOn,
          handshakeTimeoutMs: 30_000,
          retryReplyWithinMs: 2_000,
        });
        expect(stuck.heldSteps).toEqual([hangOn]);
        expect(stuck.elapsedMs).toBeLessThan(2_000 + 1_500);
        expect(stuck.failure).toMatchObject({ message });
        await expectCleanEndThenReopen(stuck);
        await stuck.manager.closeThread(stuck.threadId);
      },
    );

    test('a slow initialize and a hung session/resume share one reply window', async (ctx) => {
      const { expect } = ctx;
      const stuck = await stuckReopen(ctx, {
        caps: 'resume',
        hangOn: 'session/resume',
        initDelayMs: 3_000,
        handshakeTimeoutMs: 30_000,
        retryReplyWithinMs: 5_000,
      });
      expect(stuck.heldSteps).toEqual(['session/resume']);
      expect(stuck.elapsedMs).toBeLessThan(3_000 + 5_000);
      expect(stuck.failure).toMatchObject({ message: ranOutOfTime });
      await expectCleanEndThenReopen(stuck);
      await stuck.manager.closeThread(stuck.threadId);
    }, 45_000);

    test('a session/load replay that stops well before the window ends fails at the window end', async (ctx) => {
      const { expect } = ctx;
      const stuck = await stuckReopen(ctx, {
        caps: 'load',
        hangOn: 'session/load',
        replayMs: 5_000,
        handshakeTimeoutMs: 60_000,
        retryReplyWithinMs: 20_000,
      });
      expect(stuck.heldSteps).toEqual(['session/load']);
      expect(stuck.elapsedMs).toBeGreaterThanOrEqual(20_000);
      expect(stuck.elapsedMs).toBeLessThan(20_000 + 3_000);
      await expectCleanEndThenReopen(stuck);
      await stuck.manager.closeThread(stuck.threadId);
    }, 60_000);

    test('a session/load replay still sending history at the window end is not cut, and its stall then ends the reopen', async (ctx) => {
      const { expect } = ctx;
      const stuck = await stuckReopen(ctx, {
        caps: 'load',
        hangOn: 'session/load',
        replayMs: 4_000,
        handshakeTimeoutMs: 30_000,
        retryReplyWithinMs: 2_000,
      });
      expect(stuck.heldSteps).toEqual(['session/load']);
      expect(stuck.elapsedMs).toBeGreaterThan(4_000 + 10_000);
      expect(stuck.elapsedMs).toBeLessThan(4_000 + 10_000 + 4_000);
      await expectCleanEndThenReopen(stuck);
      await stuck.manager.closeThread(stuck.threadId);
    }, 60_000);

    test('a reopen whose agent never answers a saved settings request ends, saves the chosen model and mode, and a reopen after a restart applies them', async (ctx) => {
      const { expect } = ctx;
      const stuck = await stuckReopen(ctx, {
        caps: 'resume',
        hangOn: 'session/set_config_option',
        savedModelPick: 'opus',
        savedModePick: 'plan',
        handshakeTimeoutMs: 30_000,
        retryReplyWithinMs: 2_000,
      });
      expect(stuck.heldSteps).toEqual(['session/set_config_option']);
      expect(stuck.failure).toMatchObject({ code: 'spawn-failed', message: ranOutOfTime });
      expect(stuck.elapsedMs).toBeLessThan(2_000 + 1_500);
      await stuck.waitUntil(
        () => !isProcessAlive(stuck.hungPid),
        10_000,
        'the stuck agent stopped',
      );
      const restarted = await stuck.reopenAfterRestart();
      const choices = (): unknown => {
        const info = restarted.getInfo(stuck.threadId);
        return {
          model: info?.configOptions?.find((option) => option.id === 'model')?.currentValue,
          mode: info?.modes?.currentModeId,
        };
      };
      expect(choices()).toEqual({ model: 'opus', mode: 'plan' });
      rmSync(stuck.hangFile);
      await restarted.resumeThread(stuck.threadId);
      await stuck.waitUntil(
        () => restarted.getInfo(stuck.threadId)?.status === 'ready',
        15_000,
        'the reopen after the restart ready',
      );
      expect(choices()).toEqual({ model: 'opus', mode: 'plan' });
      await restarted.closeThread(stuck.threadId);
    }, 45_000);

    test('a session/load that answers inside the window gets no extra settings time when its replay quiet wait runs past the window', async (ctx) => {
      const { expect } = ctx;
      const stuck = await stuckReopen(ctx, {
        caps: 'load',
        hangOn: 'session/set_config_option',
        savedModelPick: 'opus',
        loadAnswersBeforeWindowEndMs: 1_500,
        trailMs: 3_000,
        handshakeTimeoutMs: 30_000,
        retryReplyWithinMs: 10_000,
      });
      expect(stuck.failure).toMatchObject({ code: 'spawn-failed', message: ranOutOfTime });
      expect(stuck.opens.at(-1)).toMatchObject({
        openKind: 'resume',
        sessionMethod: 'session/load',
        steps: { sessionSettings: expect.any(Number) },
      });
      expect(stuck.elapsedMs).toBeLessThan(10_000 + 5_000);
      expect(stuck.manager.getInfo(stuck.threadId)).toMatchObject({
        archived: true,
        status: 'exited',
      });
      await stuck.waitUntil(
        () => !isProcessAlive(stuck.hungPid),
        10_000,
        'the stuck agent stopped',
      );
    }, 45_000);

    test('a model picked while a reopen waits for an earlier pick to save is the model the reopen applies and keeps', async (ctx) => {
      const { expect, tmp, makeManager, runOneTurn, waitUntil } = setup(ctx);
      const contentDir = tmp();
      const localDir = tmp();
      writeResumableAgentEntry(localDir, 'pick-during-admission', {
        FAKE_CAPS: 'resume',
        FAKE_CONFIG: '1',
      });
      const manager = makeManager(contentDir, localDir);
      await manager.init();
      const threadId = await runOneTurn(manager, 'pick-during-admission', 'first message');
      await manager.closeThread(threadId);
      const persistence = (
        manager as unknown as {
          persistence: { writeMeta: (...args: unknown[]) => Promise<boolean> };
        }
      ).persistence;
      const writeMeta = persistence.writeMeta.bind(persistence);
      const firstPickSaved = Promise.withResolvers<void>();
      let holdNextWrite = true;
      persistence.writeMeta = async (...args) => {
        if (holdNextWrite) {
          holdNextWrite = false;
          await firstPickSaved.promise;
        }
        return writeMeta(...args);
      };
      const firstPick = manager.setConfigOption(threadId, 'model', 'opus');
      const launches = (
        manager as unknown as {
          launches: { prepare: (agentRef: unknown) => { agent: () => Promise<unknown> } };
        }
      ).launches;
      const prepare = launches.prepare.bind(launches);
      let admissionReadsDone = false;
      launches.prepare = (agentRef) => {
        const prepared = prepare(agentRef);
        const lookUp = prepared.agent.bind(prepared);
        prepared.agent = async () => {
          const found = await lookUp();
          admissionReadsDone = true;
          return found;
        };
        return prepared;
      };
      const reopening = manager.resumeThread(threadId);
      await waitUntil(() => admissionReadsDone, 15_000, 'the reopen finishes its admission reads');
      const secondPick = manager.setConfigOption(threadId, 'model', 'sonnet');
      firstPickSaved.resolve();
      await Promise.all([firstPick, secondPick]);
      expect(await reopening).toMatchObject({ status: 'ready' });
      const model = (on: AcpThreadManager): unknown =>
        on.getInfo(threadId)?.configOptions?.find((option) => option.id === 'model')?.currentValue;
      expect(model(manager)).toBe('sonnet');
      await manager.closeThread(threadId);
      await manager.destroy();
      const restarted = makeManager(contentDir, localDir);
      await restarted.init();
      expect(model(restarted)).toBe('sonnet');
    }, 45_000);

    test('a model picked after a close interrupts a reopen in its workspace step is the model the chat keeps', async (ctx) => {
      const { expect, tmp, makeManager, runOneTurn, waitUntil } = setup(ctx);
      const contentDir = tmp();
      const localDir = tmp();
      writeResumableAgentEntry(localDir, 'pick-after-close', {
        FAKE_CAPS: 'resume',
        FAKE_CONFIG: '1',
      });
      let holdWorkspace = false;
      let workspaceHeld = false;
      const workspaceRelease = Promise.withResolvers<void>();
      const manager = makeManager(contentDir, localDir, {
        onThreadCreate: async () => {
          if (!holdWorkspace) return undefined;
          workspaceHeld = true;
          await workspaceRelease.promise;
          return undefined;
        },
      });
      await manager.init();
      const threadId = await runOneTurn(manager, 'pick-after-close', 'first message');
      await manager.closeThread(threadId);
      holdWorkspace = true;
      const reopening = manager.resumeThread(threadId).then(
        () => null,
        (err: unknown) => err,
      );
      await waitUntil(() => workspaceHeld, 15_000, 'the reopen holds in its workspace step');
      await manager.closeThread(threadId);
      await manager.setConfigOption(threadId, 'model', 'opus');
      workspaceRelease.resolve();
      expect(await reopening).toMatchObject({ message: 'thread closed during resume' });
      const model = (on: AcpThreadManager): unknown =>
        on.getInfo(threadId)?.configOptions?.find((option) => option.id === 'model')?.currentValue;
      expect(model(manager)).toBe('opus');
      await manager.destroy();
      const restarted = makeManager(contentDir, localDir);
      await restarted.init();
      expect(model(restarted)).toBe('opus');
    }, 45_000);

    test('a reopen whose workspace preparation fails reports that failure, not an unsupported resume', async (ctx) => {
      const { expect, tmp, makeManager, runOneTurn } = setup(ctx);
      const contentDir = tmp();
      const localDir = tmp();
      writeResumableAgentEntry(localDir, 'workspace-fails', { FAKE_CAPS: 'resume' });
      let failWorkspace = false;
      const manager = makeManager(contentDir, localDir, {
        onThreadCreate: async () => {
          if (failWorkspace) throw new Error('the workspace disk is full');
          return undefined;
        },
      });
      await manager.init();
      const threadId = await runOneTurn(manager, 'workspace-fails', 'first message');
      await manager.closeThread(threadId);
      failWorkspace = true;
      const failure = await manager.resumeThread(threadId).then(
        () => null,
        (err: unknown) => err,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toHaveProperty('code');
      expect(failure).toMatchObject({ message: 'the workspace disk is full' });
      expect(manager.getInfo(threadId)).toMatchObject({ archived: true });
    }, 45_000);
  });
});
