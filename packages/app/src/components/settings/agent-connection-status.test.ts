import {
  AGENT_REGISTRY,
  type AgentId,
  type EnvTier,
  type HostSnapshot,
  type SatisfierId,
  type SurfaceState,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { connectionsFromSnapshot } from './AgentConnectionDialogs';
import {
  deriveRowConnectionStatus,
  deriveRowFollowup,
  resolvePresence,
} from './agent-connection-status';

function mcpSatisfierId(agentId: AgentId, scope: 'project' | 'user'): SatisfierId {
  const satisfier = AGENT_REGISTRY[agentId].satisfiers.find(
    (candidate) => candidate.piece === 'mcp' && candidate.scope === scope,
  );
  if (satisfier === undefined) throw new Error(`no ${agentId} ${scope} mcp satisfier`);
  return satisfier.id;
}

function snapshot(input: {
  states?: Readonly<Record<string, SurfaceState>>;
  detected?: readonly AgentId[];
  probed?: boolean;
  env?: EnvTier;
}): HostSnapshot {
  return {
    probes: {
      env: input.env ?? 'desktop',
      satisfiers: Object.fromEntries(
        Object.entries(input.states ?? {}).map(([id, state]) => [id, { state }]),
      ),
    },
    detection: { detected: input.detected ?? [], probed: input.probed ?? true },
  };
}

describe('deriveRowConnectionStatus', () => {
  test('reads not-installed when a probe ran and did not find the tool, even with entries on disk', () => {
    const status = deriveRowConnectionStatus({
      agentId: 'claude',
      mode: 'external',
      snapshot: snapshot({
        states: { [mcpSatisfierId('claude', 'project')]: 'satisfied' },
        detected: [],
        probed: true,
      }),
    });
    expect(status).toBe('not-installed');
  });

  test('does not treat an unanswered detection probe as the tool being absent', () => {
    const status = deriveRowConnectionStatus({
      agentId: 'claude',
      mode: 'external',
      snapshot: snapshot({
        states: { [mcpSatisfierId('claude', 'project')]: 'satisfied' },
        detected: [],
        probed: false,
      }),
    });
    expect(status).toBe('connected');
  });
});

describe('resolvePresence', () => {
  const probed = (detected: readonly AgentId[]): HostSnapshot => ({
    probes: { env: 'desktop', satisfiers: {} },
    detection: { detected: [...detected], probed: true },
  });

  test('a tool the row found itself is present, whatever the registry saw', () => {
    expect(resolvePresence('claude', probed([]), true)).toBe('present');
  });

  test('an unrun detection is unknown, not absent', () => {
    const unprobed: HostSnapshot = {
      probes: { env: 'desktop', satisfiers: {} },
      detection: { detected: [], probed: false },
    };
    expect(resolvePresence('claude', unprobed, null)).toBe('unknown');
    expect(resolvePresence('claude', null, null)).toBe('unknown');
  });

  test('the registry answers for an agent that does not fold, once it has looked', () => {
    expect(resolvePresence('claude', probed([]), null)).toBe('absent');
    expect(resolvePresence('claude', probed(['claude']), null)).toBe('present');
  });
});

describe('deriveRowFollowup', () => {
  const brainCell = (snap: HostSnapshot, agentId: AgentId) =>
    connectionsFromSnapshot(snap).find((c) => c.id === agentId)?.cells.projectMcp;

  test('returns the brain follow-up when the brain entry alone meets the requirement', () => {
    const snap = snapshot({
      states: {
        [mcpSatisfierId('cursor', 'project')]: 'satisfied',
        [mcpSatisfierId('cursor', 'user')]: 'absent',
      },
      detected: ['cursor'],
    });
    const ref = deriveRowFollowup({
      agentId: 'cursor',
      mode: 'external',
      snapshot: snap,
      projectMcp: brainCell(snap, 'cursor'),
    });
    expect(ref).toEqual({ id: 'followup.enable-manually', params: { agent: 'cursor' } });
  });

  test('stays silent for an agent whose brain entry declares no follow-up', () => {
    const snap = snapshot({
      states: {
        [mcpSatisfierId('claude', 'project')]: 'satisfied',
        [mcpSatisfierId('claude', 'user')]: 'absent',
      },
      detected: ['claude'],
    });
    expect(
      deriveRowFollowup({
        agentId: 'claude',
        mode: 'terminal',
        snapshot: snap,
        projectMcp: brainCell(snap, 'claude'),
      }),
    ).toBeUndefined();
  });

  test('stays silent when the machine-wide entry already carries the requirement', () => {
    const snap = snapshot({
      states: {
        [mcpSatisfierId('cursor', 'project')]: 'satisfied',
        [mcpSatisfierId('cursor', 'user')]: 'satisfied',
      },
      detected: ['cursor'],
    });
    expect(
      deriveRowFollowup({
        agentId: 'cursor',
        mode: 'external',
        snapshot: snap,
        projectMcp: brainCell(snap, 'cursor'),
      }),
    ).toBeUndefined();
  });

  test('stays silent when the row does not read connected', () => {
    const snap = snapshot({
      states: {
        [mcpSatisfierId('cursor', 'project')]: 'absent',
        [mcpSatisfierId('cursor', 'user')]: 'absent',
      },
      detected: ['cursor'],
    });
    expect(
      deriveRowFollowup({
        agentId: 'cursor',
        mode: 'external',
        snapshot: snap,
        projectMcp: brainCell(snap, 'cursor'),
      }),
    ).toBeUndefined();
    expect(
      deriveRowFollowup({
        agentId: 'cursor',
        mode: 'external',
        snapshot: null,
        projectMcp: undefined,
      }),
    ).toBeUndefined();
  });
});
