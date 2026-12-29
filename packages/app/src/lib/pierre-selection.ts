export function preserveBlankLines(node: HTMLElement): void {
  const root = node.shadowRoot;
  if (!root) return;
  for (const span of root.querySelectorAll(
    '[data-content] > [data-line]:not(:last-child) > span:only-child:empty',
  )) {
    span.append(document.createElement('br'));
  }
}

function liesWithin(selection: Selection, root: ShadowRoot): boolean {
  if (selection.rangeCount !== 1) return false;
  try {
    const range = selection.getComposedRanges?.({ shadowRoots: [root] })[0];
    return !!range && root.contains(range.startContainer) && root.contains(range.endContainer);
  } catch {
    return false;
  }
}

export function copyDiffAsText(container: HTMLElement | null) {
  if (!container) return;
  const copy = (event: ClipboardEvent) => {
    if (event.defaultPrevented || !event.clipboardData) return;
    const host = container.querySelector('diffs-container');
    const root = host?.shadowRoot;
    const selection = document.getSelection();
    if (!root || !selection) return;
    if (event.target !== host && event.target !== document.body) return;
    if (!liesWithin(selection, root)) return;
    const text = selection.toString();
    if (!text.includes('\n')) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  };
  document.addEventListener('copy', copy);
  return () => document.removeEventListener('copy', copy);
}
