import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { i18n } from '@lingui/core';
import { t } from '@lingui/core/macro';
import type { SettingsWriteError } from '@/lib/data/settings-write';
import { failureTitle } from '@/lib/data/settings-write-notice';
import { type Notice, toast } from '@/lib/toast';
import { settingFileReason, settingFileRepairMessage } from './unusable-setting-note';

export function showSettingNotSaved(
  setting: string,
  read: Parameters<typeof settingFileReason>[0],
  error: SettingsWriteError,
  lifetime?: Notice['lifetime'],
): void {
  if (error.failure.kind === 'superseded') return;
  const refusal = classifyPublicApiError(error.cause);
  const refusedAt = refusal.cause === 'SETTINGS_UNREADABLE' ? refusal.data.location : undefined;
  const reason =
    refusedAt === undefined ? settingFileReason(read) : settingFileRepairMessage(refusedAt);
  const problem = reason && i18n._(reason);
  toast.show({
    title: failureTitle(error.failure),
    description: problem === undefined ? setting : t`${setting}: ${problem}`,
    tone: 'error',
    lifetime,
  });
}
