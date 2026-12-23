import type { OkDesktopBridge, OkUpdateCheckNowOptions } from '@/lib/desktop-bridge-types';
import { createHostCount } from '@/lib/host-count';

// precedent #project-scope-as-one-unit app-wide: counts mounted update-notice toasters, so a check in a window with none, such as a note window, is answered in a dialog.
export const updateNoticeToastHosts = createHostCount<null>();

// precedent #project-scope-as-one-unit app-wide: the update check this window asked for is of the app, not of the open project.
let answerOwed = false;

export async function checkForUpdates(
  bridge: Pick<OkDesktopBridge, 'update'>,
  {
    from,
    report = updateNoticeToastHosts.hosted(null) ? 'page' : undefined,
  }: OkUpdateCheckNowOptions,
): Promise<void> {
  if (report === undefined) return bridge.update.checkNow({ from });
  answerOwed = true;
  try {
    await bridge.update.checkNow({ from, report });
  } catch (err) {
    answerOwed = false;
    throw err;
  }
}

export function updateCheckAnswerOwed(): boolean {
  return answerOwed;
}

export function updateCheckAnswered(): void {
  answerOwed = false;
}
