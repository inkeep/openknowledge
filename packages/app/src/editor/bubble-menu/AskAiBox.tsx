import { storageName } from '@inkeep/openknowledge-core/names';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { ChevronDown } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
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
import { formatShortcut } from '@/lib/keyboard-shortcuts';
import { brainStorageScope } from '@/lib/storage-scope';
import type { SelectionSnapshot } from '../selection-context';
import { highlightAskAiPassage } from './ask-ai-passage-highlight';

// precedent #project-scope-as-one-unit app-wide: keyed by brain and account, so a question waits for its brain to come back from agent setup.
const unsentQuestions = new Map<string, readonly CommentRichDraft[]>();

function questionKey({ documentPath, markdown }: SelectionSnapshot): string {
  const scope = brainStorageScope();
  const brain = scope === undefined ? undefined : storageName('ask-ai-question', scope);
  return JSON.stringify([brain, documentPath, markdown]);
}

function questionsBeside(question: CommentRichDraft, about: string): readonly CommentRichDraft[] {
  return (unsentQuestions.get(about) ?? []).filter((other) => other !== question);
}

function keepQuestions(about: string, questions: readonly CommentRichDraft[]): void {
  const written = questions.filter(({ body }) => body !== '');
  if (written.length === 0) unsentQuestions.delete(about);
  else unsentQuestions.set(about, written);
}

export interface AskAiPassage {
  readonly span: SelectedSpan;
  readonly ranges: readonly SelectedSpan[];
  readonly snapshot: SelectionSnapshot;
}

export function AskAiBox({
  editor,
  passage,
  boxRef,
  inputRef,
  onClose,
}: {
  editor: Editor;
  passage: AskAiPassage;
  boxRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<CommentMentionInputHandle | null>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { ranges, snapshot } = passage;
  const [about] = useState(() => questionKey(snapshot));
  const [draft, setDraft] = useState<CommentRichDraft>(
    () => unsentQuestions.get(about)?.[0] ?? { body: '', mentions: [] },
  );
  const newest = useRef(draft);

  useEffect(() => highlightAskAiPassage(editor, ranges), [editor, ranges]);

  function run(submit: boolean): void {
    const question = newest.current;
    const note = passageNoteFromDraft(question);
    keepQuestions(about, questionsBeside(question, about));
    requestAskAiAboutSelection({
      snapshot,
      ...(note === undefined ? {} : { note }),
      submit,
      onSettled: (outcome) => {
        const others = questionsBeside(question, about);
        keepQuestions(about, outcome === 'started' ? others : [...others, question]);
      },
    });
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
            keepQuestions(about, [next, ...questionsBeside(newest.current, about)]);
            newest.current = next;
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
