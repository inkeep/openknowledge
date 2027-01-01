import { useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { type DragEvent, type Ref, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { clearComposerDraft, getComposerDraft } from '@/components/composer-draft-store';
import { isExternalFileDrag } from '@/components/file-tree-adapter';
import {
  type ComposerAttachmentPart,
  composerDocHasContent,
  composerDocOf,
} from '@/editor/composer-mention/composer-doc';
import {
  composerMentionExtensions,
  composerMentionSuggestionKey,
  EMPTY_MENTION_RECENCY,
  isComposerEmpty,
  type MentionPageSource,
  type MentionRecency,
  OPEN_BRAIN_PAGES,
  serializeComposerContent,
  setMentionPages,
  setMentionRecency,
} from '@/editor/composer-mention/composer-mention';
import {
  composerFirstLineText,
  composerSlashSuggestionKey,
  getSlashCommands,
  reconcileCommandNodes,
  resolveSlashTokenHint,
  type SlashCommandsSetting,
  type SlashTokenHint,
  setSlashCommands,
  slashMenuOffersLeadingCommand,
} from '@/editor/composer-mention/composer-slash-command';
import { followSentPart, SENT_PART_TAKEN_OUT } from '@/editor/sent-part';
import { collectAllFiles } from '@/lib/acp/image-attachment';
import { cn } from '@/lib/utils';

interface ComposerEditorView {
  dom: HTMLElement;
  dispatch: (tr: unknown) => void;
}

export type ComposerAttachmentDropPolicy =
  | { readonly kind: 'accept'; readonly onFiles: (files: readonly File[]) => void }
  | { readonly kind: 'refuse'; readonly reason?: string }
  | { readonly kind: 'host' };

export interface ComposerMentionInputHandle {
  focus: (when?: 'now') => void;
  refuseDrop: (reason: string) => void;
  focusEnd: () => void;
  blur: () => void;
  clear: (reason?: 'sent') => void;
  followSent: () => { takeOut: () => void; stop: () => void };
  setText: (text: string) => void;
  appendText: (text: string) => boolean;
  getDoc: () => JSONContent | null;
  setDoc: (doc: JSONContent, source?: 'restore') => boolean;
  prependDoc: (doc: JSONContent) => void;
  getContent: () => {
    instruction: string;
    mentions: string[];
    attachments: ComposerAttachmentPart[];
  };
  openMentionPicker: () => void;
  openSlashCommandPicker: () => void;
}

const LONGEST_COMMAND_NAME_SHOWN = 60;

function shownCommandName(name: string): string {
  const letters = [...name];
  return letters.length > LONGEST_COMMAND_NAME_SHOWN
    ? `${letters.slice(0, LONGEST_COMMAND_NAME_SHOWN).join('')}…`
    : name;
}

export function ComposerMentionInput({
  ref,
  ariaLabel,
  ariaDescribedBy,
  onEmptyChange,
  onContentChange,
  onMentionsChange,
  onReady,
  onSubmit,
  onEscape,
  className,
  placeholder,
  initialDoc,
  disabled = false,
  testId,
  slashCommands,
  mentionRecency,
  mentionPages = OPEN_BRAIN_PAGES,
  attachmentDrop,
}: {
  ref?: Ref<ComposerMentionInputHandle>;
  ariaLabel: string;
  ariaDescribedBy?: string;
  onEmptyChange: (isEmpty: boolean) => void;
  onContentChange?: (doc: JSONContent, change?: 'sent-part-taken-out') => void;
  onMentionsChange?: (mentions: string[]) => void;
  onReady?: () => void;
  onSubmit: () => void;
  onEscape?: () => void;
  className?: string;
  placeholder?: string;
  initialDoc?: JSONContent;
  disabled?: boolean;
  testId?: string;
  slashCommands?: SlashCommandsSetting;
  mentionRecency?: MentionRecency;
  mentionPages?: MentionPageSource;
  attachmentDrop: ComposerAttachmentDropPolicy;
}) {
  const { t } = useLingui();
  const [slashHint, setSlashHint] = useState<SlashTokenHint | null>(null);
  const [slashMenuOffers, setSlashMenuOffers] = useState(false);
  const unknownSlashCommand = slashHint?.kind === 'unknown' && !slashMenuOffers ? slashHint : null;
  const [dropRefusal, setDropRefusal] = useState<{ text: string; id: number } | null>(null);
  const dropRefusalIdRef = useRef(0);
  const refuseDrop = (reason: string) => {
    dropRefusalIdRef.current += 1;
    setDropRefusal({ text: reason, id: dropRefusalIdRef.current });
  };
  useEffect(() => {
    if (dropRefusal === null) return;
    const timer = setTimeout(() => setDropRefusal(null), 4000);
    return () => clearTimeout(timer);
  }, [dropRefusal]);

  const onEmptyChangeRef = useRef(onEmptyChange);
  const onContentChangeRef = useRef(onContentChange);
  const onMentionsChangeRef = useRef(onMentionsChange);
  const onSubmitRef = useRef(onSubmit);
  const onEscapeRef = useRef(onEscape);
  const onReadyRef = useRef(onReady);
  useEffect(() => {
    onEmptyChangeRef.current = onEmptyChange;
    onContentChangeRef.current = onContentChange;
    onMentionsChangeRef.current = onMentionsChange;
    onSubmitRef.current = onSubmit;
    onEscapeRef.current = onEscape;
    onReadyRef.current = onReady;
  });

  const editor = useEditor({
    extensions: composerMentionExtensions({ placeholder, slashCommands }),
    coreExtensionOptions: { clipboardTextSerializer: { blockSeparator: '\n' } },
    content: initialDoc ?? undefined,
    immediatelyRender: true,
    editable: !disabled,
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-label': ariaLabel,
        ...(ariaDescribedBy !== undefined ? { 'aria-describedby': ariaDescribedBy } : {}),
        'aria-multiline': 'true',
        ...(testId !== undefined ? { 'data-testid': testId } : {}),
        'data-hint': placeholder ?? '',
        class: cn('composer-prosemirror py-1 outline-none'),
      },
      handleKeyDown: (view, event) => {
        if (event.key === 'Escape') {
          const suggestionActive =
            composerMentionSuggestionKey.getState(view.state)?.active ||
            composerSlashSuggestionKey.getState(view.state)?.active;
          if (suggestionActive) return false;
          if (onEscapeRef.current !== undefined) {
            onEscapeRef.current();
            return true;
          }
          (view.dom as HTMLElement).blur();
          return true;
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !view.composing) {
          if (event.repeat) return true;
          if (view.dom.hasAttribute('aria-controls')) return false;
          onSubmitRef.current();
          return true;
        }
        return false;
      },
    },
    onTransaction: ({ editor }) => {
      setSlashMenuOffers(slashMenuOffersLeadingCommand(editor));
    },
    onUpdate: ({ editor, transaction }) => {
      onEmptyChangeRef.current(isComposerEmpty(editor));
      onContentChangeRef.current?.(
        editor.getJSON(),
        transaction.getMeta(SENT_PART_TAKEN_OUT) ? 'sent-part-taken-out' : undefined,
      );
      onMentionsChangeRef.current?.(serializeComposerContent(editor).mentions);
      setSlashHint(resolveSlashTokenHint(composerFirstLineText(editor), getSlashCommands(editor)));
    },
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const placeholderExtension = editor.extensionManager.extensions.find(
      (extension) => extension.name === 'placeholder',
    );
    if (placeholderExtension) {
      (placeholderExtension.options as { placeholder?: string }).placeholder = placeholder ?? '';
    }
    const view = (editor as unknown as { editorView?: ComposerEditorView }).editorView;
    if (!view) return;
    view.dom.setAttribute('aria-label', ariaLabel ?? '');
    view.dom.setAttribute('data-hint', placeholder ?? '');
    if (ariaDescribedBy === undefined) view.dom.removeAttribute('aria-describedby');
    else view.dom.setAttribute('aria-describedby', ariaDescribedBy);
    view.dispatch(editor.state.tr.setMeta('addToHistory', false));
  }, [editor, placeholder, ariaLabel, ariaDescribedBy]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const editable = !disabled;
    if (editor.isEditable !== editable) editor.setEditable(editable, false);
    const view = (editor as unknown as { editorView?: ComposerEditorView }).editorView;
    if (!view) return;
    if (disabled) view.dom.setAttribute('aria-disabled', 'true');
    else view.dom.removeAttribute('aria-disabled');
  }, [editor, disabled]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (setSlashCommands(editor, slashCommands ?? null)) {
      const view = (editor as unknown as { editorView?: ComposerEditorView }).editorView;
      if (view) view.dispatch(editor.state.tr.setMeta('addToHistory', false));
    }
    reconcileCommandNodes(editor);
    setSlashHint(resolveSlashTokenHint(composerFirstLineText(editor), getSlashCommands(editor)));
  }, [editor, slashCommands]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    setMentionRecency(editor, mentionRecency ?? EMPTY_MENTION_RECENCY);
  }, [editor, mentionRecency]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    setMentionPages(editor, mentionPages);
  }, [editor, mentionPages]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-once seed-integrity check; initialDoc is the one-time draft seed and must not re-trigger this effect.
  useEffect(() => {
    if (!editor) return;
    if (
      isComposerEmpty(editor) &&
      composerDocHasContent(initialDoc) &&
      getComposerDraft().doc === initialDoc
    ) {
      console.warn('composer draft was incompatible with the current schema — clearing it');
      clearComposerDraft();
    }
    onEmptyChangeRef.current(isComposerEmpty(editor));
    onMentionsChangeRef.current?.(serializeComposerContent(editor).mentions);
  }, [editor]);

  useImperativeHandle(ref, () => {
    const notifyContentMutation = (): void => {
      if (!editor) return;
      onEmptyChangeRef.current(isComposerEmpty(editor));
      onContentChangeRef.current?.(editor.getJSON());
      onMentionsChangeRef.current?.(serializeComposerContent(editor).mentions);
      setSlashHint(resolveSlashTokenHint(composerFirstLineText(editor), getSlashCommands(editor)));
    };
    return {
      focus: (when) => {
        if (when === 'now') editor?.view.focus();
        else editor?.commands.focus();
      },
      refuseDrop: (reason: string) => {
        dropRefusalIdRef.current += 1;
        setDropRefusal({ text: reason, id: dropRefusalIdRef.current });
      },
      focusEnd: () => editor?.commands.focus('end'),
      blur: () => editor?.commands.blur(),
      clear: (reason?: 'sent') =>
        editor
          ?.chain()
          .setMeta('addToHistory', reason !== 'sent')
          .clearContent(true)
          .run(),
      followSent: () => {
        const sent = followSentPart(editor);
        let accepted = false;
        return {
          takeOut: () => {
            accepted = true;
            sent.takeOut();
          },
          stop: () => {
            if (!accepted) sent.stop();
          },
        };
      },
      setText: (text: string) => {
        if (!editor) return;
        editor.commands.setContent(composerDocOf(text).content);
        notifyContentMutation();
      },
      appendText: (text: string) => {
        if (text === '') return true;
        if (!editor || editor.isDestroyed) return false;
        const inserted = isComposerEmpty(editor)
          ? editor.commands.setContent(composerDocOf(text).content)
          : editor.commands.insertContentAt(editor.state.doc.content.size, [
              { type: 'paragraph', content: [] },
              ...composerDocOf(text).content,
            ]);
        if (inserted) notifyContentMutation();
        return inserted;
      },
      getDoc: () => (editor ? editor.getJSON() : null),
      setDoc: (doc: JSONContent, source?: 'restore') => {
        if (!editor || editor.isDestroyed) return false;
        const applied = editor
          .chain()
          .setMeta('addToHistory', source !== 'restore')
          .setContent(doc)
          .run();
        if (applied) {
          reconcileCommandNodes(editor);
          notifyContentMutation();
        }
        return applied;
      },
      prependDoc: (doc: JSONContent) => {
        if (!editor || editor.isDestroyed) return;
        editor.commands.insertContentAt(0, doc.content ?? [], { updateSelection: false });
        reconcileCommandNodes(editor);
        notifyContentMutation();
      },
      getContent: () =>
        editor
          ? serializeComposerContent(editor)
          : { instruction: '', mentions: [], attachments: [] },
      openMentionPicker: () => {
        if (!editor) return;
        editor.chain().focus().insertContent('@').run();
      },
      openSlashCommandPicker: () => {
        if (!editor || !isComposerEmpty(editor) || (getSlashCommands(editor)?.length ?? 0) === 0)
          return;
        editor.chain().focus().insertContent('/').run();
      },
    };
  }, [editor]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    onReadyRef.current?.();
  }, [editor]);

  const dropPolicy = attachmentDrop;
  const dropSurfaceProps =
    dropPolicy.kind === 'host'
      ? {}
      : {
          onDragEnter: (event: DragEvent<HTMLDivElement>) => {
            if (isExternalFileDrag(event)) event.preventDefault();
          },
          onDragOver: (event: DragEvent<HTMLDivElement>) => {
            if (isExternalFileDrag(event)) {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
            }
          },
          onDrop: (event: DragEvent<HTMLDivElement>) => {
            if (!isExternalFileDrag(event)) return;
            event.preventDefault();
            event.stopPropagation();
            const files = collectAllFiles(event.dataTransfer);
            if (files.length === 0) {
              refuseDrop(t`Folders and empty files can't be attached — drop the files themselves.`);
              return;
            }
            if (dropPolicy.kind === 'accept') {
              dropPolicy.onFiles(files);
              return;
            }
            refuseDrop(dropPolicy.reason ?? t`This composer doesn't accept attachments.`);
          },
        };

  return (
    <>
      <EditorContent editor={editor} className={className} {...dropSurfaceProps} />
      {dropPolicy.kind !== 'host' ? (
        <div role="status" aria-live="polite" data-testid="composer-drop-refusal">
          {dropRefusal !== null ? (
            <p key={dropRefusal.id} className="px-2.5 py-1 text-muted-foreground text-xs">
              {dropRefusal.text}
            </p>
          ) : null}
        </div>
      ) : null}
      {slashCommands !== undefined ? (
        <p
          className={cn(
            'px-2.5 text-xs text-muted-foreground wrap-anywhere',
            unknownSlashCommand !== null && 'pb-1',
          )}
          aria-live="polite"
          aria-atomic="true"
          data-testid="composer-slash-hint"
        >
          {unknownSlashCommand === null
            ? null
            : unknownSlashCommand.agentHasCommands
              ? t`/${shownCommandName(unknownSlashCommand.name)} isn't a command this agent offers — it will be sent as plain text`
              : t`This agent doesn't offer slash commands — your message will be sent as plain text`}
        </p>
      ) : null}
    </>
  );
}
