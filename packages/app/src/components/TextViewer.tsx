import { syntaxHighlighting } from '@codemirror/language';
import { EditorState, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { basicSetup } from 'codemirror';
import { useTheme } from 'next-themes';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { codeMirrorContentAttributes } from '@/editor/code-mirror-content-attributes';
import { ignoreNonTextPaste } from '@/editor/code-mirror-paste';
import { okCmTheme, okSyntaxHighlight } from '@/editor/extensions/cm-theme';
import { searchPhrases } from '@/editor/source-mode-setup';
import { type AssetTextRefusal, isUnreadableAsText } from '@/lib/asset-text-client';
import { cn } from '@/lib/utils';
import { useCopyFromTextViewer } from './copy-while-reading';
import { FileViewerRegion } from './file-viewer-region';
import { indentUnitFromDocument } from './indent-unit-from-document';
import { loadCodeHighlight, textViewerLanguage } from './text-viewer-languages';
import { useTextFileFind } from './use-text-file-find';
import { useViewerText, type ViewerTextSource } from './use-viewer-text';
import { ViewerErrorPane, ViewerLoadingPane } from './ViewerStatusPane';
import { resolveViewerOpenFile } from './viewer-open-file';
import { viewerTextChanges } from './viewer-text-changes';

const darkTheme = okCmTheme({
  dark: true,
  background: 'var(--background)',
  gutterBackground: 'var(--muted)',
});
const lightTheme = okCmTheme({
  dark: false,
  background: 'var(--background)',
  gutterBackground: 'var(--muted)',
});

const readOnlyView = [
  EditorView.editable.of(false),
  EditorState.readOnly.of(true),
  EditorView.contentAttributes.of({ tabindex: '0' }),
  EditorView.theme({
    '.cm-cursorLayer, .cm-dropCursor': { display: 'none' },
    '.cm-activeLine': { backgroundColor: 'transparent' },
    '.cm-activeLineGutter': { color: 'inherit' },
  }),
];

type TextViewerEditing =
  | { livePath?: never; onChange?: (text: string) => void; initialDraft?: string | null }
  | { livePath: string; onChange?: never; initialDraft?: never };

type TextViewerProps = ViewerTextSource &
  TextViewerEditing & {
    fileName: string;
    extension: string;
    toolbar?: ReactNode;
    unreadable?: (refusal: AssetTextRefusal) => ReactNode;
  };

export function TextViewer({
  fileName,
  extension,
  onChange,
  initialDraft,
  toolbar,
  unreadable,
  ...source
}: TextViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  useTextFileFind(viewRef);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });
  const editable = onChange !== undefined;
  const editedTextRef = useRef<string | null>(null);
  const { resolvedTheme } = useTheme();
  const fetchState = useViewerText(source);
  const loadedContent = fetchState.status === 'loaded' ? fetchState.content : undefined;
  const live = source.livePath !== undefined;
  useCopyFromTextViewer(viewRef);
  const ready = loadedContent !== undefined;
  const snapshotContent = live ? undefined : loadedContent;
  const incomingText = live ? loadedContent : initialDraft;
  const incomingTextRef = useRef(incomingText);
  const [editorMounted, setEditorMounted] = useState(false);
  const [usedByMouse, setUsedByMouse] = useState(false);

  useEffect(() => {
    if (!containerRef.current) return;
    if (!ready) return;

    const normalized = extension.toLowerCase();
    const canonical = textViewerLanguage(normalized);
    const theme = resolvedTheme === 'dark' ? darkTheme : lightTheme;
    let aborted = false;
    let view: EditorView | null = null;
    void loadCodeHighlight(fileName, normalized, canonical).then((language) => {
      if (aborted) return;
      if (!containerRef.current) return;
      const extensions = [
        codeMirrorContentAttributes(fileName),
        ignoreNonTextPaste,
        searchPhrases,
        basicSetup,
        syntaxHighlighting(okSyntaxHighlight),
        ...(language ? [language] : []),
        indentUnitFromDocument(fileName),
        ...(editable ? [] : readOnlyView),
        EditorView.updateListener.of((update) => {
          if (live || !update.docChanged) return;
          editedTextRef.current = update.state.doc.toString();
          if (update.transactions.every((tr) => tr.annotation(Transaction.remote) === true)) return;
          onChangeRef.current?.(editedTextRef.current);
        }),
        EditorView.lineWrapping,
        theme,
      ];
      view = new EditorView({
        state: EditorState.create({
          doc: editedTextRef.current ?? incomingTextRef.current ?? snapshotContent,
          extensions,
        }),
        parent: containerRef.current,
      });
      viewRef.current = view;
      setEditorMounted(true);
    });

    return () => {
      aborted = true;
      view?.destroy();
      viewRef.current = null;
      setEditorMounted(false);
    };
  }, [ready, snapshotContent, extension, fileName, resolvedTheme, editable, live]);

  useEffect(() => {
    incomingTextRef.current = incomingText;
    const view = viewRef.current;
    if (incomingText === null || incomingText === undefined || !view) return;
    const next = live ? view.state.toText(incomingText).toString() : incomingText;
    const current = view.state.doc.toString();
    if (current === next) return;
    view.dispatch({
      changes: viewerTextChanges(current, next),
      annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)],
    });
  }, [incomingText, live]);

  const extraAttrs = { 'data-text-viewer-extension': extension };
  if (fetchState.status === 'loading') {
    return (
      <ViewerLoadingPane fileName={fileName} dataAttr="data-text-viewer" extraAttrs={extraAttrs} />
    );
  }

  if (fetchState.status === 'error') {
    if (
      unreadable !== undefined &&
      fetchState.refusal !== undefined &&
      isUnreadableAsText(fetchState.refusal)
    )
      return unreadable(fetchState.refusal);
    return (
      <ViewerErrorPane
        fileName={fileName}
        dataAttr="data-text-viewer"
        extraAttrs={extraAttrs}
        message={fetchState.message}
        onRetry={fetchState.retry}
        openFile={resolveViewerOpenFile({
          assetPath: source.assetPath,
          fileName,
          extension,
          httpStatus: fetchState.httpStatus,
          refusal: fetchState.refusal,
        })}
      />
    );
  }

  return (
    <FileViewerRegion
      name={escapeNameForDisplay(fileName)}
      className="flex h-full min-h-0 flex-col bg-background"
      data-text-viewer=""
      data-text-viewer-state={editorMounted ? 'loaded' : 'loading'}
      data-text-viewer-extension={extension}
    >
      {toolbar}
      <div
        role="presentation"
        className={cn(
          'relative flex min-h-0 flex-1 flex-col after:pointer-events-none after:absolute after:inset-0 after:-outline-offset-2 after:outline-ring',
          !usedByMouse && 'has-[[contenteditable=false]:focus]:after:outline-2',
        )}
        onMouseDownCapture={() => setUsedByMouse(true)}
        onKeyDownCapture={({ key, ctrlKey, metaKey, altKey }) => {
          if (key !== 'Shift' && !ctrlKey && !metaKey && !altKey) setUsedByMouse(false);
        }}
        onBlur={({ currentTarget, relatedTarget }) => {
          const focused = relatedTarget ?? document.activeElement;
          if (!currentTarget.contains(focused)) setUsedByMouse(false);
        }}
      >
        <div ref={containerRef} className="min-h-0 flex-1 overflow-auto" />
      </div>
    </FileViewerRegion>
  );
}
