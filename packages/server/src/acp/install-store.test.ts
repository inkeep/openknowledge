import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { getLogger } from '../logger.ts';
import {
  AgentInstallStore,
  type AgentUpdateOutcome,
  agentUpdatesSettled,
  npmWaitHoldingBack,
  resetAgentUpdates,
} from './install-store.ts';
import { registryPackage } from './package-acquisition.test-helper.ts';

const log = getLogger('install-store-test');
const agent = registryPackage('held-agent@2.0.0');
const store = new AgentInstallStore();

afterEach(resetAgentUpdates);

function check(outcome: Promise<AgentUpdateOutcome>): void {
  store.scheduleUpdate(
    agent,
    'held-agent-update',
    () => outcome,
    { package: 'held-agent@2.0.0', installedVersion: '1.0.0' },
    log,
  );
}

async function heldBackAnHourAgo(): Promise<void> {
  const hold = { wait: { days: 3 }, settingsUnchanged: () => true, checkAfresh: () => {} };
  check(Promise.resolve({ kind: 'held-back', hold }));
  await agentUpdatesSettled();
  const now = Date.now.bind(Date);
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 61 * 60_000);
  onTestFinished(() => clock.mockRestore());
}

test('an agent npm holds back stays held back while its update is checked again', async () => {
  await heldBackAnHourAgo();
  const outcome = Promise.withResolvers<AgentUpdateOutcome>();
  check(outcome.promise);
  expect(npmWaitHoldingBack(agent)).toEqual({ days: 3 });

  outcome.resolve({ kind: 'installed' });
  await agentUpdatesSettled();
  expect(npmWaitHoldingBack(agent)).toBeNull();
});

test.each<{ later: string; outcome: () => Promise<AgentUpdateOutcome> }>([
  {
    later: 'cannot reach npm',
    outcome: () => Promise.reject(new Error('the registry cannot be reached')),
  },
  {
    later: 'cannot tell why npm refused the version',
    outcome: async () => ({ kind: 'held-back', hold: null }),
  },
  {
    later: 'installs the version but cannot record it',
    outcome: async () => ({ kind: 'unrecorded' }),
  },
])('a later check that $later no longer blames the wait', async ({ outcome }) => {
  await heldBackAnHourAgo();
  expect(npmWaitHoldingBack(agent)).toEqual({ days: 3 });

  check(outcome());
  await agentUpdatesSettled();
  expect(npmWaitHoldingBack(agent)).toBeNull();
});

test('a version installed by another chat or window is no longer held back', async () => {
  await heldBackAnHourAgo();
  store.learn(agent, { state: 'current' });
  expect(npmWaitHoldingBack(agent)).toBeNull();
});
