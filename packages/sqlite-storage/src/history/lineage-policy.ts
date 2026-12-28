import type { VersionContributor } from '@inkeep/openknowledge-core';
import {
  isFolderChangeSession,
  isFolderImportSession,
} from '@inkeep/openknowledge-server/storage-runtime';

export type ChangeSource = NonNullable<VersionContributor['source']>;

export interface HistoryLineagePolicy {
  readonly renameEntries: 'listed' | 'hidden-until-cloud-timeline-lists-renames';
  readonly sourceOf: (session: string) => ChangeSource | undefined;
  readonly cameFromFile: (session: string) => boolean;
}

export const LOCAL_HISTORY_LINEAGE: HistoryLineagePolicy = {
  renameEntries: 'listed',
  sourceOf: (session) => (isFolderChangeSession(session) ? 'synced_folder' : undefined),
  cameFromFile: (session) => isFolderImportSession(session) || isFolderChangeSession(session),
};

export const CLOUD_HISTORY_LINEAGE: HistoryLineagePolicy = {
  renameEntries: 'hidden-until-cloud-timeline-lists-renames',
  sourceOf: () => undefined,
  cameFromFile: () => false,
};
