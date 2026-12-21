import { getCloudBrain } from '@/lib/brain-capabilities';
import { cloudFolderBridgeAvailable, useReadableCloudFolderState } from '@/lib/cloud-folder-state';
import { folderLinkOfCloud } from '@/lib/folder-link';
import { isNoteWindow } from '@/lib/note-window-mode';
import { useFirstFolderSyncRecorder } from '@/lib/use-first-folder-sync';

export function CloudFolderFirstSyncRecorder() {
  const brainUrl = getCloudBrain()?.projectUrl ?? null;
  if (brainUrl === null || isNoteWindow() || !cloudFolderBridgeAvailable()) return null;
  return <FirstSyncRecorder key={brainUrl} projectUrl={brainUrl} />;
}

function FirstSyncRecorder({ projectUrl }: { readonly projectUrl: string }) {
  const state = useReadableCloudFolderState(projectUrl);
  const link = state == null ? null : folderLinkOfCloud(state);
  useFirstFolderSyncRecorder(state, link === null || link.folder === null ? null : link.status);
  return null;
}
