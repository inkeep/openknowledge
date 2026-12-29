export { resolveBrain } from '../shared/brain.ts';
export { federatedFailure, federatedFailureOf } from './failure.ts';

export async function loadFederatedTools(): Promise<
  typeof import('./forward.ts') &
    Pick<typeof import('./stdio.ts'), 'serveFederatedStdio'> &
    Pick<typeof import('./relay.ts'), 'projectCallFailed' | 'brainUnreachable'>
> {
  const [
    {
      cancelledBeforeSending,
      cloudOffline,
      forwardToolCall,
      HOST_ENDING_CODE,
      HostEndingRefusal,
      isCloudUnreachable,
      brainFailure,
      nothingRan,
      serializeToolCall,
      toolError,
      unknownProject,
      unknownBrainError,
      wasNotSent,
    },
    { serveFederatedStdio },
    { projectCallFailed, brainUnreachable },
  ] = await Promise.all([import('./forward.ts'), import('./stdio.ts'), import('./relay.ts')]);
  return {
    cancelledBeforeSending,
    cloudOffline,
    forwardToolCall,
    HOST_ENDING_CODE,
    HostEndingRefusal,
    isCloudUnreachable,
    brainFailure,
    nothingRan,
    serializeToolCall,
    toolError,
    unknownProject,
    unknownBrainError,
    wasNotSent,
    serveFederatedStdio,
    projectCallFailed,
    brainUnreachable,
  };
}

export async function loadFederatedMcpFetch(
  version: string,
): Promise<import('./types.ts').FederatedMcpFetch> {
  const { createFederatedMcpFetch } = await import('./http.ts');
  return createFederatedMcpFetch(version);
}
