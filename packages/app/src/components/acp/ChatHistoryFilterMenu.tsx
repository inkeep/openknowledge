import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { ListFilter } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  CHAT_ACTIVITIES,
  type ChatActivity,
  type ChatScope,
  chooseChatActivity,
  chooseChatScope,
  DEFAULT_CHAT_ACTIVITY,
  DEFAULT_CHAT_SCOPE,
} from '@/lib/acp/chat-history-filter';

const SCOPE_LABELS: Record<ChatScope, MessageDescriptor> = {
  brain: msg`This brain`,
  workspace: msg`This workspace`,
  all: msg({ message: 'All', context: 'chat history filter' }),
};

const ACTIVITY_LABELS: Record<ChatActivity, MessageDescriptor> = {
  active: msg({ message: 'Active', context: 'chat history filter' }),
  all: msg({ message: 'All', context: 'chat history filter' }),
};

export function ChatHistoryFilterMenu({
  scope,
  scopes,
  activity,
}: {
  readonly scope: ChatScope;
  readonly scopes: readonly ChatScope[];
  readonly activity: ChatActivity;
}): ReactNode {
  const { t } = useLingui();
  const changed =
    activity !== DEFAULT_CHAT_ACTIVITY || (scopes.length > 0 && scope !== DEFAULT_CHAT_SCOPE);
  return (
    <DropdownMenu>
      <Tooltip disableHoverablePopup>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="relative shrink-0 text-muted-foreground hover:text-foreground"
                  aria-label={changed ? t`Filter chats, filter on` : t`Filter chats`}
                  data-testid="agent-thread-history-filter"
                />
              }
            />
          }
        >
          <ListFilter aria-hidden="true" />
          {changed ? (
            <span
              aria-hidden="true"
              className="absolute end-1 top-1 size-1.5 rounded-full bg-primary"
            />
          ) : null}
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8}>
          {t`Filter chats`}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-44">
        {scopes.length === 0 ? null : (
          <>
            <DropdownMenuRadioGroup value={scope} onValueChange={chooseChatScope}>
              <DropdownMenuLabel>{t`Chats from`}</DropdownMenuLabel>
              {scopes.map((value) => (
                <DropdownMenuRadioItem key={value} value={value}>
                  {t(SCOPE_LABELS[value])}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuRadioGroup value={activity} onValueChange={chooseChatActivity}>
          <DropdownMenuLabel>{t`Activity`}</DropdownMenuLabel>
          {CHAT_ACTIVITIES.map((value) => (
            <DropdownMenuRadioItem key={value} value={value}>
              {t(ACTIVITY_LABELS[value])}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
