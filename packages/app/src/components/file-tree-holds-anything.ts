import { publicApiNotFoundResource } from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import { refusalOf } from '@/lib/brain-call-failure';
import { type FileCall, itemIdAt, readItemAt } from '@/lib/brain-files';
import type { TreeItem } from '@/lib/content-trash';

const HAS_LEFT: Record<TreeItem['kind'], () => string> = {
  file: () => t`This page is no longer at this path.`,
  folder: () => t`The folder is missing.`,
  asset: () => t`This file was moved or deleted`,
};

export function hasLeftMessage(kind: TreeItem['kind']): string {
  return HAS_LEFT[kind]();
}

function saysItemIsMissing(error: unknown): boolean {
  const refusal = refusalOf(error);
  return (
    publicApiNotFoundResource(error) === 'document' ||
    (refusal?.status === 404 && refusal.data.resource === 'folder')
  );
}

export async function standsAtItsPath(
  { kind, path, id }: TreeItem,
  call: FileCall,
): Promise<boolean> {
  if (id === undefined) return true;
  try {
    return (await itemIdAt(kind, path, call)) === id;
  } catch (error) {
    if (saysItemIsMissing(error)) return false;
    throw error;
  }
}

export async function holdsAnything(
  { kind, path, id }: TreeItem,
  call: FileCall,
): Promise<boolean> {
  if (kind === 'asset') return true;
  try {
    const found = await readItemAt(kind, path, call);
    if (id !== undefined && found.id !== id) throw new Error(hasLeftMessage(kind));
    return !found.isEmpty;
  } catch (error) {
    if (refusalOf(error)?.status === 413) return true;
    if (saysItemIsMissing(error)) throw new Error(hasLeftMessage(kind), { cause: error });
    throw error;
  }
}
