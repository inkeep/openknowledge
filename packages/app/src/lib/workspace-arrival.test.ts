import { describe, expect, test } from 'vitest';
import { readArrivalReason, workspaceArrivalPath } from './workspace-arrival';

describe('the arrival a workspace address names', () => {
  test.each(['created', 'joined', 'invited'] as const)(
    'a workspace address with the arrival %s says so when it is read back',
    (reason) => {
      const address = new URL(
        workspaceArrivalPath('wsp_new', reason),
        'https://cloud.example.test',
      );

      expect(address.pathname).toBe('/~/workspaces/wsp_new');
      expect(readArrivalReason(Object.fromEntries(address.searchParams))).toBe(reason);
    },
  );

  test.each([
    { search: {}, reason: null },
    { search: { arrival: 'teleported' }, reason: null },
    { search: { invitationAccepted: true }, reason: 'invited' },
    { search: { arrival: 'joined', invitationAccepted: true }, reason: 'joined' },
  ])('reads $search as $reason', ({ search, reason }) => {
    expect(readArrivalReason(search)).toBe(reason);
  });
});
