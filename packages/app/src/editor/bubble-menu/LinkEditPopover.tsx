import { Toolbar } from '@base-ui/react/toolbar';
import { Trans, useLingui } from '@lingui/react/macro';
import { type Editor, useEditorState } from '@tiptap/react';
import { ArrowUpRight, CornerDownLeft, Link, Trash2 } from 'lucide-react';
import {
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { usePageList } from '@/components/PageListContext';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { formatShortcut, matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { detectClipboardPrefillUrl } from '../clipboard/lone-url';
import { setPendingLinkEdit } from '../extensions/link-edit-autoopen';
import { cutsHtmlTag } from '../html-attribute-link';
import { getInteractionLayer } from '../interaction-layer-host';
import { buildCurrentRelativeMarkdownHref, openLinkInNewTab } from '../internal-link-helpers';
import { type LinkPathSuggestion, LinkPathSuggestionInput } from '../link-path-suggestions';
import { inferTypedLinkHref } from '../typed-link';
import { assertNeverAddLinkAction, resolveAddLinkShortcutAction } from './bubble-menu-state';

type ClipboardPrefill = { href: string };
type LinkInputDraft = string | ClipboardPrefill;

function initialLinkInputUrl(editor: Editor): string {
  return editor.state.selection.empty && editor.isActive('link')
    ? (editor.getAttributes('link').href ?? '')
    : '';
}

async function prefillUrlFromClipboard(
  setDraft: Dispatch<SetStateAction<LinkInputDraft>>,
): Promise<void> {
  if (!window.okDesktop) {
    const permission = await navigator.permissions
      ?.query({ name: 'clipboard-read' as PermissionName })
      .catch(() => null);
    if (permission?.state !== 'granted') return;
  }
  let text: string;
  try {
    text = await navigator.clipboard.readText();
  } catch (error) {
    if (!(error instanceof DOMException)) {
      console.warn('[link-popover] clipboard pre-fill read failed unexpectedly', error);
    }
    return;
  }
  const href = detectClipboardPrefillUrl(text);
  if (href === null) return;
  setDraft((prev) => (prev === '' ? { href } : prev));
}

function openLinkInput(
  editor: Editor,
  setDraft: Dispatch<SetStateAction<LinkInputDraft>>,
  setShowInput: Dispatch<SetStateAction<boolean>>,
): void {
  const initial = initialLinkInputUrl(editor);
  setDraft(initial);
  setShowInput(true);
  if (initial === '') {
    void prefillUrlFromClipboard(setDraft);
  }
}

function keepArrowsInLinkForm(event: ReactKeyboardEvent): void {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') event.stopPropagation();
}

export function LinkEditPopover({
  editor,
  shortcutEnabled = false,
}: {
  editor: Editor;
  shortcutEnabled?: boolean;
}) {
  const { t } = useLingui();
  const [showInput, setShowInput] = useState(false);
  const [draft, setDraft] = useState<LinkInputDraft>('');
  const url = typeof draft === 'string' ? draft : draft.href;
  const inputRef = useRef<HTMLInputElement>(null);
  const selectedPrefill = useRef<ClipboardPrefill | null>(null);
  const listing = usePageList();
  const { folderPaths, loading, pages } = listing;

  const cutsTag = useEditorState({
    editor,
    selector: ({ editor }) => cutsHtmlTag(editor.state.selection),
  });
  const isLinkActive = editor.state.selection.empty && editor.isActive('link');
  const currentUrl = editor.getAttributes('link').href ?? '';

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!shortcutEnabled) return;
      if (!matchesKeyboardShortcut(event, 'add-link')) return;
      const liveView = (editor as unknown as { editorView?: { hasFocus(): boolean } | null })
        .editorView;
      if (!liveView?.hasFocus()) return;
      const action = resolveAddLinkShortcutAction(editor);
      if (action === null) return;

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      switch (action.kind) {
        case 'open-popover':
          openLinkInput(editor, setDraft, setShowInput);
          return;
        case 'edit-link': {
          const { markId } = action;
          setPendingLinkEdit(markId);
          requestAnimationFrame(() => {
            getInteractionLayer(editor).setActiveNode(markId);
          });
          return;
        }
        default:
          assertNeverAddLinkAction(action);
      }
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [shortcutEnabled, editor]);

  useEffect(() => {
    function onSelectionUpdate() {
      if (editor.state.selection.empty) {
        setShowInput(false);
      }
    }
    const onEditorFocus = () => setShowInput(false);
    editor.on('selectionUpdate', onSelectionUpdate);
    editor.on('focus', onEditorFocus);
    return () => {
      editor.off('selectionUpdate', onSelectionUpdate);
      editor.off('focus', onEditorFocus);
    };
  }, [editor]);

  useEffect(() => {
    if (!showInput) return;
    let cancelled = false;
    let frameId = 0;
    const focusInput = (attempts: number): void => {
      if (cancelled) return;
      const el = inputRef.current;
      if (el) {
        el.focus();
        if (document.activeElement === el) return;
      }
      if (attempts < 60) {
        frameId = requestAnimationFrame(() => focusInput(attempts + 1));
      } else {
        console.warn('[link-popover] URL input never became focusable');
      }
    };
    frameId = requestAnimationFrame(() => focusInput(0));
    return () => {
      cancelled = true;
      cancelAnimationFrame(frameId);
    };
  }, [showInput]);

  useLayoutEffect(() => {
    if (typeof draft === 'string' || selectedPrefill.current === draft) return;
    const input = inputRef.current;
    if (!input) return;
    selectedPrefill.current = draft;
    input.select();
  }, [draft]);

  function applyLink() {
    const target = url.trim();
    if (target) {
      const href =
        isLinkActive && target === currentUrl
          ? target
          : (inferTypedLinkHref(target, listing, 'path') ?? target);
      editor.chain().focus().setLink({ href }).run();
    } else if (isLinkActive) {
      editor.chain().focus().unsetLink().run();
    } else {
      editor.commands.focus();
    }
    setShowInput(false);
  }

  function removeLink() {
    editor.chain().focus().unsetLink().run();
    setShowInput(false);
  }

  function handlePathSuggestionSelect(suggestion: LinkPathSuggestion) {
    setDraft(buildCurrentRelativeMarkdownHref(suggestion.path, null));
  }

  function handleKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyLink();
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setShowInput(false);
      editor.chain().focus().run();
    }
  }

  if (showInput) {
    return (
      <Toolbar.Group
        className="flex items-center gap-0.5 max-sm:order-last max-sm:basis-full"
        onKeyDown={keepArrowsInLinkForm}
      >
        <div className="flex items-center gap-1.5 rounded-md border max-sm:flex-1 max-sm:*:first:flex-1 bg-background px-2 py-1 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
          <LinkPathSuggestionInput
            ref={inputRef}
            openOnFocus
            listClassName="w-120"
            placeholder={t`Paste link`}
            value={url}
            pages={pages}
            folderPaths={folderPaths}
            loading={loading}
            onValueChange={setDraft}
            onSuggestionSelect={handlePathSuggestionSelect}
            onKeyDown={handleKeyDown}
            aria-label={t`Link URL`}
            className="h-5 w-44 rounded-none max-sm:w-full border-none bg-transparent px-0 py-0 text-sm placeholder:text-muted-foreground focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent"
          />
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t`Apply link`}
            onClick={() => {
              applyLink();
            }}
          >
            <CornerDownLeft className="size-3.5 shrink-0 text-muted-foreground" />
          </Button>
        </div>
        {isLinkActive && (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t`Open link in a new tab or window`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => openLinkInNewTab(currentUrl)}
                  />
                }
              >
                <ArrowUpRight className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={8}>
                <Trans>Open link in a new tab or window</Trans>
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t`Remove link`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={removeLink}
                  />
                }
              >
                <Trash2 className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={8}>
                <Trans>Remove link</Trans>
              </TooltipContent>
            </Tooltip>
          </>
        )}
      </Toolbar.Group>
    );
  }

  if (cutsTag) return null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Toolbar.Button
            render={<Button variant="ghost" size="icon-xs" />}
            aria-label={t`Insert link`}
            className={isLinkActive ? 'bg-accent text-primary' : 'text-accent-foreground'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => openLinkInput(editor, setDraft, setShowInput)}
          />
        }
      >
        <Link className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={8}>
        <Trans>Link</Trans>
        <Kbd>{formatShortcut('add-link')}</Kbd>
      </TooltipContent>
    </Tooltip>
  );
}
