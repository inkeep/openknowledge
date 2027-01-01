import type { CommentMention, CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { Trans, useLingui } from '@lingui/react/macro';
import Placeholder from '@tiptap/extension-placeholder';
import {
  type Editor,
  EditorContent,
  type JSONContent,
  useEditor,
  useEditorState,
} from '@tiptap/react';
import { Smile } from 'lucide-react';
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { FrimousseEmojiPicker } from '@/components/emoji-picker';
import { focusComposerInputOnCardPointer } from '@/components/focus-composer-on-card-pointer';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { StartAndEndKeys } from '@/editor/block-ux/keyboard-nav';
import { copiedMarkdownWithoutNotes } from '@/editor/clipboard/comment-scrub';
import { copiedWebLine, isBeforeFirstWord, withoutLineEnd } from '@/editor/clipboard/html-flavor';
import { copiedCommand } from '@/editor/clipboard/own-clipboard-text';
import { insertEmojiAtCaret } from '@/editor/components/EmojiInsertPopover';
import { LinkEnd } from '@/editor/extensions/link-end';
import { RedoKeys } from '@/editor/extensions/redo-keys';
import { SuggestionCompositionEnd } from '@/editor/extensions/suggestion-ime';
import { followSentPart } from '@/editor/sent-part';
import { ARRIVED_WHOLE_META } from '@/editor/suggestion-menu/suggestion-trigger';
import {
  knownMentionCandidates,
  knownMentionPeople,
  knownWorkspaceMentionIds,
  needsWorkspaceCandidates,
  useMentionPeople,
  useWorkspaceMentionIds,
} from '@/lib/data/mention-people';
import { useVoiceOverListFocus } from '@/lib/use-voice-over-list-focus';
import { cn } from '@/lib/utils';
import { commentAudience } from './comment-audience';
import {
  commentContentFromClipboardHtml,
  commentContentFromPlainText,
} from './comment-clipboard-paste';
import {
  CommentMentionMenu,
  isCommentMentionMenuOpen,
  markMentionsPlaced,
  setCommentMentionScope,
  takeMentionsPlaced,
} from './comment-mention-menu';
import {
  CommentAgentMark,
  CommentFileMark,
  CommentPersonMark,
  commentDraftFromEditor,
  commentMarkdownExtensions,
  commentMentionKey,
  contentFromCommentDraft,
} from './comment-rich-text';
import type { MentionableAgent } from './use-mentionable-agents';

const NO_AGENTS: readonly MentionableAgent[] = [];

interface MentionDraft {
  readonly body: string;
  readonly mentions: readonly CommentMention[];
}

export interface CommentMentionInputHandle {
  focus(): void;
  focusEnd(): void;
  insertEmoji(emoji: string): void;
  followSent(): () => boolean;
}

function takeKeyboard(editor: Editor): void {
  if (editor.isDestroyed || editor.view.hasFocus()) return;
  editor.view.focus();
  editor.commands.scrollIntoView();
}

function inputHandle(instance: Editor | null, focusAtOnce: boolean): CommentMentionInputHandle {
  const editor = instance?.isDestroyed ? null : instance;
  let stopFollowing = () => {};
  return {
    focus: () => {
      if (editor && focusAtOnce) takeKeyboard(editor);
      else editor?.commands.focus();
    },
    focusEnd: () => editor?.chain().focus('end').run(),
    insertEmoji: (emoji) => {
      if (editor) insertEmojiAtCaret(editor, emoji);
    },
    followSent: () => {
      stopFollowing();
      if (editor === null) return () => false;
      const sent = followSentPart(editor, () => markMentionsPlaced(editor));
      stopFollowing = sent.stop;
      return sent.takeOut;
    },
  };
}

type CommentMentionInputLayout =
  | { variant?: 'standalone' | 'bare'; actions?: never }
  | { variant: 'reply'; actions: ReactNode };

function commentMentionNames() {
  const candidates = knownMentionCandidates(knownMentionPeople(), knownWorkspaceMentionIds());
  return new Map(candidates.map(({ userId, displayName }) => [userId, displayName]));
}

function retainUneditedMentions(previous: MentionDraft, next: MentionDraft): CommentMention[] {
  const retained = next.mentions.filter((mention) => {
    const matching = previous.mentions.filter(
      (item) => commentMentionKey(item) === commentMentionKey(mention),
    );
    return (
      matching.length === 0 ||
      matching.some(
        (item) =>
          previous.body.slice(item.start, item.end) === next.body.slice(mention.start, mention.end),
      )
    );
  });
  let prefix = 0;
  while (
    prefix < previous.body.length &&
    prefix < next.body.length &&
    previous.body[prefix] === next.body[prefix]
  )
    prefix += 1;
  let suffix = 0;
  while (
    suffix < previous.body.length - prefix &&
    suffix < next.body.length - prefix &&
    previous.body[previous.body.length - suffix - 1] === next.body[next.body.length - suffix - 1]
  )
    suffix += 1;
  const oldEnd = previous.body.length - suffix;
  const delta = next.body.length - previous.body.length;
  for (const mention of previous.mentions) {
    const rebased =
      mention.end <= prefix
        ? mention
        : mention.start >= oldEnd
          ? { ...mention, start: mention.start + delta, end: mention.end + delta }
          : null;
    if (rebased && !retained.some((item) => item.start < rebased.end && item.end > rebased.start))
      retained.push(rebased);
  }
  return retained.sort((a, b) => a.start - b.start);
}

export function CommentEmojiButton({
  inputRef,
}: {
  inputRef: RefObject<CommentMentionInputHandle | null>;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const focusAfterEmoji = useRef(false);
  return (
    <Popover
      open={open}
      onOpenChange={(next, eventDetails) => {
        if (!next && eventDetails.reason === 'escape-key') focusAfterEmoji.current = true;
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={t`Emoji`}
            onPointerDown={(event) => event.preventDefault()}
          />
        }
      >
        <Smile className="size-4" />
      </PopoverTrigger>
      <PopoverContent
        className="w-auto p-0"
        positionerClassName="z-[70]"
        align="end"
        aria-label={t`Emoji picker`}
        onClick={(event) => event.stopPropagation()}
        finalFocus={() => {
          const backToComment = focusAfterEmoji.current;
          focusAfterEmoji.current = false;
          if (!backToComment) return true;
          inputRef.current?.focus();
          return false;
        }}
      >
        <FrimousseEmojiPicker
          onSelect={(emoji) => {
            focusAfterEmoji.current = true;
            inputRef.current?.insertEmoji(emoji);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

export function CommentMentionInput({
  value,
  mentions,
  onChange,
  onSubmit,
  onAltEnter,
  onEscape,
  disabled = false,
  audience = 'shared',
  agents = NO_AGENTS,
  ariaLabel,
  placeholder,
  className,
  inputRef,
  focusOnMount,
  focusAtOnce = false,
  minHeight = 36,
  variant = 'standalone',
  actions,
}: CommentMentionInputLayout & {
  value: string;
  mentions: readonly CommentMention[];
  onChange: (draft: MentionDraft) => void;
  onSubmit: () => void;
  onAltEnter?: () => void;
  onEscape?: () => void;
  disabled?: boolean;
  audience?: CommentThread['visibility'];
  agents?: readonly MentionableAgent[];
  ariaLabel: string;
  placeholder: string;
  className?: string;
  inputRef?: Ref<CommentMentionInputHandle>;
  focusOnMount?: 'start' | 'end';
  focusAtOnce?: boolean;
  minHeight?: number;
}) {
  const allowMentions = audience === 'shared';
  const onFocus = useVoiceOverListFocus();
  const latestDraft = useRef<MentionDraft>({ body: value, mentions });
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const onAltEnterRef = useRef(onAltEnter);
  const onEscapeRef = useRef(onEscape);
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const parked = useRef<{ content: JSONContent; caret: number } | null>(null);
  const people = useMentionPeople({ enabled: allowMentions });
  useWorkspaceMentionIds({ enabled: allowMentions && needsWorkspaceCandidates(people.data) });
  const portalSlotRef = useRef<HTMLDivElement | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const slot = portalSlotRef.current;
    if (!slot) return;
    const target = document.createElement('div');
    slot.appendChild(target);
    setPortalTarget(target);
    return () => target.remove();
  }, []);
  useEffect(() => {
    onChangeRef.current = onChange;
    onSubmitRef.current = onSubmit;
    onAltEnterRef.current = onAltEnter;
    onEscapeRef.current = onEscape;
  }, [onChange, onEscape, onSubmit, onAltEnter]);
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      ...commentMarkdownExtensions,
      LinkEnd,
      RedoKeys,
      StartAndEndKeys,
      Placeholder.configure({ placeholder }),
      CommentFileMark,
      CommentPersonMark,
      CommentAgentMark,
      CommentMentionMenu,
      SuggestionCompositionEnd,
    ],
    content: contentFromCommentDraft({ body: value, mentions }),
    editable: !disabled,
    onBeforeCreate: ({ editor: created }) => {
      if (parked.current) created.setOptions({ content: parked.current.content });
    },
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-label': ariaLabel,
        'aria-multiline': 'true',
        class: cn(
          'composer-prosemirror comment-mention-prosemirror w-full rounded-lg px-2.5 py-2 text-sm text-foreground outline-none',
          variant === 'reply' ? 'border-0 bg-transparent py-1.5' : 'bg-transparent',
          variant === 'bare' && 'px-3! pt-0',
          className,
          variant !== 'reply' && 'border-0 focus-visible:ring-0',
        ),
        style: `min-height: ${minHeight}px; max-height: 10rem; overflow-y: auto`,
      },
      handleKeyDown: (view, event) => {
        if (event.isComposing) return true;
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          onSubmitRef.current();
          return true;
        }
        const altEnter = onAltEnterRef.current;
        if (event.key === 'Enter' && event.altKey && altEnter !== undefined) {
          altEnter();
          return true;
        }
        if (event.key === 'Escape') {
          if (isCommentMentionMenuOpen(view.state)) return false;
          onEscapeRef.current?.();
          return true;
        }
        if (view.dom.hasAttribute('aria-controls')) return false;
        if (event.key === 'Enter' && !event.shiftKey) {
          const { $from } = view.state.selection;
          for (let depth = $from.depth; depth > 0; depth -= 1) {
            if (['codeBlock', 'listItem', 'blockquote'].includes($from.node(depth).type.name))
              return false;
          }
          onSubmitRef.current();
          return true;
        }
        return false;
      },
      handlePaste: (view, event) => {
        const paste = (content: JSONContent | JSONContent[]) =>
          editorRef.current
            ?.chain()
            .setMeta(ARRIVED_WHOLE_META, true)
            .setMeta(
              'paste',
              [content].flat().some(({ marks }) => marks),
            )
            .insertContent(content)
            .run();
        const names = allowMentions ? commentMentionNames() : null;
        const data = event.clipboardData;
        if (!data) return false;
        const html = data.getData('text/html');
        const plain =
          copiedCommand(html, data.getData('text/plain'))?.markdown ??
          copiedMarkdownWithoutNotes(data);
        const pasted =
          copiedWebLine(html, plain) && !isBeforeFirstWord(view.state.selection.$to)
            ? withoutLineEnd(plain)
            : plain;
        const rich =
          commentContentFromClipboardHtml(html, names) ??
          commentContentFromPlainText(pasted, names);
        if (rich) {
          event.preventDefault();
          if (editorRef.current) markMentionsPlaced(editorRef.current);
          paste(rich);
          return true;
        }
        event.preventDefault();
        if (/^[ \t]+$/.test(pasted)) {
          paste({ type: 'text', text: pasted });
          return true;
        }
        const pastedContent = contentFromCommentDraft({ body: pasted, mentions: [] });
        const first = pastedContent.content?.[0]?.content?.[0];
        const link = first?.marks?.find((mark) => mark.type === 'link');
        if (!editorRef.current?.state.selection.empty && first?.text === pasted.trim() && link) {
          editorRef.current
            ?.chain()
            .setLink({ href: String(link.attrs?.href) })
            .run();
        } else {
          const blocks = pastedContent.content ?? [];
          if (blocks.length === 1 && blocks[0].type === 'paragraph') {
            const inline = [...(blocks[0].content ?? [])];
            if (!pasted.includes('\n')) {
              const visible = inline.map((node) => node.text ?? '').join('');
              const leading = (pasted.match(/^[ \t]*/) ?? [''])[0];
              const trailing = (pasted.match(/[ \t]*$/) ?? [''])[0];
              const before = leading.slice((visible.match(/^[ \t]*/) ?? [''])[0].length);
              const after = trailing.slice((visible.match(/[ \t]*$/) ?? [''])[0].length);
              if (before) inline.unshift({ type: 'text', text: before });
              if (after) inline.push({ type: 'text', text: after });
            }
            paste(inline);
          } else paste(blocks);
        }
        return true;
      },
    },
    onUpdate: ({ editor: updated }) => {
      const next = commentDraftFromEditor(updated);
      const previous = latestDraft.current;
      const rebased = takeMentionsPlaced(updated)
        ? next.mentions
        : retainUneditedMentions(previous, next);
      if (
        next.body === previous.body &&
        JSON.stringify(rebased) === JSON.stringify(previous.mentions)
      )
        return;
      if (JSON.stringify(next.mentions) !== JSON.stringify(rebased)) {
        const position = updated.state.selection.from;
        updated.commands.setContent(contentFromCommentDraft({ ...next, mentions: rebased }), {
          emitUpdate: false,
        });
        updated.commands.setTextSelection(Math.min(position, updated.state.doc.content.size));
      }
      latestDraft.current = { body: next.body, mentions: rebased };
      onChangeRef.current(latestDraft.current);
    },
  });
  useEffect(() => {
    editorRef.current = editor?.isDestroyed ? null : editor;
  }, [editor]);

  useImperativeHandle(inputRef, () => inputHandle(editor, focusAtOnce), [editor, focusAtOnce]);

  useEffect(() => {
    if (editor && !editor.isDestroyed) setCommentMentionScope(editor, { audience, agents });
  }, [agents, audience, editor]);

  const mentioning = useEditorState({
    editor,
    selector: ({ editor: current }) => current !== null && isCommentMentionMenuOpen(current.state),
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const incoming = { body: value, mentions };
    if (JSON.stringify(incoming) === JSON.stringify(latestDraft.current)) return;
    if (value !== '' && editor.view.composing) return;
    latestDraft.current = incoming;
    editor
      .chain()
      .setMeta('addToHistory', false)
      .setContent(contentFromCommentDraft(incoming), { emitUpdate: false })
      .run();
  }, [editor, mentions, value]);

  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.setEditable(!disabled);
  }, [disabled, editor]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const caret = parked.current?.caret ?? focusOnMount;
    if (caret !== undefined && focusAtOnce) {
      editor.commands.setTextSelection(
        caret === 'end' ? editor.state.doc.content.size : caret === 'start' ? 0 : caret,
      );
      takeKeyboard(editor);
    } else if (focusOnMount) editor.commands.focus(caret);
    return () => {
      parked.current = { content: editor.getJSON(), caret: editor.state.selection.head };
    };
  }, [editor, focusAtOnce, focusOnMount]);

  const field = (
    <>
      <div ref={portalSlotRef} className="min-w-0" />
      {portalTarget &&
        createPortal(
          <EditorContent editor={editor} onFocus={focusOnMount && onFocus} />,
          portalTarget,
        )}
      {variant === 'reply' && (
        <div className="flex items-center justify-end gap-0.5 px-1 pb-1">{actions}</div>
      )}
    </>
  );

  return (
    <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- pointer clicks only delegate focus to the comment's editable; keyboard users focus it directly with Tab.
      data-comment-composer=""
      onMouseDown={(event) =>
        focusComposerInputOnCardPointer(event, { current: inputHandle(editor, focusAtOnce) })
      }
      className={cn(
        'relative min-w-0',
        variant === 'reply' &&
          'flex flex-col rounded-lg border border-input bg-transparent transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 dark:bg-input/30',
      )}
    >
      {variant !== 'standalone' ? (
        field
      ) : (
        <div className="rounded-md border border-input bg-transparent focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/50">
          {field}
        </div>
      )}
      {audience === 'private' && mentioning && commentAudience().canChoose && (
        <p
          role="status"
          className={cn(
            'mt-1 text-xs text-muted-foreground',
            variant === 'reply' && 'px-2.5 pb-2',
            variant === 'bare' && 'px-3',
          )}
        >
          <Trans>
            Only you can see this comment. People can only be mentioned in comments visible to
            Everyone.
          </Trans>
        </p>
      )}
    </div>
  );
}
