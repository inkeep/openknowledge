import type { FederatedBrain } from '@inkeep/openknowledge-server/brain-forwarding';

export function uncheckedCloudName(brain: FederatedBrain) {
  return {
    ok: false,
    error: {
      code: 'ambiguous-brain',
      message: `\`${brain.name}\` is a cloud brain, but local brains could not be checked for the same name. Pass \`${brain.scope}/${brain.name}\` to use the cloud one.`,
    },
  } as const;
}
