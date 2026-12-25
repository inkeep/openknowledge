import { UpdateNoticeToasts } from '@/components/UpdateNoticeToasts';
import { BackgroundProcessMessage } from './background-process-message';
import { useKeptFilesNotice } from './kept-files-notice';
import { NewBrainDialogHost } from './NewBrainDialogHost';
import { OpenFolderDialogHost } from './OpenFolderDialogHost';
import { useRecentBrainNames } from './recent-brain-names';
import { UnavailableBrainDeleteHost } from './UnavailableBrainDeleteHost';
import { WindowReporter } from './WindowReporter';

export function DesktopMainWindowParts() {
  useKeptFilesNotice();
  useRecentBrainNames();
  return (
    <>
      <WindowReporter />
      <UpdateNoticeToasts />
      <NewBrainDialogHost />
      <UnavailableBrainDeleteHost />
      <OpenFolderDialogHost />
      <BackgroundProcessMessage />
    </>
  );
}
