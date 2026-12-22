import { cloudBrainAddressOf } from '@inkeep/openknowledge-core';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import type { ExternalOpen } from '../url-scheme.ts';
import {
  isAtAddress,
  placementOfTarget,
  reportsAddress,
  sameBrain,
  samePlace,
  type WindowPlacement,
} from './targets.ts';

export interface LandingCandidate<Id> {
  readonly window: Id;
  readonly onActiveSpace: boolean | null;
  readonly restoringHidden: boolean;
  readonly placement: WindowPlacement;
  readonly confirmed: boolean;
  readonly startingWithNoTarget: boolean;
  readonly displaysBrain: boolean;
  readonly reported: WindowPlacement | undefined;
}

export type LandingDecision<Id> =
  | { readonly kind: 'reuse'; readonly window: Id }
  | { readonly kind: 'focus'; readonly window: Id }
  | { readonly kind: 'open' };

const OPEN = { kind: 'open' } as const;

function reuse<Id>(candidate: LandingCandidate<Id> | undefined): LandingDecision<Id> {
  return candidate === undefined ? OPEN : { kind: 'reuse', window: candidate.window };
}

export function decideLanding<Id>(
  target: WindowTarget,
  candidates: readonly LandingCandidate<Id>[],
  externalOpen?: ExternalOpen,
): LandingDecision<Id> {
  const homes = candidates.filter(
    ({ placement, startingWithNoTarget }) => placement.kind === 'home' || startingWithNoTarget,
  );
  const eligible = externalOpen
    ? homes.filter((home) => !home.restoringHidden && home.onActiveSpace !== false)
    : homes;
  const onHome = externalOpen
    ? (eligible.find((home) => home.onActiveSpace) ?? eligible[0])
    : homes[0];
  if (target.kind === 'cloud-page') {
    const address = cloudBrainAddressOf(target);
    const atAddress = candidates.filter(({ placement }) => isAtAddress(placement, address));
    const displayed = atAddress.filter(
      ({ confirmed, displaysBrain }) => confirmed && displaysBrain,
    );
    const byCurrentName = displayed.find(
      ({ reported }) =>
        reported?.kind === 'brain' && (reported.currentPath ?? reported.path) === address?.path,
    );
    const shownThere = displayed.find(
      ({ reported }) => reported !== undefined && reportsAddress(reported, address),
    );
    return reuse(
      byCurrentName ??
        shownThere ??
        displayed[0] ??
        atAddress.find(({ confirmed }) => confirmed) ??
        atAddress[0] ??
        onHome,
    );
  }
  const wanted = placementOfTarget(target);
  switch (wanted.kind) {
    case 'brain': {
      const atBrain = candidates.find(
        ({ placement }) => placement.kind === 'brain' && sameBrain(placement.brain, wanted.brain),
      );
      return reuse(atBrain ?? onHome);
    }
    case 'home': {
      const matches = ({ placement }: LandingCandidate<Id>) =>
        placement.kind === 'home' && samePlace(placement.place, wanted.place);
      if (!externalOpen) return reuse(homes.find(matches) ?? onHome);
      const activeMatch = eligible.find((home) => home.onActiveSpace && matches(home));
      if (target.kind === 'home') return reuse(activeMatch ?? homes.find(matches) ?? onHome);
      if (onHome?.onActiveSpace) return reuse(activeMatch ?? onHome);
      return reuse(eligible.find(matches) ?? onHome);
    }
    case 'elsewhere': {
      const inPlace = candidates.find(({ placement }) => samePlace(placement.place, wanted.place));
      return inPlace === undefined ? OPEN : { kind: 'focus', window: inPlace.window };
    }
  }
}
