import type { CloudIpcDeps } from './ipc.ts';

type DispatchDeps = Omit<CloudIpcDeps, 'cloudOrigin' | 'folderBindings' | 'windowStatus'>;

export function cloudIpcTestDeps(
  origin: string,
  {
    folderBindings,
    ...dispatch
  }: Partial<DispatchDeps> & {
    folderBindings?: Partial<CloudIpcDeps['folderBindings']>;
  },
): CloudIpcDeps {
  return {
    ...(dispatch as DispatchDeps),
    accountKnown: dispatch.accountKnown ?? (async () => true),
    refreshAgentBrain: dispatch.refreshAgentBrain ?? (async () => {}),
    cloudOrigin: () => origin,
    windowStatus: null,
    folderBindings: {
      onState: () => () => {},
      ...folderBindings,
    } as CloudIpcDeps['folderBindings'],
  };
}
