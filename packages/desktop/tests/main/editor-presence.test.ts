import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { detectAgentsForRegistry } from '../../src/main/agent-registry-probes.ts';
import {
  createEditorPresenceProbe,
  createMacProtocolLookup,
  detectProtocol,
  SETUP_PROBE_TIMEOUT_MS,
} from '../../src/main/ipc-handlers.ts';

const handler = { name: 'Example Editor', path: '/Applications/Example Editor.app' };

function heldUntilAbort(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(null), { once: true });
  });
}

function setup(
  scheme: string,
  lookup: (signal: AbortSignal) => Promise<typeof handler | null>,
  fallback = async () => false,
  readCli = async () => ({}),
  copilotHomePresent = () => false,
  otherApps: typeof handler | null = handler,
) {
  const deps = {
    platform: 'darwin' as const,
    timeoutMs: 2000,
    getApplicationInfoForProtocol: (url: string, signal: AbortSignal) =>
      url === `${scheme}://` ? lookup(signal) : Promise.resolve(otherApps),
    runMacOsProbe: fallback,
  };
  return {
    presence: createEditorPresenceProbe(deps, readCli, () => null, copilotHomePresent),
    handoff: () => detectProtocol(deps, scheme),
  };
}

describe('editor presence', () => {
  beforeEach(({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  });

  test.each(['handoff', 'presence'] as const)(
    'retries a timed-out LM Studio lookup when %s starts first',
    async (first) => {
      const lookup = vi.fn<(signal: AbortSignal) => Promise<typeof handler | null>>(heldUntilAbort);
      const probes = setup('lmstudio', lookup);
      const direct = first === 'handoff' ? probes.handoff() : undefined;
      const pendingPresence = probes.presence();
      const handoffTimesOut = expect(direct ?? probes.handoff()).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(2000);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls[0]?.[0].aborted).toBe(true);
      await handoffTimesOut;
      expect((await pendingPresence).schemeHandler['lm-studio']).toBeUndefined();

      lookup.mockImplementation(() => Promise.resolve(handler));
      expect((await probes.presence()).schemeHandler['lm-studio']).toBe(true);
    },
  );

  test('setup waits for a slow app, and the other places keep their short limit meanwhile', async () => {
    const answersOf = (timeoutMs?: number) =>
      createEditorPresenceProbe(
        {
          platform: 'darwin',
          getApplicationInfoForProtocol: () =>
            new Promise((resolve) => {
              setTimeout(() => resolve(handler), 6000);
            }),
          runMacOsProbe: async () => false,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        async () => ({}),
        () => null,
        () => false,
      )();
    const seen: Record<string, boolean | undefined> = {};
    const note = (place: string) => (answer: Awaited<ReturnType<typeof answersOf>>) => {
      seen[place] = answer.schemeHandler.cursor;
    };
    void answersOf(SETUP_PROBE_TIMEOUT_MS).then(note('setup'));
    void answersOf().then(note('settings'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(seen).toStrictEqual({ settings: undefined });
    await vi.advanceTimersByTimeAsync(4000);
    expect(seen).toStrictEqual({ settings: undefined, setup: true });
  });

  test('one Mac process answers for every app, each under its own link', async () => {
    const editor = { name: 'Éditeur "Pro"', path: '/Applications/Éditeur "Pro".app' };
    const processes: (readonly string[])[] = [];
    const deps = {
      platform: 'darwin' as const,
      getApplicationInfoForProtocol: createMacProtocolLookup(async (urls) => {
        processes.push([...urls]);
        return JSON.stringify(urls.map((url) => (url === 'cursor://' ? editor : null)));
      }),
      runMacOsProbe: async () => false,
    };
    const presence = createEditorPresenceProbe(
      deps,
      async () => ({}),
      () => null,
      () => true,
    );
    expect((await presence()).schemeHandler).toEqual({
      'claude-code': false,
      codex: false,
      cursor: true,
      'lm-studio': false,
      copilot: false,
      antigravity: false,
      'antigravity-ide': false,
    });
    expect(processes).toHaveLength(1);
    expect(await detectProtocol(deps, 'cursor')).toEqual({
      installed: true,
      displayName: editor.name,
    });
  });

  test('a Mac process that ran into its deadline is no answer for any app, and is asked again', async () => {
    const run = vi.fn(
      (_urls: readonly string[], signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const presence = createEditorPresenceProbe(
      {
        platform: 'darwin',
        getApplicationInfoForProtocol: createMacProtocolLookup(run),
        runMacOsProbe: async (scheme) => scheme === 'claude',
      },
      async () => ({}),
      () => null,
      () => true,
    );
    const pending = presence();
    await vi.advanceTimersByTimeAsync(2000);
    expect((await pending).schemeHandler).toStrictEqual({
      'claude-code': true,
      codex: undefined,
      cursor: undefined,
      'lm-studio': undefined,
      copilot: undefined,
      antigravity: undefined,
      'antigravity-ide': undefined,
    });
    expect(run.mock.calls[0]?.[1].aborted).toBe(true);

    run.mockImplementation(async (urls) => JSON.stringify(urls.map(() => handler)));
    expect((await presence()).schemeHandler['lm-studio']).toBe(true);
  });

  test('caches a confirmed LM Studio absence until the presence TTL expires', async () => {
    const lookup = vi.fn<() => Promise<typeof handler | null>>().mockResolvedValue(null);
    const probes = setup('lmstudio', lookup);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(false);
    expect(lookup).toHaveBeenCalledOnce();

    lookup.mockResolvedValue(handler);
    await vi.advanceTimersByTimeAsync(59_999);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(true);
  });

  test.each([
    { vscode: true, copilotHome: true, found: true, lookups: 1 },
    { vscode: true, copilotHome: false, found: false, lookups: 0 },
    { vscode: false, copilotHome: true, found: false, lookups: 1 },
  ])(
    'VS Code finds GitHub Copilot only when Copilot has a home folder to connect to (VS Code $vscode, ~/.copilot $copilotHome)',
    async ({ vscode, copilotHome, found, lookups }) => {
      const lookup = vi.fn(async () => (vscode ? handler : null));
      const probes = setup('vscode', lookup, undefined, undefined, () => copilotHome);
      const snapshot = await detectAgentsForRegistry(probes.presence);
      expect(snapshot.probed).toBe(true);
      expect(snapshot.detected).toContain('cursor');
      expect(snapshot.detected.includes('copilot')).toBe(found);
      expect(lookup).toHaveBeenCalledTimes(lookups);
    },
  );

  test.each(['antigravity', 'antigravity-ide'])(
    'finds Antigravity by the %s link alone, without agy on the PATH',
    async (link) => {
      const { presence } = setup(link, async () => handler, undefined, undefined, undefined, null);
      expect((await detectAgentsForRegistry(presence)).detected).toEqual(['antigravity']);
    },
  );

  test.each([
    { probe: 'found nothing', answer: false, cursor: undefined },
    { probe: 'found the app', answer: true, cursor: true },
  ])(
    'a Windows lookup that ran into its deadline is no answer, unless the second probe answered: it $probe',
    async ({ answer, cursor }) => {
      const presence = createEditorPresenceProbe(
        {
          platform: 'win32',
          timeoutMs: 2000,
          getApplicationInfoForProtocol: (url) =>
            url === 'cursor://' ? new Promise(() => {}) : Promise.reject(new Error('no handler')),
          runWindowsProbe: async (scheme) => scheme === 'cursor' && answer,
        },
        async () => ({}),
        () => null,
        () => false,
      );
      const pending = presence();
      await vi.advanceTimersByTimeAsync(2000);
      expect((await pending).schemeHandler).toMatchObject({ cursor, codex: false });
    },
  );

  test('caches a positive known-agent fallback after a deadline', async () => {
    const fallback = vi.fn(async () => true);
    const lookup = vi.fn(heldUntilAbort);
    const probes = setup('cursor', lookup, fallback);
    const first = probes.presence();
    await vi.advanceTimersByTimeAsync(2000);
    expect(lookup.mock.calls[0]?.[0].aborted).toBe(true);
    expect((await first).schemeHandler.cursor).toBe(true);

    fallback.mockResolvedValue(false);
    lookup.mockResolvedValue(null);
    expect((await probes.presence()).schemeHandler.cursor).toBe(true);
  });

  test('keeps the newer presence result when an older timed-out check finishes', async () => {
    const firstCli = Promise.withResolvers<Record<string, boolean>>();
    const readCli = vi.fn(async () => ({})).mockReturnValueOnce(firstCli.promise);
    const lookup = vi
      .fn<(signal: AbortSignal) => Promise<typeof handler | null>>()
      .mockImplementationOnce(heldUntilAbort)
      .mockResolvedValue(handler);
    const probes = setup('lmstudio', lookup, undefined, readCli);
    const older = probes.presence();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lookup.mock.calls[0]?.[0].aborted).toBe(true);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(true);

    firstCli.resolve({});
    expect((await older).schemeHandler['lm-studio']).toBeUndefined();
    lookup.mockResolvedValue(null);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(true);
  });
});

test.skipIf(process.platform === 'win32').for([
  { lookup: 'ran into its deadline is no answer', does: 'exec /bin/sleep 60', timeoutMs: 100 },
  { lookup: 'found nothing is a no', does: 'exit 4', timeoutMs: 60_000, cursor: false },
])('a Linux lookup that $lookup', async ({ does, timeoutMs, cursor }, { onTestFinished }) => {
  const bin = mkdtempSync(join(tmpdir(), 'ok-xdg-mime-'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true, force: true });
  });
  const xdgMime = join(bin, 'xdg-mime');
  writeFileSync(xdgMime, `#!/bin/sh\n${does}\n`);
  chmodSync(xdgMime, 0o755);
  vi.stubEnv('PATH', bin);
  const presence = createEditorPresenceProbe(
    { platform: 'linux', timeoutMs, getApplicationInfoForProtocol: async () => null },
    async () => ({}),
    () => null,
    () => false,
  );

  expect((await presence()).schemeHandler).toMatchObject({ cursor });
});

test.runIf(process.platform === 'darwin')(
  'the Mac process answers several links, each in its place',
  async ({ signal }) => {
    const lookup = createMacProtocolLookup();
    const links = ['ok-link-no-app-opens://', 'https://', 'ok-other-link-no-app-opens://'];
    expect(await Promise.all(links.map((link) => lookup(link, signal)))).toEqual([
      null,
      { name: expect.any(String), path: expect.stringContaining('.app') },
      null,
    ]);
  },
);
