import type { SatisfierId } from '@inkeep/openknowledge-core/agent-registry';
import { describe, expect, test } from 'vitest';
import {
  type ConnectionApplyState,
  canWiden,
  EDITING_CONNECTION,
  type SharedRemovalChoice,
  sharedChoiceOf,
  transitionConnectionApply,
} from './agent-connection-apply-state';

const PEER = 'copilot:skill:user' as SatisfierId;
const widenable: SharedRemovalChoice = {
  peers: 'GitHub Copilot',
  tools: null,
  copies: 1,
  path: '~/.agents/skills',
  peerSatisfierIds: [PEER],
};
const stuck: SharedRemovalChoice = { ...widenable, path: null, peerSatisfierIds: [] };

const failed: ConnectionApplyState = {
  kind: 'editing',
  notice: {
    kind: 'failed',
    result: {
      ok: false,
      report: { actions: [], conflicts: [], withheld: [] },
      snapshot: null,
      error: 'write failed',
    },
  },
};
const notReady: ConnectionApplyState = {
  kind: 'editing',
  notice: { kind: 'saved-not-ready', message: 'Saved. Restart Codex.' },
};
const shared: ConnectionApplyState = {
  kind: 'editing',
  notice: { kind: 'shared', choice: widenable },
};
const sharedStuck: ConnectionApplyState = {
  kind: 'editing',
  notice: { kind: 'shared', choice: stuck },
};
const applying: ConnectionApplyState = { kind: 'applying', widening: [] };

describe('editing the choices', () => {
  test('clears a notice that no longer describes them', () => {
    for (const state of [shared, notReady])
      expect(transitionConnectionApply(state, { kind: 'edited' })).toBe(EDITING_CONNECTION);
  });

  test('keeps the last failure, which still describes the last attempt', () => {
    expect(transitionConnectionApply(failed, { kind: 'edited' })).toBe(failed);
  });

  test('leaves a running save alone', () => {
    expect(transitionConnectionApply(applying, { kind: 'edited' })).toBe(applying);
  });
});

test('a refusal replaces the last notice with its reason', () => {
  expect(transitionConnectionApply(failed, { kind: 'refused', message: 'No' })).toEqual({
    kind: 'editing',
    notice: { kind: 'invalid', message: 'No' },
  });
});

describe('submitting', () => {
  test('applies the choices alone, also after a failure', () => {
    expect(transitionConnectionApply(failed, { kind: 'submitted' })).toEqual(applying);
  });

  test('from a shared copy with peers applies the choices and removes the peers too', () => {
    expect(transitionConnectionApply(shared, { kind: 'submitted' })).toEqual({
      kind: 'applying',
      widening: [PEER],
    });
  });

  test('from a shared copy that cannot be changed here changes nothing, since no button offers it', () => {
    expect(transitionConnectionApply(sharedStuck, { kind: 'submitted' })).toBe(sharedStuck);
    expect(sharedChoiceOf(sharedStuck)).toBe(stuck);
    expect(canWiden(stuck)).toBe(false);
  });

  test('while a save runs changes nothing, so a second press never sends twice', () => {
    expect(transitionConnectionApply(applying, { kind: 'submitted' })).toBe(applying);
  });
});

test('an answer returns to editing, with a notice unless everything was applied', () => {
  expect(
    transitionConnectionApply(applying, { kind: 'answered', outcome: { kind: 'applied' } }),
  ).toBe(EDITING_CONNECTION);
  const outcome = { kind: 'shared', choice: widenable } as const;
  expect(transitionConnectionApply(applying, { kind: 'answered', outcome })).toEqual(shared);
});
