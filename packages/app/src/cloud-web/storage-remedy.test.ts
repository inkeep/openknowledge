import { expect, test } from 'vitest';
import {
  CREATOR_PLAN,
  PLAN_OFFERS,
  TEAMS_PRO_PLAN,
  withoutBilling,
} from '@/lib/plan-offers.test-helper';
import { storageRemedy } from './storage-remedy';

type WorkspaceOnPlan = NonNullable<Parameters<typeof storageRemedy>[0]>;

const onPersonalCreator: WorkspaceOnPlan = { kind: 'personal', plan: CREATOR_PLAN };
const onTeamsPro: WorkspaceOnPlan = { kind: 'team', plan: TEAMS_PRO_PLAN };
const kindThisVersionDoesNotKnow: string = 'enterprise';

test('offers no storage remedy for a workspace of a kind this version does not know', () => {
  expect(
    [
      onPersonalCreator,
      onTeamsPro,
      { ...onPersonalCreator, kind: kindThisVersionDoesNotKnow as WorkspaceOnPlan['kind'] },
    ].map((workspace) => storageRemedy(workspace, PLAN_OFFERS)),
  ).toEqual(['upgrade', 'talk-to-sales', 'none']);
});

test('offers no upgrade while the plan the workspace would upgrade to is not for sale', () => {
  const unpriced = {
    ...PLAN_OFFERS,
    personal: { ...PLAN_OFFERS.personal, paid: withoutBilling(PLAN_OFFERS.personal.paid) },
  };
  expect(storageRemedy(onPersonalCreator, unpriced)).toBe('none');
});
