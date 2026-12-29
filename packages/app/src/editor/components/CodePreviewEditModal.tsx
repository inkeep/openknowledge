import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { yaml } from '@codemirror/lang-yaml';
import {
  bracketMatching,
  defaultHighlightStyle,
  indentOnInput,
  StreamLanguage,
  syntaxHighlighting,
} from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import {
  Annotation,
  ChangeSet,
  EditorState,
  type Extension,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { applyFastDiff } from '@inkeep/openknowledge-core/bridge/apply-diff';
import { Trans, useLingui } from '@lingui/react/macro';
import { mermaid } from 'codemirror-lang-mermaid';
import {
  type ReactNode,
  type Ref,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Kbd } from '@/components/ui/kbd';
import {
  codeMirrorContentAttributes,
  relabelCodeMirrorContent,
} from '@/editor/code-mirror-content-attributes';
import { ignoreNonTextPaste } from '@/editor/code-mirror-paste';
import { leaveMarkdownList } from '../extensions/leave-markdown-list';
import { searchPhrases, sourceSearchKeymap } from '../source-mode-setup';
import { propEditorHighlight } from './CodeMirrorPropInput';
import { commitLabelBeingEdited } from './commit-label-being-edited';
import { commitDiagramEditIn } from './focused-diagram-edit';

type SupportedLanguage =
  | 'html'
  | 'css'
  | 'javascript'
  | 'json'
  | 'yaml'
  | 'markdown'
  | 'mermaid'
  | 'latex'
  | 'plain';

function resolveLanguageExtension(lang: SupportedLanguage): Extension | null {
  switch (lang) {
    case 'html':
      return html({ matchClosingTags: true, autoCloseTags: true });
    case 'css':
      return css();
    case 'javascript':
      return javascript({ jsx: true, typescript: true });
    case 'json':
      return json();
    case 'yaml':
      return yaml();
    case 'markdown':
      return [markdown(), leaveMarkdownList];
    case 'mermaid':
      return mermaid();
    case 'latex':
      return StreamLanguage.define(stex);
    case 'plain':
      return null;
  }
}

const dialogSearch = keymap.of(
  sourceSearchKeymap.map((binding) =>
    binding.key === 'Escape' ? { ...binding, stopPropagation: true } : binding,
  ),
);

const fromDocument = Annotation.define<true>();

const previewHolds = StateEffect.define<string>();
const previewText = StateField.define<string>({
  create: (state) => state.doc.toString(),
  update: (text, transaction) => {
    for (const effect of transaction.effects) if (effect.is(previewHolds)) return effect.value;
    return text;
  },
});

function changesBetween(before: string, after: string): ChangeSet {
  let changes = ChangeSet.empty(before.length);
  applyFastDiff(
    {
      insert: (from, insert) => {
        changes = changes.compose(ChangeSet.of({ from, insert }, changes.newLength));
      },
      delete: (from, length) => {
        changes = changes.compose(ChangeSet.of({ from, to: from + length }, changes.newLength));
      },
    },
    before,
    after,
  );
  return changes;
}

interface CodePreviewEditorProps {
  value: string;
  language?: SupportedLanguage;
  title: string;
  description?: string;
  renderPreview?: (debouncedValue: string, setValue: (value: string) => void) => ReactNode;
  renderSourcePicker?: (setValue: (value: string) => void) => ReactNode;
  previewDebounceMs?: number;
  onSave: (value: string) => void;
  saveDisabled?: boolean;
}

export interface CodePreviewEditModalProps extends CodePreviewEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CodePreviewEditModal({ open, onOpenChange, ...editor }: CodePreviewEditModalProps) {
  const confirmDiscard = useRef<() => boolean>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && confirmDiscard.current?.()) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="flex h-[85dvh] [--ok-dialog-max-height:900px] flex-col gap-3 p-4 sm:max-w-[1400px]">
        <CodePreviewEditor
          {...editor}
          confirmDiscard={confirmDiscard}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function CodePreviewEditor({
  value,
  language = 'plain',
  title,
  description,
  renderPreview,
  renderSourcePicker,
  previewDebounceMs = 300,
  onSave,
  saveDisabled = false,
  onClose,
  confirmDiscard,
}: CodePreviewEditorProps & { onClose: () => void; confirmDiscard: Ref<() => boolean> }) {
  const { t } = useLingui();
  const [confirming, setConfirming] = useState(false);
  const [draft, setDraft] = useState(value);
  const [debouncedDraft, setDebouncedDraft] = useState(value);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState<EditorView | null>(null);
  const block = useRef({ text: '', typed: ChangeSet.empty(0) });

  const previewRef = useRef<HTMLDivElement>(null);
  const cancelled = useRef(false);
  const fieldInUse = useRef<HTMLInputElement | null>(null);
  useImperativeHandle(confirmDiscard, () => () => {
    if (previewRef.current?.contains(document.activeElement)) commitLabelBeingEdited();
    cancelled.current = true;
    if (!view || view.state.doc.toString() === block.current.text) return false;
    const { activeElement } = document;
    fieldInUse.current = activeElement instanceof HTMLInputElement ? activeElement : null;
    setConfirming(true);
    return true;
  });

  useEffect(() => {
    if (!renderPreview) return;
    if (draft === debouncedDraft) return;
    const timer = window.setTimeout(() => setDebouncedDraft(draft), previewDebounceMs);
    return () => window.clearTimeout(timer);
  }, [draft, debouncedDraft, renderPreview, previewDebounceMs]);

  const cancel = () => {
    cancelled.current = true;
    onClose();
  };
  const write = (text: string) => {
    block.current = { text, typed: ChangeSet.empty(text.length) };
    onSave(text);
    onClose();
  };
  const save = () => {
    if (saveDisabled || !view) return;
    cancelled.current = false;
    const written = commitDiagramEditIn(previewRef.current);
    if (!written) return write(view.state.doc.toString());
    void written.then((ok) => {
      if (ok && !cancelled.current) write(view.state.doc.toString());
    });
  };
  const saveFromKeyboard = useEffectEvent(save);

  const openEditor = useEffectEvent((parent: HTMLElement) => {
    const langExt = resolveLanguageExtension(language);
    const state = EditorState.create({
      doc: draft,
      extensions: [
        codeMirrorContentAttributes(title),
        ignoreNonTextPaste,
        ...(language === 'mermaid' ? [searchPhrases, dialogSearch] : []),
        lineNumbers(),
        history(),
        indentOnInput(),
        bracketMatching(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        syntaxHighlighting(propEditorHighlight),
        keymap.of([
          {
            key: 'Mod-Enter',
            preventDefault: true,
            run: () => {
              saveFromKeyboard();
              return true;
            },
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.lineWrapping,
        EditorState.tabSize.of(2),
        ...(langExt ? [langExt] : []),
        previewText,
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          for (const transaction of update.transactions) {
            if (transaction.annotation(fromDocument)) continue;
            block.current.typed = block.current.typed.compose(transaction.changes);
          }
          setDraft(update.state.doc.toString());
        }),
      ],
    });
    if (view === null)
      block.current = { text: state.doc.toString(), typed: ChangeSet.empty(state.doc.length) };
    return new EditorView({ state, parent });
  });

  useEffect(() => {
    if (hostRef.current === null) return;
    const opened = openEditor(hostRef.current);
    setView(opened);
    const focus = requestAnimationFrame(() => opened.focus());
    return () => {
      cancelAnimationFrame(focus);
      opened.destroy();
    };
  }, []);

  useEffect(() => {
    if (view) relabelCodeMirrorContent(view, title);
  }, [view, title]);

  useEffect(() => {
    if (!view?.dom.isConnected) return;
    const { text, typed } = block.current;
    const next = view.state.toText(value).toString();
    if (next === text) return;
    const arrived = changesBetween(text, next);
    block.current = { text: next, typed: typed.map(arrived) };
    view.dispatch({
      changes: arrived.map(typed, true),
      annotations: [fromDocument.of(true), Transaction.addToHistory.of(false)],
    });
  }, [view, value]);

  useLayoutEffect(() => {
    view?.dispatch({ effects: previewHolds.of(debouncedDraft) });
  }, [view, debouncedDraft]);

  const replaceText = (next: string, madeFrom?: string) => {
    if (!view) return;
    const current = view.state.doc.toString();
    const before = madeFrom === undefined ? current : view.state.toText(madeFrom).toString();
    const edit = changesBetween(before, view.state.toText(next).toString());
    if (edit.empty) return;
    view.dispatch({ changes: edit.map(changesBetween(before, current)) });
    setDebouncedDraft(view.state.doc.toString());
  };

  const editFromPreview = (next: string) => {
    if (!view) return;
    replaceText(next, view.state.field(previewText));
    view.dispatch({ effects: previewHolds.of(next) });
  };

  return (
    <>
      <DialogHeader className="gap-1">
        <DialogTitle>{title}</DialogTitle>
        {description ? (
          <DialogDescription>{description}</DialogDescription>
        ) : (
          <DialogDescription className="max-sm:pointer-coarse:sr-only">
            <Trans>
              Press <Kbd>Cmd/Ctrl+Enter</Kbd> to save.
            </Trans>
          </DialogDescription>
        )}
      </DialogHeader>
      {renderSourcePicker?.((next) => replaceText(next))}
      <div
        className={`flex min-h-0 flex-1 gap-3 overflow-y-auto overscroll-contain ${renderPreview ? 'flex-col md:flex-row-reverse' : 'flex-col'}`}
        data-testid="ok-code-preview-edit-modal-body"
      >
        <div
          ref={hostRef}
          className="ok-codepreview-cm min-h-32 flex-1 overflow-hidden rounded-md border border-border md:min-h-0"
          data-testid="ok-code-preview-edit-modal-source"
          data-language={language}
        />
        {renderPreview ? (
          <div
            ref={previewRef}
            className="min-h-32 flex-1 overflow-auto rounded-md border border-border bg-muted/30 md:min-h-0"
            data-testid="ok-code-preview-edit-modal-preview"
          >
            {renderPreview(debouncedDraft, editFromPreview)}
          </div>
        ) : null}
      </div>
      <DialogFooter className="gap-2">
        <Button variant="ghost" onClick={cancel}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          disabled={saveDisabled}
          focusableWhenDisabled
          onClick={save}
          aria-label={t`Save changes`}
        >
          <Trans>Save</Trans>
        </Button>
      </DialogFooter>
      <ConfirmationDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t`Discard unsaved changes?`}
        cancel={t`Keep editing`}
        action={t`Discard`}
        destructive
        onConfirm={cancel}
        finalFocus={() =>
          (fieldInUse.current?.isConnected ? fieldInUse.current : view?.contentDOM) ?? null
        }
      />
    </>
  );
}
