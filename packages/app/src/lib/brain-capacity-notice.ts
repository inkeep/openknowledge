import type { MeasureUsage } from '@inkeep/openknowledge-core/public-api';
import { useEffect } from 'react';
import { publicApiBrainId, useIsKnownCloudEditor } from '@/lib/brain-capabilities';
import { forgetBrainCapacityWarningDismissal } from '@/lib/brain-capacity-dismissal';
import { useBrainStorageFull } from '@/lib/brain-storage-store';
import { useResource } from '@/lib/data/resource';
import { shareBrainWithUsage } from '@/lib/share/share-reads';

export type CapacityNotice =
  | { readonly kind: 'warning'; readonly percent: number }
  | { readonly kind: 'full' };

const FULL: CapacityNotice = { kind: 'full' };

export function capacityPercent(used: number, limit: number): number {
  return Math.min(99, Math.floor((used * 100) / limit));
}

export function capacityNotice(
  database: MeasureUsage | undefined,
  refusedForStorage: boolean,
): CapacityNotice | null {
  if (database?.status === 'over' || refusedForStorage) return FULL;
  if (database?.status !== 'near' || database.limit === null) return null;
  return { kind: 'warning', percent: capacityPercent(database.used, database.limit) };
}

export function useBrainCapacityNotice(): CapacityNotice | null {
  const editor = useIsKnownCloudEditor();
  const refusedForStorage = useBrainStorageFull();
  const brain = useResource(shareBrainWithUsage, {
    enabled: editor && publicApiBrainId() !== null,
  });
  const database = brain?.kind === 'cloud' ? brain.usage?.databaseStorage : undefined;
  const answered = editor ? database?.status : undefined;
  useEffect(() => {
    if (answered === 'within' || answered === 'over') forgetBrainCapacityWarningDismissal();
  }, [answered]);
  return editor ? capacityNotice(database, refusedForStorage) : null;
}

export function useBrainCapacityFull(): boolean {
  return useBrainCapacityNotice()?.kind === 'full';
}
