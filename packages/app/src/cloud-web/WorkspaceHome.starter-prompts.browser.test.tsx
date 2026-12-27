import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import type { SettingsApiBrainSeed } from '@/lib/data/settings-api.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', kind: 'team' } as const;
const HANDBOOK: SettingsApiBrainSeed = {
  brainId: 'b0000014-0000-4000-8000-000000000087',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  role: 'editor',
};

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
});

afterEach(() => {
  cleanupCloudWeb();
  reloadRegisteredAgentsFromStorage();
});

test.each([
  { home: 'a Home with brains', brains: [HANDBOOK], room: 'can take', offered: 1 },
  { home: 'a Home with brains', brains: [HANDBOOK], room: 'cannot take', offered: 0 },
  { home: 'an empty Home', brains: [], room: 'can take', offered: 1 },
  { home: 'an empty Home', brains: [], room: 'cannot take', offered: 0 },
])(
  '$home shows $offered Build a wiki button in a workspace that $room a new brain',
  async ({ brains, offered }) => {
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
    installDesktopBridgeStandIn({
      windowKind: 'main',
      otherMembers: {
        platform: 'darwin',
        signalThemeApplied: () => {},
        agents: { endpoint: () => new Promise(() => {}) } as unknown as OkDesktopBridge['agents'],
        editor: {
          notifyActiveTargetChanged: () => {},
          notifyViewMenuStateChanged: () => {},
          notifyServerCapabilitiesChanged: () => {},
          notifyBackgroundThrottle: () => {},
        },
      },
    });
    const shell = renderCloudWebAt(
      '/acme',
      { workspaces: [{ ...ACME, brainLimitReached: offered === 0 }], brains },
      undefined,
      undefined,
      { windowKind: 'main' },
    );
    await shell.shownAt('/acme');
    const home = page.getByRole('main');
    await expect.element(home.getByRole('textbox', { name: 'Ask an agent' })).toBeVisible();
    await expect.element(home.getByRole('button', { name: /^New brain/ })).toBeVisible();

    expect(home.getByRole('button', { name: 'Build a wiki' }).elements()).toHaveLength(offered);
  },
);
