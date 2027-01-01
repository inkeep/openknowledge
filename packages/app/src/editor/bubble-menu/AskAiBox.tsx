import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown } from 'lucide-react';
import { type RefObject, useRef } from 'react';
import { CommentEmojiButton, type CommentMentionInputHandle } from '@/comments/CommentMentionInput';
import { Button } from '@/components/ui/base-button';
import { ButtonGroup, ButtonGroupSeparator } from '@/components/ui/base-button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { formatShortcut } from '@/lib/keyboard-shortcuts';

function keyboardHasMovedOn(): boolean {
  const { activeElement, body } = document;
  return activeElement !== body && activeElement?.closest('[role="menu"]') === null;
}

export function AskAiBoxActions({
  inputRef,
  onAddToDraft,
}: {
  inputRef: RefObject<CommentMentionInputHandle | null>;
  onAddToDraft: () => void;
}) {
  const { t } = useLingui();
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  return (
    <div className="mx-2 flex items-center justify-between">
      <CommentEmojiButton inputRef={inputRef} />
      <ButtonGroup>
        <Button type="submit" size="sm" className="bg-clip-border" aria-keyshortcuts="Enter">
          <Trans>Send</Trans>
        </Button>
        <ButtonGroupSeparator className="bg-[color-mix(in_oklab,var(--primary)_65%,var(--primary-foreground))] data-vertical:my-0" />
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger
            ref={menuButtonRef}
            render={
              <Button
                type="button"
                size="icon-sm"
                className="bg-clip-border"
                aria-label={t`More send options`}
              />
            }
          >
            <ChevronDown aria-hidden="true" className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            finalFocus={() => (keyboardHasMovedOn() ? false : (menuButtonRef.current ?? false))}
            className="w-max min-w-56"
            portalClassName="z-[70] under-modal:z-40"
            aria-label={t`Send options`}
          >
            <DropdownMenuItem onClick={onAddToDraft} aria-keyshortcuts="Alt+Enter">
              <span className="flex flex-col">
                <Trans>Add to draft</Trans>
                <span className="text-muted-foreground text-xs">
                  <Trans>Send later from chat</Trans>
                </span>
              </span>
              <DropdownMenuShortcut aria-hidden="true">
                {formatShortcut('ask-ai-box-add-to-draft')}
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </ButtonGroup>
    </div>
  );
}
