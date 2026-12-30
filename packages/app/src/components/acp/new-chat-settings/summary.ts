import {
  claudeModelName,
  configValueName,
  type ResolvedNewChatSettings,
  type StaleNewChatSetting,
  sessionModeName,
} from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';

export type NamedChatSettings = Pick<ThreadInfo, 'configOptions'> & {
  readonly modes?: Pick<NonNullable<ThreadInfo['modes']>, 'availableModes'> | null;
};

function modeName(info: NamedChatSettings, modeId: string): string {
  return sessionModeName(info.modes, info.configOptions, modeId) ?? modeId;
}

export function newChatSummaryParts(
  resolved: ResolvedNewChatSettings,
  info: NamedChatSettings & Pick<ThreadInfo, 'agent'>,
  largestWindow: string | null,
): string[] {
  const parts = Object.entries(resolved.configOptions).map(([optionId, value]) => {
    const option = (info.configOptions ?? []).find((o) => o.id === optionId);
    if (typeof value === 'boolean') {
      const name = option?.name ?? optionId;
      return value ? name : t`${name} off`;
    }
    const listed = option && configValueName(option, value);
    return listed ?? claudeModelName(info.agent, value) ?? value;
  });
  if (resolved.mode !== undefined) parts.push(modeName(info, resolved.mode));
  if (resolved.contextWindow !== undefined)
    parts.push(
      largestWindow === null ? t`the largest context window` : t`${largestWindow} context`,
    );
  return parts;
}

export function staleSentence(
  info: NamedChatSettings & Pick<ThreadInfo, 'agent'>,
  item: StaleNewChatSetting,
): string {
  const agentName = info.agent.name;
  switch (item.kind) {
    case 'config-option': {
      const saved =
        typeof item.saved === 'boolean'
          ? item.saved
            ? t`on`
            : t`off`
          : (claudeModelName(info.agent, item.saved) ?? item.saved);
      if (item.optionName === undefined)
        return t`${agentName} on this computer has no ${item.optionId} setting, so this chat uses its default for it.`;
      const option = (info.configOptions ?? []).find((o) => o.id === item.optionId);
      const listed =
        typeof item.saved === 'boolean' ? saved : option && configValueName(option, item.saved);
      if (listed !== undefined)
        return item.nowUsing === undefined
          ? t`${agentName} on this computer couldn't use ${listed} for ${item.optionName}, so this chat uses its default.`
          : t`${agentName} on this computer couldn't use ${listed} for ${item.optionName}, so this chat started on ${item.nowUsing}.`;
      if (item.nowUsing === undefined)
        return t`${agentName} on this computer doesn't offer ${saved} for ${item.optionName}, so this chat uses its default.`;
      return t`${agentName} on this computer doesn't offer ${saved} for ${item.optionName}, so this chat started on ${item.nowUsing}.`;
    }
    case 'mode':
      return item.nowUsing === undefined
        ? t`${agentName} on this computer couldn't start in the ${modeName(info, item.saved)} mode, so this chat uses its default mode.`
        : t`${agentName} on this computer couldn't start in the ${modeName(info, item.saved)} mode, so this chat started in ${item.nowUsing}.`;
    case 'context-window':
      return t`${agentName} on this computer couldn't start with a larger context window, so this chat uses its normal one.`;
    default:
      return item satisfies never;
  }
}
