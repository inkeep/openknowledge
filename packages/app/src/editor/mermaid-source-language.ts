import { autocompletion, closeCompletion } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { setDiagnostics } from '@codemirror/lint';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import { EditorView, showPanel, ViewPlugin } from '@codemirror/view';
import { t } from '@lingui/core/macro';
import { mermaid } from 'codemirror-lang-mermaid';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadMessage } from '@/lib/chunk-load-error';
import { i18n } from '@/lib/i18n';
import { createRetryingLoader } from '@/lib/retrying-loader';
import { showStaleChunkToast } from '@/lib/stale-chunk-toast';
import { toast, toastId } from '@/lib/toast';
import type { SyntaxProblem } from './mermaid-source-help';

const reloadNotice = 'mermaid-source-stale-chunk';
const loadSupport = createRetryingLoader(() => import('./mermaid-source-help'));
const language = new Compartment();
const folding = new Compartment();
const status = new Compartment();

function unavailablePanel(message: string) {
  const dom = document.createElement('div');
  dom.textContent = message;
  return { dom };
}

export const mermaidSourceLanguage = [
  mermaid(),
  autocompletion({ selectOnOpen: false }),
  EditorState.languageData.of(() => [{ commentTokens: { line: '%%' } }]),
  language.of([]),
  folding.of([]),
  status.of([]),
  EditorView.contentAttributes.of({ 'aria-keyshortcuts': 'F1 F8' }),
  EditorView.theme({
    '.cm-lintRange-warning': {
      backgroundImage: 'none',
      textDecoration: 'underline wavy var(--warning)',
    },
    '.cm-lintPoint-warning::after': { borderBottomColor: 'var(--warning)' },
    '.cm-diagnostic-warning': { borderLeftColor: 'var(--warning)' },
  }),
  EditorState.transactionExtender.of((transaction) =>
    transaction.isUserEvent('input.complete') ? { annotations: isolateHistory.of('full') } : null,
  ),
  ViewPlugin.define((view) => {
    let generation = 0;
    let type: string | undefined;
    let problem: SyntaxProblem | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function renderStatus() {
      const message =
        problem?.kind === 'unsupported'
          ? t`Syntax checks are not supported for this diagram type.`
          : t`Some Mermaid syntax checks are unavailable. Edit to retry.`;
      view.dispatch({
        effects: [
          status.reconfigure(problem ? showPanel.of(() => unavailablePanel(message)) : []),
          EditorView.announce.of(problem ? message : t`Mermaid syntax checks are available again.`),
        ],
      });
    }

    const stopLocale = i18n.on('change', () => {
      if (problem) renderStatus();
    });

    function showStatus(next: SyntaxProblem | undefined) {
      const previous = problem;
      problem = next;
      if (previous?.kind !== next?.kind) renderStatus();
      if (next?.kind === 'failed') {
        if (previous?.kind === 'failed' && previous.reason === next.reason) return;
        console.warn('Mermaid language support could not be loaded', next.reason);
        if (isChunkLoadMessage(next.reason)) {
          const { title, summary } = chunkLoadCopy();
          showStaleChunkToast({
            id: reloadNotice,
            title,
            description: summary,
            reloadLabel: t`Reload`,
          });
          return;
        }
      }
      if (previous?.kind === 'failed' && isChunkLoadMessage(previous.reason)) {
        toast.clear(toastId(reloadNotice));
      }
    }

    async function refresh(ticket: number) {
      const { assistance } = await loadSupport();
      if (ticket !== generation) return;
      const result = await assistance(
        view.state,
        type,
        problem?.kind === 'failed',
        () => ticket === generation,
      );
      if (!result || ticket !== generation) return;
      if (result.extension) {
        if (type !== result.type) closeCompletion(view);
        view.dispatch({
          effects: [language.reconfigure(result.extension.language), folding.reconfigure([])],
        });
        view.dispatch({ effects: folding.reconfigure(result.extension.folding) });
      }
      type = result.type;
      view.dispatch(setDiagnostics(view.state, result.items));
      showStatus(result.problem);
    }

    function schedule(delay: number) {
      const ticket = ++generation;
      clearTimeout(timer);
      timer = setTimeout(() => {
        void refresh(ticket).catch((error: unknown) => {
          if (ticket === generation)
            showStatus({
              kind: 'failed',
              reason: error instanceof Error ? error.message : String(error),
            });
        });
      }, delay);
    }

    schedule(0);
    return {
      update(update) {
        if (!update.docChanged) return;
        schedule(150);
        if (update.transactions.some((tr) => tr.annotation(Transaction.remote))) {
          const ticket = generation;
          queueMicrotask(() => {
            if (ticket === generation) closeCompletion(view);
          });
        }
      },
      destroy() {
        stopLocale();
        generation++;
        clearTimeout(timer);
      },
    };
  }),
];
