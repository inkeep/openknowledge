import {
  type LinkLanding,
  type LinkResolution,
  resolveLinkLanding,
  resolveLinkPath,
} from './link-resolution.ts';

const store = { linkTarget: () => undefined, exists: () => false };

const _landing: LinkLanding = resolveLinkLanding(store, 'a');
void _landing;

const _stopped: LinkResolution = resolveLinkPath(store, 'a');
void _stopped;

// @ts-expect-error -- a walk that stops at a missing target keeps the unwalked rest in its path, so it is no landing
const _stoppedLanding: LinkLanding = resolveLinkPath(store, 'a');
void _stoppedLanding;

// @ts-expect-error -- a landing past a missing target names where the rest lands, not the path that stopped
const _landingStopped: LinkResolution = resolveLinkLanding(store, 'a');
void _landingStopped;
