import {
  type BrainAudience,
  type BrainCapabilities,
  type BrainRole,
  type BrainStanding,
  brainCapabilitiesFrom,
  brainRoleGrants,
} from './brain-permissions.ts';
import { capabilitiesUnderWorkspaceAccess } from './workspace-entitlement-state.ts';

export type EffectiveBrainAccess =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'role';
      readonly role: BrainRole;
      readonly source: 'named' | 'team';
      readonly capabilities: BrainCapabilities;
    };

export interface EffectiveBrainAccessInputs {
  readonly named: BrainRole | undefined;
  readonly audience: BrainAudience;
  readonly standing: BrainStanding | 'none';
  readonly workspaceReadOnly: boolean;
}

const NO_BRAIN_ACCESS: EffectiveBrainAccess = Object.freeze({ kind: 'none' });

export function brainRoleCapabilities(
  role: BrainRole,
  standing: BrainStanding,
): BrainCapabilities & { readonly canView: true } {
  if (!brainRoleGrants(role, 'view', standing)) throw new Error('This role cannot open the brain');
  return {
    ...brainCapabilitiesFrom((_, action) => brainRoleGrants(role, action, standing)),
    canView: true,
  };
}

export function effectiveBrainAccess({
  named,
  audience,
  standing,
  workspaceReadOnly,
}: EffectiveBrainAccessInputs): EffectiveBrainAccess {
  if (standing === 'none') return NO_BRAIN_ACCESS;
  const inherits = standing === 'member' && audience === 'team';
  const role = named === 'owner' ? 'owner' : inherits ? 'editor' : named;
  if (role === undefined || !brainRoleGrants(role, 'view', standing)) return NO_BRAIN_ACCESS;
  const source = inherits && role !== 'owner' ? 'team' : 'named';
  const capabilities = brainRoleCapabilities(role, standing);
  if (!workspaceReadOnly) return { kind: 'role', role, source, capabilities };
  return {
    kind: 'role',
    role,
    source,
    capabilities: capabilitiesUnderWorkspaceAccess(capabilities, { state: 'read_only' }),
  };
}
