import type { LocalEndpointNotice } from '@inkeep/openknowledge-core/local-api';
import { plural, t } from '@lingui/core/macro';
import { toast, toastId } from '@/lib/toast';

export function showThisComputerNotice(notice: LocalEndpointNotice): void {
  switch (notice.type) {
    case 'temporary-brains-removed': {
      const { count } = notice;
      toast.show({
        id: toastId('temporary-brains-removed'),
        scope: 'window',
        tone: 'info',
        title: t`${plural(count, {
          one: 'Removed # brain whose temporary folder no longer exists.',
          other: 'Removed # brains whose temporary folders no longer exist.',
        })}`,
      });
      return;
    }
  }
}
