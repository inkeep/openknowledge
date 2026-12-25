import {
  forgetAgent,
  forgetConfigOption,
  forgetMode,
  type NewChatConfigValue,
  type NewChatSettingsDocument,
  rememberConfigOption,
  rememberLargestContextWindow,
  rememberMode,
  rememberModel,
  resolveNewChatSettings,
} from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type {
  SessionConfigOption,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { useLingui } from '@lingui/react/macro';
import { useEffect, useId, useRef } from 'react';
import { forgetChatValues, noteSavedChoices } from '@/lib/acp/agent-chat-values';
import { withoutAgentDefaults } from '@/lib/acp/config-value-hints';
import { cachedModelCandidates, largerContextWindow } from '@/lib/acp/model-candidates';
import type { SettingsWriteError } from '@/lib/data/settings-write';
import { toast } from '@/lib/toast';
import { settingFileReason, settingFileRepairMessage } from '@/settings/kit/unusable-setting-note';
import { useSetting } from '@/settings/root/use-setting';

export type NewChatSettingsHandle = ReturnType<typeof useNewChatSettings>;

export function useNewChatSettings(info: Pick<ThreadInfo, 'agent' | 'archived'>) {
  const { t } = useLingui();
  const setting = t`What new chats start with`;
  const saved = useSetting('agents.newChats', { setting, completionNotice: 'feature' });
  const blockedNoteId = useId();
  const latest = useRef(saved);
  const latestValue = useRef<NewChatSettingsDocument>(saved.value);
  useEffect(() => {
    latest.current = saved;
  });
  useEffect(() => {
    latestValue.current = saved.value;
  }, [saved.value]);
  const agentId = info.agent.id;
  const agentName = info.agent.name;
  const archived = info.archived === true;
  const stored = resolveNewChatSettings([saved.value], agentId);
  const answeredValue = saved.answeredEntry?.value;
  useEffect(() => {
    if (answeredValue === undefined) return;
    const answered = resolveNewChatSettings([answeredValue], agentId);
    noteSavedChoices(agentId, {
      configOptions: Object.keys(answered.configOptions),
      mode: answered.mode !== undefined,
    });
  }, [agentId, answeredValue]);

  const notSaved = (error: SettingsWriteError): void => {
    if (error.failure.kind === 'superseded') return;
    const refusal = classifyPublicApiError(error.cause);
    const refusedAt = refusal.cause === 'SETTINGS_UNREADABLE' ? refusal.data.location : undefined;
    const reason =
      refusedAt === undefined
        ? settingFileReason(latest.current)
        : settingFileRepairMessage(refusedAt);
    const problem = reason && t(reason);
    toast.show({
      title: error.failure.kind === 'unanswered' ? t`There was a problem` : t`Not saved`,
      description: problem === undefined ? setting : t`${setting}: ${problem}`,
      tone: 'error',
    });
  };
  const save = (
    change: (document: NewChatSettingsDocument) => NewChatSettingsDocument,
    onSaved?: () => void,
  ): void => {
    const next = change(latestValue.current);
    latestValue.current = next;
    latest.current.set(
      next,
      onSaved === undefined ? { onFailed: notSaved } : { onSaved, onFailed: notSaved },
    );
  };
  const pickedModel = (modelId: string | null) => {
    if (modelId === null) return null;
    const candidates = cachedModelCandidates(agentId);
    return {
      id: modelId,
      hasLargerWindow:
        candidates === undefined || largerContextWindow(candidates, modelId) !== null,
    };
  };
  const rememberOnceApplied = (
    applied: Promise<boolean>,
    change: (document: NewChatSettingsDocument) => NewChatSettingsDocument,
  ): void => {
    if (archived) return;
    void applied.then((answer) => {
      if (!answer || latest.current.state === 'not-served') return;
      save(change, () =>
        toast.show({
          title: t`New ${agentName} chats will start with this too.`,
          tone: 'success',
        }),
      );
    });
  };

  return {
    canChange: saved.canChange,
    answeredEntry: saved.answeredEntry,
    unreadable: saved.unreadable,
    blockedNoteId: settingFileReason(saved) === undefined ? undefined : blockedNoteId,
    resolved: { ...stored, configOptions: withoutAgentDefaults(agentId, stored.configOptions) },
    pickedOption(
      option: SessionConfigOption,
      value: NewChatConfigValue,
      applied: Promise<boolean>,
    ): void {
      rememberOnceApplied(applied, (document) =>
        option.category === 'model' && typeof value === 'string'
          ? rememberModel(document, agentId, option.id, pickedModel(value))
          : rememberConfigOption(document, agentId, option.id, value),
      );
    },
    pickedMode(modeId: string, applied: Promise<boolean>): void {
      rememberOnceApplied(applied, (document) => rememberMode(document, agentId, modeId));
    },
    setLargestContextWindow(on: boolean): void {
      save((document) => rememberLargestContextWindow(document, agentId, on));
    },
    setOption(optionId: string, value: NewChatConfigValue): void {
      save((document) => rememberConfigOption(document, agentId, optionId, value));
    },
    setModel(optionId: string, modelId: string | null): void {
      if (modelId === null) forgetChatValues(agentId, { configOptions: [optionId] });
      save((document) => rememberModel(document, agentId, optionId, pickedModel(modelId)));
    },
    setMode(modeId: string): void {
      save((document) => rememberMode(document, agentId, modeId));
    },
    clearOption(optionId: string): void {
      forgetChatValues(agentId, { configOptions: [optionId] });
      save((document) => forgetConfigOption(document, agentId, optionId));
    },
    clearMode(): void {
      forgetChatValues(agentId, { mode: true });
      save((document) => forgetMode(document, agentId));
    },
    reset(): void {
      forgetChatValues(agentId, 'all');
      save((document) => forgetAgent(document, agentId));
    },
  };
}
