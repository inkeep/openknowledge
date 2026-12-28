import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useId } from 'react';
import { DropdownMenuCheckboxItem } from '@/components/ui/base-dropdown-menu';
import { Switch } from '@/components/ui/base-switch';
import { formatCompactTokens } from '@/lib/acp/format-compact-tokens';
import { largerContextWindow, useModelCandidates } from '@/lib/acp/model-candidates';
import { cn } from '@/lib/utils';
import type { NewChatSettingsHandle } from './use-new-chat-settings';

type ContextWindowSizes = { normal: number; largest: number };

export function useLargerContextWindow(
  info: Pick<ThreadInfo, 'agent' | 'configOptions'>,
): ContextWindowSizes | null {
  const candidates = useModelCandidates(info.agent.id);
  const model = (info.configOptions ?? []).find((option) => option.category === 'model');
  return largerContextWindow(
    candidates,
    typeof model?.currentValue === 'string' ? model.currentValue : null,
  );
}

export function LargerContextSwitch({
  window,
  layoutWindow,
  settings,
}: {
  window: ContextWindowSizes | null;
  layoutWindow: ContextWindowSizes;
  settings: NewChatSettingsHandle;
}): ReactNode {
  const { t } = useLingui();
  const label = t`Larger context window`;
  const descriptionId = useId();
  const on = settings.resolved.contextWindow !== undefined;
  const sizes = window ?? layoutWindow;
  const largest = formatCompactTokens(sizes.largest);
  const normal = formatCompactTokens(sizes.normal);
  return (
    <DropdownMenuCheckboxItem
      checked={on}
      disabled={window === null || !settings.canChange}
      aria-label={label}
      aria-describedby={settings.blockedNoteId ?? (window === null ? undefined : descriptionId)}
      onCheckedChange={(next) => settings.setLargestContextWindow(next)}
      className="justify-between gap-4 pe-2 [&_[data-slot=dropdown-menu-checkbox-item-indicator]]:hidden"
      data-testid="agent-thread-larger-context"
    >
      <span className="min-w-0 wrap-anywhere">
        {label}
        <span
          id={descriptionId}
          className={cn('block text-muted-foreground text-xs', window === null && 'invisible')}
        >
          {t`${largest} instead of ${normal}, for new chats`}
        </span>
      </span>
      <Switch
        checked={on}
        size="sm"
        aria-hidden="true"
        tabIndex={-1}
        className="pointer-events-none"
      />
    </DropdownMenuCheckboxItem>
  );
}
