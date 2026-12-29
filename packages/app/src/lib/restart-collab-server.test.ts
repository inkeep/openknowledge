import { SUPPORTED_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import { loneFileDigest, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainOpenFailureMessage } from '@/cloud-web/desktop-window/brain-open-failure-copy';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import type { OkServerRestartOutcome } from '@/lib/desktop-bridge-types';
import { dynamicActivate } from './activate-locale';
import { i18n } from './i18n';
import { restartServerWithAppVersion } from './install-server-drift-listener';
import {
  onServerRestartRunningChange,
  onServerRestartSucceeded,
  type ReceivedServerRestartFailure,
  restartBrainServer,
  restartCollabServer,
  restartServerFailureMessage,
  type ServerRestartBridge,
  serverRestartRunning,
} from './restart-collab-server';
import { serverLockRefusalMessage } from './server-lock-refusal';
import { isNoticeActive, toast, toastId } from './toast';

const LOCK_PATH = '/Notas de José/{draft}/server.lock';
const LOCK_FOLDER = '/Notas de José/{draft}/.openknowledge/local';
const LOCK_REFUSALS = [
  {
    refusal: { reason: 'foreign-owner', lockPath: LOCK_PATH },
    path: LOCK_PATH,
    advice:
      'Only remove the lock and try again after confirming that no OpenKnowledge server is using this folder.',
  },
  {
    refusal: { reason: 'busy', lockPath: LOCK_PATH },
    path: LOCK_PATH,
    advice: 'Close that program or wait',
  },
  {
    refusal: { reason: 'read-error', lockPath: LOCK_PATH },
    path: LOCK_PATH,
    advice: 'is a regular file you can read and that you have access to its folder',
  },
  {
    refusal: { reason: 'remove-error', lockPath: LOCK_PATH },
    path: LOCK_PATH,
    advice: 'Check your permissions for the file and its parent folder',
  },
  {
    refusal: { reason: 'directory-obstruction', lockPath: LOCK_PATH, directory: LOCK_FOLDER },
    path: LOCK_FOLDER,
    advice: 'aside without moving what it links to',
  },
] as const;

describe('a server lock that stops a brain from opening or restarting', () => {
  test.each(LOCK_REFUSALS)(
    'refused as $refusal.reason, tells both the same remedy, naming the path to act on',
    ({ refusal, path, advice }) => {
      const cannotStart = { message: 'Cannot start', lockRefusal: refusal };
      const restarting = restartServerFailureMessage({
        ok: false,
        reason: 'project-open-refused',
        ...cannotStart,
      });
      expect(restarting).toContain(path);
      expect(restarting).toContain(advice);
      expect(brainOpenFailureMessage({ kind: 'cannot-open', ...cannotStart })).toBe(restarting);
    },
  );

  test.each(SUPPORTED_LOCALES)('has remedies in %s that still name the path', async (locale) => {
    onTestFinished(() => dynamicActivate('en'));
    const values = { lockPath: LOCK_PATH, directory: LOCK_FOLDER };
    const remedies = LOCK_REFUSALS.map(({ refusal, path }) => {
      const english = serverLockRefusalMessage(refusal);
      const id = Object.keys(i18n.messages).find((id) => i18n._(id, values) === english);
      return { id: id ?? expect.unreachable(`${refusal.reason} is in no catalog`), path };
    });
    await dynamicActivate(locale);
    for (const { id, path } of remedies) expect(i18n._(id, values)).toContain(path);
  });
});

describe('restartServerFailureMessage', () => {
  const reopenTheApp = (name: string) =>
    `Couldn't restart the server. Quit and reopen ${name}, then try again.`;

  test.each<[string, ReceivedServerRestartFailure, string]>([
    [
      'the advice a refused restart came with',
      { ok: false, reason: 'project-open-refused', message: 'Check that you can read the folder.' },
      'Check that you can read the folder.',
    ],
    [
      'which other app keeps the brain',
      { ok: false, reason: 'other-channel', holderChannel: 'stable' },
      "OpenKnowledge (Stable) is serving this brain, so this app won't stop it.",
    ],
    [
      'to wait for a stop that is still running',
      { ok: false, reason: 'still-stopping' },
      'Wait for it to finish, then restart it again.',
    ],
    [
      'to reopen the app for any other failure',
      { ok: false, reason: 'other' },
      reopenTheApp('OpenKnowledge'),
    ],
    [
      'to reopen the app for a reason only another version knows',
      { ok: false, reason: 'eperm' },
      reopenTheApp('OpenKnowledge'),
    ],
  ])('says %s', (_advice, failure, text) => {
    expect(restartServerFailureMessage(failure)).toContain(text);
  });

  test('names the app the person has open', () => {
    vi.stubGlobal('window', { okDesktop: { cliCommandName: 'openknowledge-beta' } });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    expect(restartServerFailureMessage({ ok: false, reason: 'other' })).toBe(
      reopenTheApp('OpenKnowledge Beta'),
    );
  });
});

describe('restartCollabServer', () => {
  function bridgeAnswering(outcome: OkServerRestartOutcome) {
    return { restartServer: vi.fn(async () => outcome) } satisfies ServerRestartBridge;
  }

  test('asks main to restart what the window shows and reports success', async () => {
    const bridge = bridgeAnswering({ ok: true });
    expect(await restartCollabServer(bridge)).toEqual({ ok: true });
    expect(bridge.restartServer).toHaveBeenCalledExactlyOnceWith();
    expect(serverRestartRunning()).toBe(false);
  });

  test('a failed restart of a lone file says to reopen the file, even once the window has left it', async () => {
    const path = '/tmp/notes.md';
    enterLoneFile(
      { origin: 'http://127.0.0.1:4310', documentName: 'notes', fileName: 'notes.md', path },
      await loneFileDigest(path),
    );
    onTestFinished(() => {
      switchBrainScope({ brainPath: null });
    });
    const restart = restartCollabServer(bridgeAnswering({ ok: false, reason: 'other' }));
    switchBrainScope({ brainPath: null });
    expect(await restart).toEqual({
      ok: false,
      message: "Couldn't restart the server. Reopen the file to try again.",
    });
  });
});

function showBrain(brainId: string): void {
  enterBrain({
    brain: {
      host: 'device',
      brainId: parseDeviceBrainId(brainId) ?? expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:4310',
  });
}

describe('one restart per brain at a time', () => {
  function heldBridge() {
    const finishes: Array<(outcome: OkServerRestartOutcome) => void> = [];
    const restartServer = vi.fn(
      () =>
        new Promise<OkServerRestartOutcome>((resolve) => {
          finishes.push(resolve);
        }),
    );
    return {
      bridge: { restartServer } satisfies ServerRestartBridge,
      restartServer,
      finish: (outcome: OkServerRestartOutcome) => finishes.shift()?.(outcome),
    };
  }

  test('requests that arrive while a restart runs join it and receive its outcome', async () => {
    const host = heldBridge();
    const changes = vi.fn();
    const stop = onServerRestartRunningChange(changes);

    const first = restartCollabServer(host.bridge);
    const second = restartCollabServer(host.bridge);
    const third = restartBrainServer(host.bridge);

    expect(host.restartServer).toHaveBeenCalledExactlyOnceWith();
    expect(serverRestartRunning()).toBe(true);
    host.finish({ ok: false, reason: 'other' });

    const failed = {
      ok: false,
      message: restartServerFailureMessage({ ok: false, reason: 'other' }),
    };
    expect(await first).toEqual(failed);
    expect(await second).toEqual(failed);
    expect(await third).toEqual({ ok: false, reason: 'other' });
    expect(serverRestartRunning()).toBe(false);
    expect(changes).toHaveBeenCalledTimes(2);
    stop();
  });

  test('a request after the window shows another brain starts that brain its own restart', async () => {
    const host = heldBridge();
    showBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    const first = restartCollabServer(host.bridge);
    switchBrainScope({ brainPath: null });
    showBrain('6fa459ea-ee8a-4ca4-894e-db77e160355e');
    const second = restartCollabServer(host.bridge);

    expect(host.restartServer).toHaveBeenCalledTimes(2);
    host.finish({ ok: true });
    host.finish({ ok: false, reason: 'other' });
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({
      ok: false,
      message: restartServerFailureMessage({ ok: false, reason: 'other' }),
    });
    switchBrainScope({ brainPath: null });
  });

  test('the next brain can restart with this app while the first restart is pending', async () => {
    const host = heldBridge();
    onTestFinished(() => {
      toast.clearAll();
      switchBrainScope({ brainPath: null });
    });
    showBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    const first = restartServerWithAppVersion(host.bridge);
    expect(host.restartServer).toHaveBeenCalledOnce();
    switchBrainScope({ brainPath: null });
    showBrain('6fa459ea-ee8a-4ca4-894e-db77e160355e');
    const progress = toastId('server-restart-progress');
    const showsPreviousRestart = isNoticeActive(progress, 'loading');
    const second = restartServerWithAppVersion(host.bridge);
    host.finish({ ok: false, reason: 'other' });
    await first;
    const stillRestarting = isNoticeActive(progress, 'loading');
    host.finish({ ok: true });
    await second;
    expect(host.restartServer).toHaveBeenCalledTimes(2);
    expect(showsPreviousRestart).toBe(false);
    expect(stillRestarting).toBe(true);
  });

  test('only a restart that succeeds for the brain the window still shows reports success', async () => {
    const host = heldBridge();
    const succeeded = vi.fn();
    const stop = onServerRestartSucceeded(succeeded);
    try {
      const refused = restartCollabServer(host.bridge);
      host.finish({ ok: false, reason: 'other' });
      await refused;
      expect(succeeded).not.toHaveBeenCalled();

      showBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
      const left = restartCollabServer(host.bridge);
      switchBrainScope({ brainPath: null });
      showBrain('6fa459ea-ee8a-4ca4-894e-db77e160355e');
      host.finish({ ok: true });
      await left;
      expect(succeeded).not.toHaveBeenCalled();

      const restarted = restartCollabServer(host.bridge);
      host.finish({ ok: true });
      await restarted;
      expect(succeeded).toHaveBeenCalledOnce();
    } finally {
      stop();
      switchBrainScope({ brainPath: null });
    }
  });

  test('a bridge that throws at once reports the failure and leaves no restart running', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const restartServer = vi.fn(() => {
      throw new Error('no window manager');
    });

    expect(await restartCollabServer({ restartServer })).toEqual({
      ok: false,
      message: restartServerFailureMessage({ ok: false, reason: 'other' }),
    });

    expect(serverRestartRunning()).toBe(false);
    const host = heldBridge();
    const next = restartCollabServer(host.bridge);
    expect(host.restartServer).toHaveBeenCalledOnce();
    host.finish({ ok: true });
    await next;
  });
});
