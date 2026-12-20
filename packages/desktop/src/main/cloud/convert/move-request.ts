import { BrainAudienceSchema } from '@inkeep/openknowledge-core/public-api';
import { AliasSchema } from '@inkeep/openknowledge-core/public-api-alias';
import { z } from 'zod';

export const ConvertDestinationSchema = z.strictObject({
  userId: z.string().min(1),
  localBrainId: z.string().min(1),
  projectPath: z.string().min(1),
  origin: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  alias: AliasSchema,
  audience: BrainAudienceSchema,
});

export type ConvertDestinationRequest = Readonly<z.infer<typeof ConvertDestinationSchema>>;

export function sameDestination(
  left: ConvertDestinationRequest,
  right: ConvertDestinationRequest,
): boolean {
  return (
    left.userId === right.userId &&
    left.localBrainId === right.localBrainId &&
    left.projectPath === right.projectPath &&
    left.origin === right.origin &&
    left.workspaceId === right.workspaceId &&
    left.alias === right.alias &&
    left.audience === right.audience &&
    left.name === right.name &&
    left.description === right.description
  );
}
