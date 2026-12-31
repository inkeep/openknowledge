import { publicApiNotFoundResource } from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import { refusalOf } from '@/lib/brain-call-failure';
import { type FileCall, readItemAt } from '@/lib/brain-files';
import type { TreeItem } from '@/lib/content-trash';

const HAS_LEFT: Record<TreeItem['kind'], () => string> = {
  file: () => t`This page is no longer at this path.`,
  folder: () => t`The folder is missing.`,
  asset: () => t`This file was moved or deleted`,
};

export function hasLeftMessage(kind: TreeItem['kind']): string {
  return HAS_LEFT[kind]();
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
    const refusal = refusalOf(error);
    if (refusal?.status === 413) return true;
    if (
      publicApiNotFoundResource(error) === 'document' ||
      (refusal?.status === 404 && refusal.data.resource === 'folder')
    )
      throw new Error(hasLeftMessage(kind), { cause: error });
    throw error;
  }
}
