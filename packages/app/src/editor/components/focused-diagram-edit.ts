import type { MermaidCanvasView } from '@visimer/dom';
import { commitLabelBeingEdited } from './commit-label-being-edited';

type DiagramCanvas = Pick<MermaidCanvasView, 'commitEdit'> & {
  saveOpenLabel: () => void;
};

// precedent #project-scope-as-one-unit app-wide: keyed by canvas element, so a project's entries go with its canvases.
const viewsByCanvas = new WeakMap<Element, DiagramCanvas>();

export function trackDiagramCanvas(canvas: Element, view: DiagramCanvas): void {
  viewsByCanvas.set(canvas, view);
}

export function showsRefusedLabel(canvas: Element): boolean {
  return Boolean(
    canvas.querySelector('[contenteditable="true"]') &&
      canvas.querySelector('.mw-action-status')?.textContent,
  );
}

export function saveOpenLabels(within: ParentNode): void {
  for (const label of within.querySelectorAll('.ok-mermaid-svg [contenteditable="true"]')) {
    label.dispatchEvent(new FocusEvent('blur', { relatedTarget: label.ownerDocument.body }));
  }
}

export function commitDiagramEditIn(preview: Element | null): Promise<boolean> | undefined {
  const canvas = preview?.querySelector('.ok-mermaid-svg');
  return canvas ? viewsByCanvas.get(canvas)?.commitEdit() : undefined;
}

export function saveFocusedDiagramLabel(): void {
  const canvas = document.activeElement?.closest('.ok-mermaid-svg');
  if (canvas) viewsByCanvas.get(canvas)?.saveOpenLabel();
}

export function commitFocusedDiagramEdit(): Promise<boolean> | undefined {
  const canvas = document.activeElement?.closest('.ok-mermaid-svg');
  const view = canvas && viewsByCanvas.get(canvas);
  if (!view) return undefined;
  const alreadyRefused = showsRefusedLabel(canvas);
  const written = view.commitEdit();
  commitLabelBeingEdited();
  return written.then((ok) => ok || alreadyRefused);
}
