import type {
  CloudAssetRemoveRefusal,
  CloudAssetRoot,
  CloudFolderStuckReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { I18n } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { renderFilePath } from '@/components/entity-name';
import { getBrainScopeGeneration, registerBrainScopeReset } from '@/lib/brain-scope';
import { cloudFolderCommandFailureCopy } from '@/lib/cloud-folder-state';
import { revealInFileManagerMessage } from '@/lib/platform-labels';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { type ToastAction, toast } from '@/lib/toast';

export interface OwnDaemonLink {
  readonly remove: () => void;
}

export type DaemonFileAction = 'retry' | 'remove' | 'reveal';

export function retryCanHelpHold(hold: CloudFolderStuckReason): boolean {
  return hold !== 'too-large';
}

export function daemonFileActions(
  root: CloudAssetRoot,
  hold: CloudFolderStuckReason | null,
): readonly DaemonFileAction[] {
  const retry =
    hold !== null &&
    retryCanHelpHold(hold) &&
    !(root === 'staging' && hold === 'local-copy-damaged');
  return [...(retry ? (['retry'] as const) : []), root === 'staging' ? 'remove' : 'reveal'];
}

function specificRetryLabel(hold: CloudFolderStuckReason | null): string | undefined {
  switch (hold) {
    case 'cloud-removed-by-member':
    case 'cloud-folder-deleted':
      return t`Upload again`;
    case 'not-uploader':
      return t`Upload with this account`;
    case 'cloud-copy-damaged':
    case 'cloud-redirected':
      return t`Download again`;
    default:
      return undefined;
  }
}

export function daemonRetryLabel(hold: CloudFolderStuckReason | null): string {
  return specificRetryLabel(hold) ?? t`Try again`;
}

export function heldFileRecoveryActions(
  file: {
    root: CloudAssetRoot;
    reason: CloudFolderStuckReason;
    relPath: string;
  },
  i18n: I18n,
  fileName?: string,
  askToRemove?: (relPath: string, invoker: HTMLElement) => void,
) {
  const eligible = daemonFileActions(file.root, file.reason);
  const bridge = window.okDesktop;
  const revealLabel = i18n._(
    bridge ? revealInFileManagerMessage(bridge.platform) : msg`Show in folder`,
  );
  const retryLabel = daemonRetryLabel(file.reason);
  const qualifiedName = (label: string) =>
    fileName === undefined ? undefined : () => t`${label}: ${fileName}`;
  return {
    remove:
      askToRemove !== undefined && eligible.includes('remove')
        ? {
            key: 'remove',
            kind: 'act',
            label: i18n._(msg`Remove`),
            ariaLabel: fileName === undefined ? undefined : () => t`Remove ${fileName}`,
            completion: 'keep',
            onSelect: (invoker) => askToRemove(file.relPath, invoker),
          }
        : undefined,
    reveal: eligible.includes('reveal')
      ? {
          key: 'reveal',
          kind: 'leave-app',
          label: revealLabel,
          ariaLabel: qualifiedName(revealLabel),
          completion: 'keep',
          onSelect: () => void revealDaemonUpload(file.relPath),
        }
      : undefined,
    retry: eligible.includes('retry')
      ? {
          key: 'retry',
          kind: 'retry',
          label: retryLabel,
          ariaLabel: qualifiedName(retryLabel),
          completion: 'keep',
          onSelect: () => void retryDaemonUpload(file.relPath),
        }
      : undefined,
  } satisfies Record<DaemonFileAction, (ToastAction & { key: DaemonFileAction }) | undefined>;
}

const ownLinks = new Map<string, Set<OwnDaemonLink>>();
const removals = new Map<string, number>();
const retryingUploads = new Set<string>();

registerBrainScopeReset(() => retryingUploads.clear());

export function trackOwnDaemonLink(relPath: string, link: OwnDaemonLink): () => void {
  let links = ownLinks.get(relPath);
  if (links === undefined) {
    links = new Set();
    ownLinks.set(relPath, links);
  }
  const own = links;
  own.add(link);
  return () => {
    own.delete(link);
    if (own.size === 0 && ownLinks.get(relPath) === own) ownLinks.delete(relPath);
  };
}

export function daemonUploadRemovalPending(relPath: string): boolean {
  return removals.has(relPath);
}

function fileActionFailureCopy(reason: CloudAssetRemoveRefusal): string {
  switch (reason) {
    case 'not-bound':
      return cloudFolderCommandFailureCopy('not-bound');
    case 'folder-missing':
      return t`The folder is missing`;
    case 'not-found':
      return t`This file is no longer in the synced folder`;
    case 'not-pending':
      return cloudFolderCommandFailureCopy('not-stuck');
    case 'not-a-drop':
      return t`OpenKnowledge couldn't confirm this is the file it saved, so it wasn't removed.`;
    case 'not-cloud-window':
    case 'invalid-request':
    case 'path-escape':
    case 'not-a-file':
    case 'not-an-asset':
    case 'disk':
      return cloudFolderCommandFailureCopy('error');
  }
}

function holdRemoval(relPath: string): () => void {
  removals.set(relPath, (removals.get(relPath) ?? 0) + 1);
  return () => {
    const left = (removals.get(relPath) ?? 1) - 1;
    if (left > 0) removals.set(relPath, left);
    else removals.delete(relPath);
  };
}

function reportFileActionError(generation: number, operation: string, error: unknown): void {
  console.error(`[daemon-upload-actions] ${operation} the file failed`, error);
  if (generation === getBrainScopeGeneration())
    toast.show({ title: cloudFolderCommandFailureCopy('error'), tone: 'error' });
}

export async function removeDaemonUpload(relPath: string): Promise<string | null> {
  const cloud = window.okDesktop?.cloud;
  if (cloud === undefined) return null;
  const generation = getBrainScopeGeneration();
  const links = [...(ownLinks.get(relPath) ?? [])];
  const release = holdRemoval(relPath);
  try {
    const result = await cloud.removeAsset({ relPath });
    if (generation !== getBrainScopeGeneration()) return null;
    if (result.ok || result.reason === 'not-found') {
      for (const link of links) link.remove();
      return null;
    }
    if (result.reason !== 'not-pending') return fileActionFailureCopy(result.reason);
    toast.show({ title: fileActionFailureCopy(result.reason), tone: 'info' });
    return null;
  } catch (error) {
    console.error('[daemon-upload-actions] removing the file failed', error);
    return generation === getBrainScopeGeneration() ? cloudFolderCommandFailureCopy('error') : null;
  } finally {
    release();
  }
}

export async function revealDaemonUpload(
  file: string | { trashedPath: string; displayPath: string },
): Promise<void> {
  const cloud = window.okDesktop?.cloud;
  if (cloud === undefined) return;
  const generation = getBrainScopeGeneration();
  try {
    const result = await cloud.revealAsset(
      typeof file === 'string' ? { relPath: file } : { trashedPath: file.trashedPath },
    );
    if (result.ok || generation !== getBrainScopeGeneration()) return;
    const missingCopy =
      typeof file !== 'string' &&
      (result.reason === 'not-found' || result.reason === 'folder-missing');
    toast.show({
      title: missingCopy
        ? renderLocalizedMessage(msg({ message: "Couldn't find the local copy of {0}." }), {
            0: renderFilePath(file.displayPath),
          })
        : fileActionFailureCopy(result.reason),
      tone: 'error',
    });
  } catch (error) {
    reportFileActionError(generation, 'showing', error);
  }
}

export async function retryDaemonUpload(relPath: string): Promise<void> {
  const cloud = window.okDesktop?.cloud;
  if (cloud === undefined || retryingUploads.has(relPath)) return;
  retryingUploads.add(relPath);
  const generation = getBrainScopeGeneration();
  try {
    const result = await cloud.retryAsset({ relPath });
    if (result.ok || generation !== getBrainScopeGeneration()) return;
    if (result.reason === 'not-stuck')
      toast.show({ title: cloudFolderCommandFailureCopy(result.reason), tone: 'info' });
    else toast.show({ title: cloudFolderCommandFailureCopy(result.reason), tone: 'error' });
  } catch (error) {
    reportFileActionError(generation, 'retrying', error);
  } finally {
    if (generation === getBrainScopeGeneration()) retryingUploads.delete(relPath);
  }
}
