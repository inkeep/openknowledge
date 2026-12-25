import { useLingui } from '@lingui/react/macro';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { dismissedFiles, withoutDismissed } from '@/lib/cloud-folder-attention';
import { useDismissedCloudFolderIncidents } from '@/lib/cloud-folder-dismissals';
import { cloudFolderBridgeAvailable, useReadableCloudFolderState } from '@/lib/cloud-folder-state';
import { folderLinkOfCloud } from '@/lib/folder-link';
import { isNoteWindow } from '@/lib/note-window-mode';
import { useFirstFolderSyncNews, useFirstFolderSyncRecorder } from '@/lib/use-first-folder-sync';

export function CloudFolderFirstSyncRecorder() {
  const brainUrl = getCloudBrain()?.projectUrl ?? null;
  if (brainUrl === null || isNoteWindow() || !cloudFolderBridgeAvailable()) return null;
  return <FirstSyncRecorder key={brainUrl} projectUrl={brainUrl} />;
}

function FirstSyncRecorder({ projectUrl }: { readonly projectUrl: string }) {
  const reported = useReadableCloudFolderState(projectUrl);
  const reportedLink = reported == null ? null : folderLinkOfCloud(reported);
  useFirstFolderSyncRecorder(
    reported,
    reportedLink === null || reportedLink.folder === null ? null : reportedLink.status,
  );
  const dismissed = useDismissedCloudFolderIncidents(projectUrl);
  const state = reported == null ? reported : withoutDismissed(reported, dismissed);
  const link = state == null ? null : folderLinkOfCloud(state, dismissedFiles(reported, dismissed));
  const label = useFirstFolderSyncNews(
    state,
    link === null || link.folder === null ? null : link.status,
  );
  const { t } = useLingui();
  return (
    <p className="sr-only" role="status" data-testid="first-sync-announcement">
      {label === null ? '' : t`Folder sync: ${label}`}
    </p>
  );
}
