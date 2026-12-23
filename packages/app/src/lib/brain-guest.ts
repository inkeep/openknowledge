import { readBrainCapabilities, whyNot } from '@inkeep/openknowledge-core/public-api';
import { presentedBrainAccessAt } from '@/cloud-web/file-access';
import { getBrowserBrainPrincipalReply } from './brain-capabilities';
import { getBrainScope } from './brain-scope';

export function isBrainGuest() {
  const path = getBrainScope().brainPath;
  const entry = path === null ? null : presentedBrainAccessAt(path);
  if (entry?.kind === 'member' && entry.brain.workspaceStanding === 'guest') return true;
  const principal = getBrowserBrainPrincipalReply();
  return (
    principal !== null &&
    whyNot(readBrainCapabilities(principal.capabilities), 'share').includes(
      'workspace_membership_required',
    )
  );
}
