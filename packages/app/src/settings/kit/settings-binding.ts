import type { SettingsScope } from '@/lib/data/settings-keys';
import type { SettingsWrite, SettingsWriteHost } from '@/lib/data/settings-write';

export interface SettingsBinding<TScope extends SettingsScope, TIntent, TAnswer, TRead> {
  readonly host: SettingsWriteHost;
  readonly write: SettingsWrite<TScope, TIntent, TAnswer, TRead>;
  readonly scope: TScope;
}
