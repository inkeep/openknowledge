import { agentConnectionType } from '@inkeep/openknowledge-core/client-version';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  AliasSchema,
  BrainFieldsSchema,
  classifyPublicApiError,
  createPublicApiClient,
  withOwnId,
} from '@inkeep/openknowledge-core/public-api';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import {
  FederatedBrainError,
  namesLocalBrain,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { z } from 'zod';
import { createAppCloudBrains } from '../brain/cloud.ts';
import { EXIT } from '../brain/generator/exit-codes.ts';
import { operationFailure } from '../brain/generator/failure.ts';
import { brainErrorExitCode } from '../brain/output.ts';
import { appSignInAdvice, cliLoginAdvice } from '../brain/sign-in-advice.ts';

const scopedName = z.tuple([AliasSchema, AliasSchema]);
const brainIdentity = BrainFieldsSchema.pick({
  id: true,
  workspaceAlias: true,
  origin: true,
}).extend({
  status: z.string(),
});
type NameLookup =
  | { kind: 'found'; projectUrl: string }
  | { kind: 'missing' }
  | {
      kind: 'failed';
      code: string;
      message: string;
      exit: typeof EXIT.service | typeof EXIT.outdated;
    };

const CLOUD = 'OpenKnowledge Cloud';

function failed(code: string, message: string, exit: number): NameLookup {
  return {
    kind: 'failed',
    code,
    message,
    exit: exit === EXIT.outdated ? EXIT.outdated : EXIT.service,
  };
}

function unreadable(selector: string): NameLookup {
  return failed(
    'api-unreadable',
    `${CLOUD} answered about ${selector} in a form this CLI cannot read.`,
    EXIT.service,
  );
}

type CloudSelector = { kind: 'scoped'; scope: string; name: string } | { kind: 'id'; id: string };

function cloudSelector(selector: string): CloudSelector | null {
  if (namesLocalBrain(selector)) return null;
  const scoped = scopedName.safeParse(selector.split('/'));
  if (scoped.success) return { kind: 'scoped', scope: scoped.data[0], name: scoped.data[1] };
  return isSafePathSegment(selector) ? { kind: 'id', id: selector } : null;
}

export async function lookupFolderSyncName(
  selector: string,
  options: { home: string; env: NodeJS.ProcessEnv },
): Promise<NameLookup> {
  const target = cloudSelector(selector);
  if (target === null) return { kind: 'missing' };
  try {
    const access = createAppCloudBrains(options).api();
    if (!access)
      return failed(
        'cloud-sign-in-required',
        `${appSignInAdvice()} ${cliLoginAdvice()}`,
        EXIT.service,
      );
    const credential = await access.credential();
    const api = createPublicApiClient({
      connection: { connectionType: agentConnectionType(process.env, 'cli') },
      origin: access.origin,
      ...(target.kind === 'scoped' && { projectWorkspace: target.scope }),
      token: () => credential.token,
      validation: 'except-outputs',
    });
    const brainId = target.kind === 'scoped' ? target.name : target.id;
    const brain = await api.brains.get({ brainId }).then(
      (detail) => brainIdentity.parse(withOwnId(detail, 'brainId')),
      (error: unknown) => {
        const { source, kind } = classifyPublicApiError(error);
        if (source === 'api' && (kind === 'not-found' || kind === 'forbidden')) return null;
        throw error;
      },
    );
    if (brain === null) return { kind: 'missing' };
    if (brain.status !== 'ready')
      return failed(
        'brain-unavailable',
        `${CLOUD} reports ${selector} as ${brain.status}, so it is not ready to use.`,
        EXIT.service,
      );
    const address = brain.origin === null ? null : parseCloudBrainUrl(brain.origin);
    if (!address || address.projectId !== brain.id) return unreadable(selector);
    if (target.kind === 'scoped' ? brain.workspaceAlias !== target.scope : brain.id !== target.id)
      return { kind: 'missing' };
    return { kind: 'found', projectUrl: address.projectUrl };
  } catch (error) {
    if (error instanceof FederatedBrainError) {
      const { code, message, retryable } = error.detail;
      return failed(code, message, brainErrorExitCode(code, retryable));
    }
    if (error instanceof z.ZodError) return unreadable(selector);
    const { code, message, exit } = operationFailure(error, { effect: 'read' });
    return failed(code, message, exit);
  }
}
