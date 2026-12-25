import { describe, expect, test } from 'vitest';
import { pickHumanAvatarKind } from './HumanAvatarFace';
import { humanParticipantKey, MAX_PRESENCE_SLOTS, splitVisibleParticipants } from './PresenceBar';
import type { HumanParticipant } from './participant-model.ts';

function human(clientId: number, principalId?: string): HumanParticipant {
  return {
    kind: 'human',
    clientId,
    user: {
      type: 'human',
      name: 'Sam',
      color: '#2563eb',
      tabId: `tab-${clientId}`,
      principalId,
    },
    tabCount: 1,
    currentDoc: 'one.md',
    lastActiveAt: 100,
  };
}

describe('humanParticipantKey', () => {
  test('keeps one person avatar mounted when the representative connection changes', () => {
    expect(humanParticipantKey(human(10, 'principal-sam'))).toBe(
      humanParticipantKey(human(20, 'principal-sam')),
    );
  });

  test('keeps anonymous connections distinct', () => {
    expect(humanParticipantKey(human(10))).not.toBe(humanParticipantKey(human(20)));
  });
});

describe('splitVisibleParticipants', () => {
  const people = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);

  test.each([1, MAX_PRESENCE_SLOTS])('shows all %i participants when they fit', (n) => {
    expect(splitVisibleParticipants(people(n))).toEqual({ visible: people(n), remainder: [] });
  });

  test('never spends a slot on an overflow chip that stands for one person', () => {
    for (let n = MAX_PRESENCE_SLOTS + 1; n <= MAX_PRESENCE_SLOTS + 4; n++) {
      const { visible, remainder } = splitVisibleParticipants(people(n));
      expect(visible.length + 1).toBe(MAX_PRESENCE_SLOTS);
      expect(remainder.length).toBeGreaterThanOrEqual(2);
      expect([...visible, ...remainder]).toEqual(people(n));
    }
  });
});

test.each([
  [
    'a person whose name ends in an animal',
    { name: 'John Bird', principalId: 'principal-jb' },
    { kind: 'initials' },
  ],
  [
    'a made-up name with an animal we draw',
    { name: 'Curious Bird', principalId: '' },
    { kind: 'animal', animal: 'Bird' },
  ],
  [
    'a made-up name with an animal we do not draw',
    { name: 'Curious Phoenix' },
    { kind: 'initials' },
  ],
  ['one word', { name: 'Solo' }, { kind: 'initials' }],
])('the avatar of %s', (_who, user, face) => {
  expect(pickHumanAvatarKind(user)).toEqual(face);
});
