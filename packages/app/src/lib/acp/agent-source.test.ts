import { describe, expect, test } from 'vitest';
import { withKnownSourceAgents } from './agent-source';
import { harnessPresenceRank } from './catalog';

describe('withKnownSourceAgents', () => {
  test('leaves out an agent whose source this app cannot launch and keeps the rest', () => {
    const catalog = withKnownSourceAgents({
      agents: [
        { ...AGENT, id: 'claude-acp' },
        { ...AGENT, id: 'marketplace-agent', source: 'marketplace' },
        { ...AGENT, id: 'local-test', source: 'custom' },
      ],
      stale: true,
      registryUnreachable: false,
      maxThreads: 4,
    });
    expect(catalog.agents.map((entry) => `${entry.source}:${entry.id}`)).toEqual([
      'registry:claude-acp',
      'custom:local-test',
    ]);
    expect(catalog.stale).toBe(true);
    expect(catalog.maxThreads).toBe(4);
  });

  test('reads a harness reported missing by a server that still spells it not-found', () => {
    const harness = (availability: string) => ({
      cli: 'claude',
      availability,
      credentials: 'unknown',
    });
    const catalog = withKnownSourceAgents({
      agents: [
        { ...AGENT, id: 'older-server', harness: harness('not-found') },
        { ...AGENT, id: 'current-server', harness: harness('not_found') },
        { ...AGENT, id: 'present', harness: harness('present') },
        { ...AGENT, id: 'no-harness' },
      ],
      stale: false,
      registryUnreachable: false,
      maxThreads: 4,
    });
    expect(catalog.agents.map((entry) => entry.harness?.availability ?? null)).toEqual([
      'not_found',
      'not_found',
      'present',
      null,
    ]);
    expect(catalog.agents.map(harnessPresenceRank)).toEqual([1, 1, 0, 0]);
  });
});

const AGENT = {
  name: 'Agent',
  version: '1',
  description: null,
  license: null,
  iconUrl: null,
  website: null,
  source: 'registry',
  supported: true,
  featured: false,
  heldBackByNpm: null,
  harness: null,
} as const;
