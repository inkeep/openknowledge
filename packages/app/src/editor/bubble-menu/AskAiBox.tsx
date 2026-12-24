import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  CommentEmojiButton,
  CommentMentionInput,
  type CommentMentionInputHandle,
} from '@/comments/CommentMentionInput';
import type { CommentRichDraft } from '@/comments/comment-rich-text';
import { returnKeyboardToPage } from '@/comments/return-to-page';
import { SelectionPopover } from '@/comments/SelectionPopover';
import type { SelectedSpan } from '@/comments/selected-span';
import { requestAskAiAboutSelection } from '@/components/handoff/ask-ai-selection-events';
import { Button } from '@/components/ui/base-button';
import { ButtonGroup, ButtonGroupSeparator } from '@/components/ui/base-button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { passageNoteFromDraft } from '@/lib/acp/passage-attachment';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { formatShortcut } from '@/lib/keyboard-shortcuts';
import type { SelectionSnapshot } from '../selection-context';
import { highlightAskAiPassage } from './ask-ai-passage-highlight';

const unsentQuestions = new Map<string, CommentRichDraft>();

registerBrainScopeReset(() => {
  unsentQuestions.clear();
});

export interface AskAiPassage {
  readonly span: SelectedSpan;
  readonly ranges: readonly SelectedSpan[];
  readonly snapshot: SelectionSnapshot;
}

export function AskAiBox({
  editor,
  passage,
  onClose,
}: {
  editor: Editor;
  passage: AskAiPassage;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<CommentMentionInputHandle>(null);
  const { ranges, snapshot } = passage;
  const [about] = useState(() => JSON.stringify([snapshot.documentPath, snapshot.markdown]));
  const [draft, setDraft] = useState<CommentRichDraft>(
    () => unsentQuestions.get(about) ?? { body: '', mentions: [] },
  );

  useEffect(() => highlightAskAiPassage(editor, ranges), [editor, ranges]);

  function run(submit: boolean): void {
    const note = passageNoteFromDraft(draft);
    requestAskAiAboutSelection({
      snapshot,
      ...(note === undefined ? {} : { note }),
      submit,
    });
    unsentQuestions.delete(about);
    onClose();
  }

  function returnToPage(): void {
    onClose();
    returnKeyboardToPage(editor, boxRef.current);
  }

  return (
    <SelectionPopover
      editor={editor}
      span={passage.span}
      boxRef={boxRef}
      inputRef={inputRef}
      onEscape={returnToPage}
      onPressAway={onClose}
      className="w-80"
      aria-label={t`Ask about this passage`}
      data-testid="ask-ai-box"
    >
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          run(true);
        }}
      >
        <CommentMentionInput
          inputRef={inputRef}
          value={draft.body}
          mentions={draft.mentions}
          onChange={(next) => {
            unsentQuestions.set(about, next);
            setDraft(next);
          }}
          onSubmit={() => run(true)}
          onAltEnter={() => run(false)}
          onEscape={returnToPage}
          ariaLabel={t`Ask about this passage`}
          placeholder={t`Ask about this passage`}
          focusOnMount="end"
          minHeight={64}
          variant="bare"
        />
        <div className="mx-2 flex items-center justify-between">
          <CommentEmojiButton inputRef={inputRef} />
          <ButtonGroup>
            <Button type="submit" size="sm" className="bg-clip-border" aria-keyshortcuts="Enter">
              <Trans>Send</Trans>
            </Button>
            <ButtonGroupSeparator className="bg-[color-mix(in_oklab,var(--primary)_65%,var(--primary-foreground))] data-vertical:my-0" />
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger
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
                className="w-max min-w-56"
                portalClassName="z-[70] under-modal:z-40"
                aria-label={t`Send options`}
              >
                <DropdownMenuItem onClick={() => run(false)} aria-keyshortcuts="Alt+Enter">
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
      </form>
    </SelectionPopover>
  );
}
