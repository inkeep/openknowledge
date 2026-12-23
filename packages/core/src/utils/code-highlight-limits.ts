const MAX_LINE_LENGTH = 2_000;
const MAX_NESTING_DEPTH = 64;

interface HighlightNode {
  readonly type: string;
  readonly children?: readonly HighlightNode[];
}

interface HighlightTree {
  readonly children?: readonly HighlightNode[];
}

function nestsTooDeeply(tree: HighlightTree): boolean {
  let level = tree.children ?? [];
  for (let depth = 1; level.length > 0; depth += 1) {
    if (depth > MAX_NESTING_DEPTH) return true;
    level = level.flatMap((node) => node.children ?? []);
  }
  return false;
}

export function highlightWithinLimits<Tree extends HighlightTree>(
  code: string,
  highlight: (code: string) => Tree,
): Tree | null {
  if (code.split('\n').some((line) => line.length > MAX_LINE_LENGTH)) return null;
  const tree = highlight(code);
  return nestsTooDeeply(tree) ? null : tree;
}
