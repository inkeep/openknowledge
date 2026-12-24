import { useEffect, useState } from 'react';
import { AGENT_CHOICES_WAIT_MS } from '@/lib/acp/agent-choices-wait';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';
import { settingDefault } from '@/settings/root/setting-names';
import { heldSettingEntry } from '@/settings/root/setting-reader';
import { useSetting, useSettingValue } from '@/settings/root/use-setting';

export type EnabledOverrides = Readonly<Record<string, boolean>>;

export function inAppEnabledKey(source: string, id: string): string {
  return `in-app:${source}:${id}`;
}

export function terminalEnabledKey(cli: string): string {
  return `terminal:${cli}`;
}

export function desktopEnabledKey(targetId: string): string {
  return `desktop:${targetId}`;
}

export function resolveEnabled(override: boolean | undefined, fallback: boolean): boolean {
  return override ?? fallback;
}

export function getEnabledOverrides(): EnabledOverrides {
  return heldSettingEntry('agents.inMenus', null)?.value ?? settingDefault('agents.inMenus');
}

export function useEnabledOverrides(): EnabledOverrides {
  return useSettingValue('agents.inMenus');
}

function warnChoicesUnread(): void {
  console.warn('[agent-threads] new chats count every agent as on; agent choices unread');
}

export function enabledOverridesOnTheirWay(): boolean {
  const read = queryClient.getQueryState(DEVICE_SETTINGS_KEY);
  return read !== undefined && read.data === undefined && read.fetchStatus === 'fetching';
}

export function enabledOverridesRead(): Promise<undefined> | undefined {
  if (!enabledOverridesOnTheirWay()) return undefined;
  return new Promise((resolve) => {
    const settle = () => {
      stopWatching();
      clearTimeout(bound);
      if (queryClient.getQueryData(DEVICE_SETTINGS_KEY) === undefined) warnChoicesUnread();
      resolve(undefined);
    };
    const bound = setTimeout(settle, AGENT_CHOICES_WAIT_MS);
    const stopWatching = queryClient.getQueryCache().subscribe(() => {
      if (!enabledOverridesOnTheirWay()) settle();
    });
  });
}

export function useEnabledOverridesSettled(): boolean {
  const { state } = useSetting('agents.inMenus');
  const [waitedOut, setWaitedOut] = useState(false);
  useEffect(() => {
    if (state === 'refused') warnChoicesUnread();
    if (state !== 'loading') return;
    const bound = setTimeout(() => {
      warnChoicesUnread();
      setWaitedOut(true);
    }, AGENT_CHOICES_WAIT_MS);
    return () => clearTimeout(bound);
  }, [state]);
  return state !== 'loading' || waitedOut;
}
