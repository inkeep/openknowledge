import { readFileSync } from 'node:fs';
import { SUPPORTED_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import { loneFileDigest, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { setupI18n } from '@lingui/core';
import { formatter } from '@lingui/format-po';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainOpenFailureMessage } from '@/cloud-web/desktop-window/brain-open-failure-copy';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopBridge, OkServerRestartOutcome } from '@/lib/desktop-bridge-types';
import {
  onServerRestartRunningChange,
  onServerRestartSucceeded,
  type ReceivedServerRestartFailure,
  restartBrainServer,
  restartCollabServer,
  restartServerFailureMessage,
  serverRestartRunning,
} from './restart-collab-server';

describe('restartServerFailureMessage', () => {
  test('shows the recovery advice from a refused restart', () => {
    const message = 'Check that /notes/server.lock is a regular file you can read, then try again.';
    expect(
      restartServerFailureMessage({ ok: false, reason: 'project-open-refused', message }),
    ).toBe(message);
  });

  test('explains when a linked or other-account lock can be removed before restarting', () => {
    const lockPath = '/Notas de José/{draft}/server.lock';
    const advice = restartServerFailureMessage({
      ok: false,
      reason: 'project-open-refused',
      message: 'Cannot start: untrusted lock',
      lockRefusal: { reason: 'foreign-owner', lockPath },
    });
    expect(advice).toContain(
      `The server lock at ${lockPath} is a symbolic link or belongs to another account.`,
    );
    expect(advice).toContain(
      'If another account started OpenKnowledge for this folder, stop it from that account.',
    );
    expect(advice).toContain(
      'Only remove the lock and try again after confirming that no OpenKnowledge server is using this folder.',
    );
  });

  test('asks the user to close the program holding a busy server lock or wait', () => {
    const lockPath = '/Notes/server.lock';
    expect(
      restartServerFailureMessage({
        ok: false,
        reason: 'project-open-refused',
        message: 'Cannot read the server lock (EBUSY)',
        lockRefusal: { reason: 'busy', lockPath },
      }),
    ).toBe(
      `Another program has the server lock file at ${lockPath} open. Close that program or wait, then try again.`,
    );
  });

  test('asks for a readable regular file and access to its folder when the server lock cannot be read', () => {
    const lockPath = String.raw`C:\Users\x64qa\notes\server.lock`;
    expect(
      restartServerFailureMessage({
        ok: false,
        reason: 'project-open-refused',
        message: 'Cannot read the server lock (EACCES)',
        lockRefusal: { reason: 'read-error', lockPath },
      }),
    ).toBe(
      `Couldn't read the server lock. Check that ${lockPath} is a regular file you can read and that you have access to its folder, then try again.`,
    );
  });

  test('names the path to move aside and asks to reopen the folder when a lock folder is not a regular folder', () => {
    const directory = '/Notas de José/{draft}/.openknowledge/local';
    expect(
      restartServerFailureMessage({
        ok: false,
        reason: 'project-open-refused',
        message: `Expected a folder at ${directory}`,
        lockRefusal: {
          reason: 'directory-obstruction',
          lockPath: `${directory}/server.lock`,
          directory,
        },
      }),
    ).toBe(
      `Couldn't read the server lock because ${directory} is not a regular folder. Confirm that no OpenKnowledge server is using this folder. Then move ${directory} aside without moving what it links to, and create a regular folder at that path. If it was a link whose target is still available, copy any files you need from that target into the new folder. Then close this brain's windows and open the folder again.`,
    );
  });

  test('asks for file and folder permissions when the server lock cannot be removed', () => {
    const lockPath = '/Notas de José/{draft}/server.lock';
    expect(
      restartServerFailureMessage({
        ok: false,
        reason: 'project-open-refused',
        message: 'Cannot remove the server lock (EACCES)',
        lockRefusal: { reason: 'remove-error', lockPath },
      }),
    ).toBe(
      `Couldn't remove the server lock at ${lockPath}. Check your permissions for the file and its parent folder, then try again.`,
    );
  });

  test.each(SUPPORTED_LOCALES)('keeps the named path in each %s lock remedy', async (locale) => {
    const base = new URL(`../locales/${locale}/`, import.meta.url);
    const po = new URL('messages.po', base);
    const catalog = await formatter().parse(readFileSync(po, 'utf8'), {
      locale,
      sourceLocale: 'en',
      filename: po.href,
    });
    const { messages } = JSON.parse(readFileSync(new URL('messages.json', base), 'utf8'));
    const translated = setupI18n({ locale, messages: { [locale]: messages } });
    const values = {
      lockPath: '/Notas de José/{draft}/server.lock',
      directory: '/Notas de José/{draft}/.openknowledge/local',
    };
    const refusals = [
      ...(['busy', 'read-error', 'remove-error', 'foreign-owner'] as const).map((reason) => ({
        refusal: { reason, lockPath: '{lockPath}' },
        placeholder: 'lockPath' as const,
      })),
      {
        refusal: {
          reason: 'directory-obstruction',
          lockPath: '{lockPath}',
          directory: '{directory}',
        } as const,
        placeholder: 'directory' as const,
      },
    ];
    for (const { refusal, placeholder } of refusals) {
      const { reason } = refusal;
      const source = restartServerFailureMessage({
        ok: false,
        reason: 'project-open-refused',
        message: 'Cannot start',
        lockRefusal: refusal,
      });
      expect(
        brainOpenFailureMessage({
          kind: 'cannot-open',
          message: 'Cannot start',
          lockRefusal: refusal,
        }),
        reason,
      ).toBe(source);
      const entry = Object.entries(catalog).find(([, item]) => item.message === source);
      const [id, item] = entry ?? expect.unreachable(`Missing ${reason} in ${locale}`);
      expect(item.translation, reason).toContain(`{${placeholder}}`);
      expect(translated._(id, values), reason).toContain(values[placeholder]);
    }
  });

  test('other-channel says the other app keeps the brain', () => {
    expect(
      restartServerFailureMessage({ ok: false, reason: 'other-channel', holderChannel: 'stable' }),
    ).toBe(
      "OpenKnowledge (Stable) is serving this brain, so this app won't stop it. Close this window and open the brain again to stop OpenKnowledge (Stable)'s server and open the brain here.",
    );
  });

  test('a generic failure suggests reopening the desktop app', () => {
    expect(restartServerFailureMessage({ ok: false, reason: 'other' })).toBe(
      "Couldn't restart the server. Quit and reopen OpenKnowledge, then try again.",
    );
  });

  test('still-stopping says to wait for the stop to finish before restarting again', () => {
    expect(restartServerFailureMessage({ ok: false, reason: 'still-stopping' })).toBe(
      'The server is still shutting down and saving this brain. Wait for it to finish, then restart it again.',
    );
  });

  test.each(['eperm', 'unverified'])(
    'a %s reason from another Desktop version shows the generic restart failure',
    (reason) => {
      expect(restartServerFailureMessage({ ok: false, reason })).toBe(
        "Couldn't restart the server. Quit and reopen OpenKnowledge, then try again.",
      );
    },
  );

  test.each([
    ['openknowledge-beta', 'OpenKnowledge Beta'],
    ['openknowledge-cloud', 'OpenKnowledge Cloud'],
  ])('a failed folder restart in %s suggests reopening %s', (cliCommandName, productName) => {
    vi.stubGlobal('window', { okDesktop: { cliCommandName } });
    try {
      expect(restartServerFailureMessage({ ok: false, reason: 'other' })).toBe(
        `Couldn't restart the server. Quit and reopen ${productName}, then try again.`,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('restartCollabServer', () => {
  function makeBridge(outcome: OkServerRestartOutcome | ReceivedServerRestartFailure): {
    bridge: Pick<OkDesktopBridge, 'restartServer'>;
    restartServer: ReturnType<typeof vi.fn>;
  } {
    const restartServer = vi.fn(async () => outcome);
    return {
      bridge: { restartServer } as unknown as Pick<OkDesktopBridge, 'restartServer'>,
      restartServer,
    };
  }

  test('asks main to restart what the window shows and reports success', async () => {
    const { bridge, restartServer } = makeBridge({ ok: true });
    const result = await restartCollabServer(bridge);
    expect(restartServer).toHaveBeenCalledExactlyOnceWith();
    expect(result).toEqual({ ok: true });
  });

  test.each(['openknowledge', 'openknowledge-beta', 'openknowledge-cloud'])(
    'a failed lone-file restart in %s suggests reopening the file',
    async (cliCommandName) => {
      const path = '/tmp/notes.md';
      enterLoneFile(
        { origin: 'http://127.0.0.1:4310', documentName: 'notes', fileName: 'notes.md', path },
        await loneFileDigest(path),
      );
      vi.stubGlobal('window', { okDesktop: { cliCommandName } });
      try {
        const { bridge } = makeBridge({ ok: false, reason: 'other' });
        const restart = restartCollabServer(bridge);
        switchBrainScope({ brainPath: null });
        expect(await restart).toEqual({
          ok: false,
          message: "Couldn't restart the server. Reopen the file to try again.",
        });
      } finally {
        vi.unstubAllGlobals();
        switchBrainScope({ brainPath: null });
      }
    },
  );

  test('maps an other failure to the desktop recovery message', async () => {
    const { bridge } = makeBridge({ ok: false, reason: 'other' });
    const result = await restartCollabServer(bridge);
    expect(result).toEqual({
      ok: false,
      message: restartServerFailureMessage({ ok: false, reason: 'other' }),
    });
  });
});

describe('restartCollabServer with a reason this app does not know', () => {
  test('reports the generic restart failure instead of an empty message', async () => {
    const bridge = {
      restartServer: vi.fn(async () => ({ ok: false, reason: 'eperm' })),
    } as unknown as Pick<OkDesktopBridge, 'restartServer'>;
    expect(await restartCollabServer(bridge)).toEqual({
      ok: false,
      message: "Couldn't restart the server. Quit and reopen OpenKnowledge, then try again.",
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
      bridge: { restartServer } as unknown as Pick<OkDesktopBridge, 'restartServer'>,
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

  test('a request after the restart ends starts a new one', async () => {
    const host = heldBridge();

    const first = restartCollabServer(host.bridge);
    host.finish({ ok: true });
    await first;
    const second = restartCollabServer(host.bridge);
    host.finish({ ok: true });

    expect(await second).toEqual({ ok: true });
    expect(host.restartServer).toHaveBeenCalledTimes(2);
  });

  test('a bridge that throws at once reports the failure and leaves no restart running', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const restartServer = vi.fn(() => {
      throw new Error('no window manager');
    });
    const bridge = { restartServer } as unknown as Pick<OkDesktopBridge, 'restartServer'>;

    expect(await restartCollabServer(bridge)).toEqual({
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
