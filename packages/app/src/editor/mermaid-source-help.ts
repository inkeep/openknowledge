import { type Action, type Diagnostic, forEachDiagnostic, nextDiagnostic } from '@codemirror/lint';
import { EditorState, Prec } from '@codemirror/state';
import {
  activateHover,
  closeHoverTooltips,
  EditorView,
  hasHoverTooltips,
  keymap,
} from '@codemirror/view';
import { t } from '@lingui/core/macro';
import { createLanguageService, type DocumentSnapshot } from '@mermaid-js/language-service';
import {
  completionSource,
  hoverAt,
  mermaidFolding,
  mermaidHover,
  mermaidService,
  mermaidSnapshot,
  renderMarkdown,
} from '@mermaid-js/language-service-codemirror';

const starterHeaders = ['flowchart', 'sequenceDiagram', 'stateDiagram-v2'];

export type SyntaxProblem = { kind: 'unsupported' } | { kind: 'failed'; reason: string };

async function loadDocument(state: EditorState, active: () => boolean) {
  const text = state.doc.toString();
  const service = createLanguageService();
  const uri = 'diagram.mmd';
  let doc = service.update(uri, text);
  const loaded = new Set<string>();
  const types = new Set(doc.type ? [doc.type] : ['flowchart', 'sequence', 'state']);
  while (types.size) {
    await service.preload({ types: [...types] });
    if (!active()) return;
    for (const type of types) loaded.add(type);
    types.clear();
    doc = service.update(uri, text);
    for (const { code, range } of doc.diagnostics()) {
      if (code !== 'LANGUAGE_NOT_LOADED') continue;
      const line = state.doc.lineAt(range.start);
      const { type } = service.update('nested', text.slice(range.start, line.to + 1));
      if (type && !loaded.has(type)) types.add(type);
    }
  }
  const starterFailure = !doc.type
    ? starterHeaders
        .flatMap((header) => service.update('header', header).diagnostics())
        .find((d) => d.code === 'LANGUAGE_LOAD_FAILED')
    : undefined;
  const extension = {
    language: [
      await mermaidService({ service, uri, preload: { types: [] } }),
      EditorState.languageData.of(() => [{ autocomplete: completionSource }]),
      mermaidHover(),
      helpKeys,
    ],
    folding: mermaidFolding(),
  };
  return { doc, extension, starterFailure };
}

function diagnostics(doc: DocumentSnapshot) {
  const items: Diagnostic[] = [];
  let problem: SyntaxProblem | undefined;
  if (doc.text.trim()) {
    for (const d of doc.diagnostics()) {
      if (d.code === 'NO_LANGUAGE_SUPPORT') {
        problem ??= { kind: 'unsupported' };
        continue;
      }
      if (d.code.startsWith('LANGUAGE_')) {
        problem = { kind: 'failed', reason: d.message };
        continue;
      }
      const notes = [d.message];
      const actions: Action[] = [];
      if (d.expected?.length) notes.push(t`Expected: ${d.expected.join(', ')}`);
      for (const related of d.related ?? []) {
        const { line, column } = doc.lines().position(related.range.start);
        const name = t`Line ${line + 1}, column ${column + 1}`;
        notes.push(name + ': ' + related.message);
        actions.push({
          name,
          apply(view) {
            view.dispatch({
              selection: { anchor: Math.min(related.range.start, view.state.doc.length) },
              scrollIntoView: true,
            });
          },
        });
      }
      items.push({
        from: d.range.start,
        to: d.range.end,
        severity: d.severity,
        source: d.code,
        actions,
        message: notes.join('\n'),
      });
    }
  }
  return { items, problem };
}

export async function assistance(
  state: EditorState,
  previousType: string | undefined,
  retry: boolean,
  active: () => boolean,
) {
  const current = mermaidSnapshot(state);
  if (
    current &&
    current.type === previousType &&
    !retry &&
    !current.diagnostics().some((d) => d.code === 'LANGUAGE_NOT_LOADED')
  ) {
    return { ...diagnostics(current), type: current.type, extension: undefined };
  }
  const loaded = await loadDocument(state, active);
  if (!loaded) return;
  const { doc, extension, starterFailure } = loaded;
  const result = diagnostics(doc);
  if (starterFailure) result.problem = { kind: 'failed', reason: starterFailure.message };
  return { ...result, extension, type: doc.type };
}

function announce(view: EditorView, pos: number) {
  const messages: string[] = [];
  let side: 1 | -1 = 1;
  forEachDiagnostic(view.state, (diagnostic, from, to) => {
    if (from > pos || pos > to) return;
    if (pos === to && from < to) side = -1;
    messages.push(diagnostic.message);
  });
  const hint = hoverAt(view.state, pos);
  if (hint) {
    for (const block of renderMarkdown(hint.markdown).querySelectorAll('p, li')) {
      messages.push(block.textContent);
    }
  }
  if (!messages.length) return;
  view.dispatch({ effects: EditorView.announce.of(messages.join('\n')) });
  return side;
}

const helpKeys = Prec.high(
  keymap.of([
    {
      key: 'F1',
      run(view) {
        const { head } = view.state.selection.main;
        const side = announce(view, head);
        if (!side) return false;
        activateHover(view, head, side, { until: (tr) => tr.docChanged || !!tr.selection });
        return true;
      },
    },
    {
      key: 'F8',
      run(view) {
        if (!nextDiagnostic(view)) return false;
        announce(view, view.state.selection.main.from);
        return true;
      },
    },
    {
      key: 'Escape',
      run(view) {
        if (!hasHoverTooltips(view.state)) return false;
        view.dispatch({ effects: closeHoverTooltips });
        return true;
      },
    },
  ]),
);
