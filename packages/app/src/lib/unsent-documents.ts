import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { localItemsWithBase } from './browser-storage/scoped-names';

export const PENDING_DOCUMENTS_BASE = 'pending-documents-v1';

export function hasUnsentDocuments(scope: ScopedStorageScope): boolean {
  return localItemsWithBase(PENDING_DOCUMENTS_BASE, scope).some(
    ({ item }) => (item.read() ?? '{}') !== '{}',
  );
}
