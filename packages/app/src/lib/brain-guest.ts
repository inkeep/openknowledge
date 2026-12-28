import { readBrainCapabilities, whyNot } from '@inkeep/openknowledge-core/public-api';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { presentedBrainAccessAt } from '@/cloud-web/file-access';
import { getBrowserBrainPrincipalReply } from './brain-capabilities';
import { getBrainScope } from './brain-scope';

function presentedAccess() {
  const path = getBrainScope().brainPath;
  return path === null ? null : presentedBrainAccessAt(path);
}

export function hasSinglePageAccess(): boolean {
  return presentedAccess()?.kind === 'file';
}

export function isBrainGuest() {
  const entry = presentedAccess();
  if (entry?.kind === 'member' && entry.brain.workspaceStanding === 'guest') return true;
  const principal = getBrowserBrainPrincipalReply();
  return (
    principal !== null &&
    whyNot(readBrainCapabilities(principal.capabilities), 'share').includes(
      'workspace_membership_required',
    )
  );
}

export function unnamedMentionMessage(): MessageDescriptor {
  return isBrainGuest() || hasSinglePageAccess() ? msg`Team member` : msg`Unknown user`;
}
