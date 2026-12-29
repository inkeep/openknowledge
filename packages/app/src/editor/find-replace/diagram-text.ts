import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import type { FindOptions } from './find-types';
import { findLiteralMatchesInText } from './literal-matcher';

interface TextRun {
  node: Text;
  start: number;
  offset: number;
}

export interface DiagramLabel {
  target: 'diagram';
  caption: string;
  occurrence: number;
  text: string;
  runs: TextRun[];
}

export type DiagramTexts = WeakMap<ProseMirrorNode, DiagramLabel[][]>;

const WRAP_WITHIN_WORD =
  /(?:\S\p{Dash_Punctuation}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])$/u;

export function diagramLabels(canvas: Element): DiagramLabel[] {
  const labels: DiagramLabel[] = [];
  const occurrences = new Map<string, number>();
  const carriers = canvas.querySelectorAll(
    '.mw-svg-host > svg :is(text, foreignObject), .mw-inplace-editor',
  );
  for (const carrier of carriers) {
    if (
      (carrier instanceof HTMLElement && carrier.style.color === 'transparent') ||
      carrier.closest('defs, marker, mask, clipPath, symbol') ||
      carrier.parentElement?.closest('foreignObject, text')
    )
      continue;
    const runs: TextRun[] = [];
    let text = '';
    let space = false;
    const walker = document.createTreeWalker(
      carrier,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node instanceof HTMLBRElement || node instanceof HTMLParagraphElement) space = true;
      if (node instanceof SVGTSpanElement && node.matches('[x][dy], [x][y]')) {
        space ||= !WRAP_WITHIN_WORD.test(text);
      }
      if (!(node instanceof Text) || !node.data) continue;
      const parent = node.parentElement;
      if (
        !parent?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
        parent.closest('style, script, title, desc')
      )
        continue;
      const value = node.data.replace(/[\n\t\u00a0]/g, ' ');
      const preserve = ['pre', 'pre-wrap', 'break-spaces'].includes(
        getComputedStyle(parent).whiteSpace,
      );
      if (preserve) {
        if (text && space) text += ' ';
        runs.push({ node, start: text.length, offset: 0 });
        text += value;
        space = false;
        continue;
      }
      for (const word of value.matchAll(/[^ ]+/g)) {
        if (text && (space || word.index > 0)) text += ' ';
        runs.push({ node, start: text.length, offset: word.index });
        text += word[0];
        space = false;
      }
      if (value.endsWith(' ')) space = true;
    }
    if (!text.trim()) continue;
    const occurrence = occurrences.get(text) ?? 0;
    occurrences.set(text, occurrence + 1);
    labels.push({ target: 'diagram', text, caption: text, occurrence, runs });
  }
  return labels;
}

export function diagramRange(runs: TextRun[], start: number, end: number): StaticRange | null {
  const first = runs.findLast((run) => run.start <= start);
  const last = runs.findLast((run) => run.start < end);
  if (!first || !last || !first.node.isConnected || !last.node.isConnected) return null;
  return new StaticRange({
    startContainer: first.node,
    startOffset: Math.min(first.node.length, first.offset + start - first.start),
    endContainer: last.node,
    endOffset: Math.min(last.node.length, last.offset + end - last.start),
  });
}

export function pageDiagramTexts(view: EditorView): DiagramTexts | undefined {
  if (!view.dom.querySelector('.ok-mermaid-svg')) return;
  const labels: DiagramTexts = new WeakMap();
  view.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'jsxComponent' || node.attrs.componentName !== 'MermaidFence') return;
    const dom = view.nodeDOM(pos);
    const occurrences = labels.get(node) ?? [];
    occurrences.push(dom instanceof Element ? diagramLabels(dom) : []);
    labels.set(node, occurrences);
    return false;
  });
  return labels;
}

export interface DiagramHit {
  caption: string;
  range: StaticRange;
}

export function findDiagramRanges(
  canvas: Element,
  query: string,
  options: FindOptions,
): DiagramHit[] {
  if (!query) return [];
  const ranges: DiagramHit[] = [];
  for (const { text, runs } of diagramLabels(canvas)) {
    for (const match of findLiteralMatchesInText(text, query, options)) {
      const range = diagramRange(runs, match.start, match.end);
      if (range) ranges.push({ range, caption: text });
    }
  }
  return ranges;
}
