import {
  type AttachmentPart,
  passageNoteText,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { passageNoteParts } from '@inkeep/openknowledge-core/comments-api';
import { t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import { ChevronDown, Pencil } from 'lucide-react';
import { type ReactNode, use, useEffect, useRef, useState } from 'react';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { SentAtTime } from '@/components/acp/SentAtTime';
import { CopyButton } from '@/components/copy/CopyButton';
import { Button } from '@/components/ui/base-button';
import { ButtonGroup } from '@/components/ui/base-button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Spinner } from '@/components/ui/spinner';
import {
  ComposerMentionInput,
  type ComposerMentionInputHandle,
} from '@/editor/ComposerMentionInput';
import { composerDocOf, readComposerPromptDoc } from '@/editor/composer-mention/composer-doc';
import { useEnabledOverrides } from '@/lib/acp/enabled-agents';
import { enabledThreadAgents } from '@/lib/acp/launcher-selection';
import { asksAboutPassage, type PassageAttachment } from '@/lib/acp/passage-attachment';
import { type RegisteredAgent, useRegisteredAgents } from '@/lib/acp/registered-agents';
import { unnamedMentionMessage } from '@/lib/brain-guest';
import { lastInputWasTouch } from '@/lib/input-modality';
import { cn } from '@/lib/utils';
import { MentionRecencyContext } from './mention-recency-context';
import { PendingImageStrip } from './PendingImageStrip';

export type ResendTarget =
  | { kind: 'this-thread' }
  | { kind: 'new-thread'; agent: Pick<RegisteredAgent, 'source' | 'id' | 'name'> };

function passageQuestion(passage: PassageAttachment, action: 'edit' | 'copy'): string {
  const note = passageNoteText(passage.note);
  if (note === undefined) return '';
  return passageNoteParts(note, passage.noteMentions)
    .map((part) => {
      if (part.kind === 'text') return part.text;
      if (part.kind === 'file') return action === 'edit' ? `@${part.path}` : part.label;
      return part.displayName ?? t(unnamedMentionMessage());
    })
    .join('');
}

export function waitingQuestion({
  content,
  shownAs = content,
  attachments = [],
}: {
  content: string;
  shownAs?: string;
  attachments?: readonly AttachmentPart[];
}): string | undefined {
  if (shownAs.trim() !== '') return undefined;
  const questions = attachments.filter(asksAboutPassage);
  if (questions.length === 0) return undefined;
  return questions.map((passage) => passageQuestion(passage, 'copy')).join('\n\n');
}

export function editableMessage(
  text: string,
  attachments: readonly AttachmentPart[] = [],
): { text: string; attachments: readonly AttachmentPart[] } {
  const question = text.trim() === '' ? attachments.find(asksAboutPassage) : undefined;
  if (question === undefined) return { text, attachments };
  const { note: _note, noteMentions: _mentions, ...passage } = question;
  return {
    text: passageQuestion(question, 'edit'),
    attachments: attachments.map((part) => (part === question ? passage : part)),
  };
}

export function UserMessageActions({
  text,
  passages,
  sentAt,
  alwaysVisible = false,
  restoreFocus = false,
  onEdit,
}: {
  text: string;
  passages: readonly PassageAttachment[];
  sentAt?: number;
  alwaysVisible?: boolean;
  restoreFocus?: boolean;
  onEdit: () => void;
}): ReactNode {
  const { t } = useLingui();
  const questions = passages.filter(asksAboutPassage);
  const copyText = () =>
    [text, ...questions.map((passage) => passageQuestion(passage, 'copy'))]
      .filter((block) => block.trim() !== '')
      .join('\n\n');
  const editRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (restoreFocus) editRef.current?.focus({ preventScroll: true });
  }, [restoreFocus]);

  return (
    <div
      className={cn(
        'mt-1 flex items-center justify-end gap-1 text-muted-foreground',
        alwaysVisible
          ? null
          : 'opacity-0 transition-opacity focus-within:opacity-100 group-hover/user-message:opacity-100 has-data-copy-state:opacity-100 [@media(hover:none)]:opacity-100 any-pointer-coarse:opacity-100 motion-reduce:transition-none',
      )}
      data-testid="agent-thread-user-message-actions"
    >
      {sentAt !== undefined ? (
        <SentAtTime sentAt={sentAt} testId="agent-thread-user-message-sent-at" />
      ) : null}
      <CopyButton
        text={copyText}
        disabled={questions.length === 0 && text.trim() === ''}
        label={t`Copy message`}
      />
      <Tooltip disableHoverablePopup>
        <TooltipTrigger
          render={
            <Button
              ref={editRef}
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={t`Edit and send again`}
              onClick={onEdit}
              data-testid="agent-thread-user-message-edit"
            />
          }
        >
          <Pencil className="size-3.5" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent>{t`Edit and send again`}</TooltipContent>
      </Tooltip>
    </div>
  );
}

export interface EditDraft {
  readonly drafts: Map<string, { doc: JSONContent; attachments: readonly AttachmentPart[] }>;
  readonly key: string;
}

export function UserMessageEditor({
  initialText,
  initialAttachments,
  draft: draftSlot,
  currentAgent,
  canSendHere,
  onCancel,
  onSend,
}: {
  initialText: string;
  initialAttachments: readonly AttachmentPart[];
  draft?: EditDraft;
  currentAgent: { source: 'registry' | 'custom'; id: string; name: string; iconUrl?: string };
  canSendHere: boolean;
  onCancel: () => void;
  onSend: (
    text: string,
    target: ResendTarget,
    chips: readonly AttachmentPart[],
    shownAs?: string,
  ) => Promise<void>;
}): ReactNode {
  const { t } = useLingui();
  const mentionRecency = use(MentionRecencyContext);
  if (mentionRecency === null) throw new Error('UserMessageEditor requires MentionRecencyContext');
  const fieldRef = useRef<ComposerMentionInputHandle>(null);
  const [draftEmpty, setDraftEmpty] = useState(initialText.trim() === '');
  const [sending, setSending] = useState(false);
  const otherAgents = useOtherResendAgents(currentAgent);

  const [draft] = useState(draftSlot);

  const [saved] = useState(() => draft?.drafts.get(draft.key));
  const [initialDoc] = useState(() => saved?.doc ?? composerDocOf(initialText, initialAttachments));
  const [attachments, setAttachments] = useState(saved?.attachments ?? initialAttachments);
  const removeAttachment = (index: number) => {
    const remaining = attachments.filter((_, i) => i !== index);
    setAttachments(remaining);
    const doc = draft?.drafts.get(draft.key)?.doc ?? initialDoc;
    draft?.drafts.set(draft.key, { doc, attachments: remaining });
    if (!lastInputWasTouch()) fieldRef.current?.focus();
  };

  useEffect(() => {
    fieldRef.current?.focusEnd();
  }, []);

  const send = (target: ResendTarget): void => {
    if (sending) return;
    const rawDoc = fieldRef.current?.getDoc() ?? null;
    const content =
      rawDoc === null ? fieldRef.current?.getContent() : readComposerPromptDoc(rawDoc);
    const next = content?.instruction.trim() ?? '';
    if (next === '') return;
    setSending(true);
    const inlineParts = content?.attachments ?? [];
    const inlineByKey = new Map<string, AttachmentPart>();
    for (const part of inlineParts) {
      inlineByKey.set(`${part.kind}\0${part.path}`, part);
    }
    const consumedKeys = new Set<string>();
    const mergedChips = attachments.map((part): AttachmentPart => {
      if (part.kind !== 'project-file' && part.kind !== 'folder') return part;
      const key = `${part.kind}\0${part.path}`;
      const inline = inlineByKey.get(key);
      if (inline !== undefined) {
        consumedKeys.add(key);
        return inline;
      }
      if (part.refIndex !== undefined) {
        const { refIndex: _, ...unnumbered } = part;
        return unnumbered;
      }
      return part;
    });
    const extraInline = inlineParts.filter(
      (part) => !consumedKeys.has(`${part.kind}\0${part.path}`),
    );
    const parts = [...mergedChips, ...extraInline];
    const shownAs = content !== undefined && 'titleHint' in content ? content.titleHint : undefined;
    void onSend(next, target, parts, shownAs).finally(() => setSending(false));
  };

  const sendHere = (): void => {
    if (!canSendHere) return;
    send({ kind: 'this-thread' });
  };

  return (
    <div className="flex flex-col gap-2" data-testid="agent-thread-user-message-editor">
      {attachments.length > 0 ? (
        <fieldset disabled={sending} className="min-w-0 any-pointer-coarse:[&_button]:opacity-100">
          <PendingImageStrip
            testIdPrefix="agent-thread-user-message-edit"
            images={attachments}
            showFileNames
            uploads={[]}
            onRemove={removeAttachment}
          />
        </fieldset>
      ) : null}
      <ComposerMentionInput
        ref={fieldRef}
        initialDoc={initialDoc}
        ariaLabel={t`Edit and send again`}
        placeholder={t`Edit and send again`}
        attachmentDrop={{ kind: 'host' }}
        onEmptyChange={setDraftEmpty}
        onContentChange={(doc) => draft?.drafts.set(draft.key, { doc, attachments })}
        onSubmit={sendHere}
        onEscape={onCancel}
        className="max-h-60 overflow-y-auto text-sm"
        testId="agent-thread-user-message-edit-field"
        mentionRecency={mentionRecency}
      />
      <div className="flex items-center justify-end gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline-mono"
          onClick={onCancel}
          data-testid="agent-thread-user-message-edit-cancel"
        >
          <Trans>Cancel</Trans>
        </Button>
        <ButtonGroup>
          <Button
            type="button"
            size="sm"
            disabled={draftEmpty || !canSendHere || sending}
            aria-busy={sending}
            onClick={sendHere}
            data-testid="agent-thread-user-message-edit-send"
          >
            {sending ? (
              <>
                <Spinner className="size-3" aria-hidden="true" />
                <span>{t`Sending…`}</span>
              </>
            ) : (
              t`Send`
            )}
          </Button>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  size="sm"
                  disabled={draftEmpty || sending}
                  aria-label={t`Choose where to send this message`}
                  data-testid="agent-thread-user-message-edit-send-menu"
                />
              }
            >
              <ChevronDown className="size-3.5" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="max-h-80 w-(--anchor-width) min-w-[220px]"
              data-testid="agent-thread-user-message-send-targets"
            >
              <DropdownMenuItem
                disabled={!canSendHere}
                onClick={sendHere}
                data-testid="agent-thread-send-target-this-thread"
              >
                <span className="flex-1">
                  <Trans>Send in this chat</Trans>
                </span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuGroup aria-label={t`Send to a new chat`}>
                <DropdownMenuLabel>
                  <Trans>Send to a new chat</Trans>
                </DropdownMenuLabel>
                <DropdownMenuItem
                  onClick={() => send({ kind: 'new-thread', agent: currentAgent })}
                  data-testid="agent-thread-send-target-new-thread"
                >
                  <RegisteredAgentIcon
                    agentId={currentAgent.id}
                    iconUrl={currentAgent.iconUrl}
                    className="size-4"
                  />
                  <span className="flex-1 truncate">{currentAgent.name}</span>
                </DropdownMenuItem>
                {otherAgents.map((agent) => (
                  <DropdownMenuItem
                    key={`${agent.source}:${agent.id}`}
                    onClick={() => send({ kind: 'new-thread', agent })}
                    data-testid={`agent-thread-send-target-agent-${agent.source}:${agent.id}`}
                  >
                    <RegisteredAgentIcon
                      agentId={agent.id}
                      iconUrl={agent.iconUrl}
                      className="size-4"
                    />
                    <span className="flex-1 truncate">{agent.name}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </ButtonGroup>
        <span role="status" aria-live="polite" className="sr-only">
          {sending ? t`Sending…` : null}
        </span>
      </div>
    </div>
  );
}

function useOtherResendAgents(current: {
  source: 'registry' | 'custom';
  id: string;
}): readonly RegisteredAgent[] {
  const overrides = useEnabledOverrides();
  const registeredAgents = useRegisteredAgents();
  return enabledThreadAgents(registeredAgents, overrides).filter(
    (agent) => !(agent.source === current.source && agent.id === current.id),
  );
}
