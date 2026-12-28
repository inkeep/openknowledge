export function revealEditorTarget(node: Node, editorRoot: HTMLElement): void {
  for (
    let parent: Node | null = node;
    parent && parent !== editorRoot;
    parent = parent.parentNode
  ) {
    if (parent instanceof HTMLDetailsElement && !parent.open) parent.open = true;
  }
  node.dispatchEvent(new Event('openknowledge:reveal-match', { bubbles: true }));
}
