import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT as account } from '@inkeep/openknowledge-core/cloud-constants';
import type { BrainScopeRef } from '@inkeep/openknowledge-core/names';
import { DATABASE_BASE as COMMENT_AGENT_LAUNCHES } from '@/comments/comment-agent-launches';
import { ADD_TO_CLOUD_RESUME_BASE } from '@/components/cloud/add-to-cloud-resume';
import { OMNIBAR_RECENTS_BASE } from '@/components/command-palette-recents';
import { EDITOR_TAB_SESSION_BASE } from '@/editor/editor-tabs';
import { CANCELLED_IMPORTS_BASE } from '@/editor/image-upload/cancelled-import-journal';
import { READING_PLACES_BASE } from '@/editor/reading-place';
import { SCOPED_BASE as AGENT_COMMANDS } from '@/lib/acp/agent-commands';
import { DISMISSED_BASE as CAPACITY_DISMISSED } from '@/lib/brain-capacity-dismissal';
import { DISMISSED_INCIDENTS_BASE } from '@/lib/cloud-folder-dismissals';
import { DOCK_ARRANGEMENT_BASE } from '@/lib/dock-arrangement-store';
import { DISMISSED_BASE as LEGACY_CONFLICT_DISMISSED } from '@/lib/legacy-conflict-notice';
import {
  EARLIER_DISMISSED_BASE,
  REBUILT_DISMISSED_BASE,
  SET_ASIDE_DISMISSED_BASE,
} from '@/lib/local-host-upgrade-notices';
import { NARROW_WORKSPACE_BASE } from '@/lib/narrow-workspace-session';
import { DATABASE_BASE as OFFLINE_LISTING } from '@/lib/offline-listing-store';
import { FIRST_SYNC_BASE } from '@/lib/use-first-folder-sync';
import {
  canListStoredDatabases,
  deleteStoredDatabase,
  type StoredDatabaseName,
  storedDatabasesWithBase,
} from './indexed-db';
import { removeScopedItems } from './web-storage';

const localItems = new Set<string>([
  READING_PLACES_BASE,
  EDITOR_TAB_SESSION_BASE,
  OMNIBAR_RECENTS_BASE,
  DOCK_ARRANGEMENT_BASE,
  CAPACITY_DISMISSED,
  REBUILT_DISMISSED_BASE,
  SET_ASIDE_DISMISSED_BASE,
  EARLIER_DISMISSED_BASE,
  LEGACY_CONFLICT_DISMISSED,
  account.deviceBrainSettings,
  AGENT_COMMANDS,
  account.cache,
]);
const cloudItems = new Set([
  ...localItems,
  DISMISSED_INCIDENTS_BASE,
  FIRST_SYNC_BASE,
  account.offlineBootstrap,
  CANCELLED_IMPORTS_BASE,
]);
const sessionItems = new Set<string>([
  ADD_TO_CLOUD_RESUME_BASE,
  NARROW_WORKSPACE_BASE,
  EDITOR_TAB_SESSION_BASE,
]);
const caches = [OFFLINE_LISTING, COMMENT_AGENT_LAUNCHES];

function deleteCache(name: StoredDatabaseName): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = deleteStoredDatabase(name);
    const timeout = setTimeout(() => reject(new Error('Cache deletion did not finish.')), 5000);
    request.onsuccess = () => {
      clearTimeout(timeout);
      resolve();
    };
    request.onerror = () => {
      clearTimeout(timeout);
      reject(request.error);
    };
    request.onblocked = () => {
      clearTimeout(timeout);
      reject(new Error('Another window is using the cache.'));
    };
  });
}

export async function clearBrainBrowserStorage(brain: BrainScopeRef): Promise<void> {
  const scope = { per: 'brain', brain } as const;
  removeScopedItems(scope, brain.host === 'cloud' ? cloudItems : localItems, sessionItems);
  if (!canListStoredDatabases()) return;
  const outcomes = await Promise.allSettled(
    caches.map(async (base) => {
      const entries = await storedDatabasesWithBase(base, scope);
      await Promise.all(entries.map(({ name }) => deleteCache(name)));
    }),
  );
  outcomes.forEach((result, index) => {
    if (result.status === 'rejected')
      console.warn(
        JSON.stringify({
          event: 'brain-storage-clear-failed',
          host: brain.host,
          brainId: brain.brainId,
          cache: caches[index],
          reason: String(result.reason),
        }),
      );
  });
}
