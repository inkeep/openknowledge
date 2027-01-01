import type { LocalEndpointNotice } from '@inkeep/openknowledge-core/local-api';
import { plural, t } from '@lingui/core/macro';
import { waitingPagesNotice } from '@/cloud-web/desktop-window/waiting-pages-notice';
import { toast, toastId } from '@/lib/toast';

export function showThisComputerNotice(notice: LocalEndpointNotice): void {
  switch (notice.type) {
    case 'temporary-brains-removed': {
      const { count } = notice;
      const pages = waitingPagesNotice(notice);
      toast.show({
        id: pages === undefined ? toastId('temporary-brains-removed') : undefined,
        scope: 'window',
        tone: notice.uncheckedPages ? 'warning' : 'info',
        title: t`${plural(count, {
          one: 'Removed # brain whose temporary folder no longer exists.',
          other: 'Removed # brains whose temporary folders no longer exist.',
        })}`,
        ...pages,
      });
      return;
    }
  }
}
