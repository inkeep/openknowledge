import type { CloudFolderStateEvent } from '@inkeep/openknowledge-core/desktop-bridge';
import type { RemoteFolderBindingManager } from '@inkeep/openknowledge-daemon/bindings';
import type { AccountRead } from '../endpoint-client/account-read.ts';
import type { AssetStatusRelay } from './asset-status-relay.ts';
import {
  cloudWindowSpecFor,
  type ShownCloudWindows,
  type WindowReadsBrain,
} from './shown-cloud-windows.ts';

export function originOf(url: string): string | null {
  return URL.parse(url)?.origin ?? null;
}

interface SettledAccountDeps {
  readonly account: Pick<AccountRead, 'current' | 'onChange'>;
  readonly folders: Pick<RemoteFolderBindingManager, 'accountSettled'>;
  readonly withdrawFolders: () => void;
  readonly uploads: Pick<AssetStatusRelay, 'accountSettled'>;
  readonly refreshAgents: () => void;
}

export function followSettledAccount(deps: SettledAccountDeps): () => void {
  return deps.account.onChange(() => {
    if (deps.account.current().status === 'unknown') return;
    deps.folders.accountSettled();
    deps.withdrawFolders();
    deps.uploads.accountSettled();
    deps.refreshAgents();
  });
}

interface WindowFoldersDeps {
  readonly windows: () => Iterable<number>;
  readonly shown: ShownCloudWindows['brain'];
  readonly folders: Pick<RemoteFolderBindingManager, 'getState'>;
  readonly sendFolderState: (windowId: number, event: CloudFolderStateEvent) => void;
}

export function withdrawFoldersFromOtherAccounts(
  deps: WindowFoldersDeps & { readonly reads: WindowReadsBrain },
): void {
  for (const windowId of deps.windows()) {
    const shown = deps.shown(windowId);
    if (shown === null) continue;
    const { projectUrl: brainUrl } = cloudWindowSpecFor(shown);
    if (deps.folders.getState(brainUrl) === null || deps.reads(windowId, brainUrl)) continue;
    deps.sendFolderState(windowId, { projectUrl: brainUrl, state: null, bindingRetained: true });
  }
}

interface WindowAccountsDeps extends WindowFoldersDeps {
  readonly uploads: Pick<AssetStatusRelay, 'windowAccountChanged'>;
  readonly refreshAgent: (brainUrl: string) => void;
}

export function followWindowAccounts(deps: WindowAccountsDeps): () => void {
  const accountsByWindow = new Map<number, Map<string, string | null>>();
  return () => {
    const open = new Set(deps.windows());
    for (const id of accountsByWindow.keys()) if (!open.has(id)) accountsByWindow.delete(id);
    const moved: { readonly windowId: number; readonly brainUrl: string }[] = [];
    for (const windowId of open) {
      const shown = deps.shown(windowId);
      if (shown === null) continue;
      const { projectUrl: brainUrl } = cloudWindowSpecFor(shown);
      const accounts = accountsByWindow.get(windowId) ?? new Map<string, string | null>();
      accountsByWindow.set(windowId, accounts);
      const before = accounts.get(brainUrl);
      accounts.set(brainUrl, shown.reportedAccountId);
      if (before !== undefined && before !== shown.reportedAccountId)
        moved.push({ windowId, brainUrl });
    }
    for (const { windowId, brainUrl } of moved) {
      const state = deps.folders.getState(brainUrl);
      deps.sendFolderState(windowId, {
        projectUrl: brainUrl,
        state,
        ...(state === null ? { bindingRetained: true } : {}),
      });
      deps.uploads.windowAccountChanged(windowId);
      deps.refreshAgent(brainUrl);
    }
  };
}
