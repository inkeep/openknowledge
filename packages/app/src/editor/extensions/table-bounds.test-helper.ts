import { expect } from 'vitest';
import { type TableEditor, twoFrames } from './table-editor.test-helper';

export const INITIATIVES = `# Initiatives

Prose stays in its reading column.

| Initiative | Purpose | Owner | Status | Evidence | Next step |
| --- | --- | --- | --- | --- | --- |
| Alpha | Make project knowledge easy to find | Research team | Ready for review | Search results connect related documents | Review the onboarding guide |
| Beta | Keep collaborators aligned on decisions | Product team | In progress | Shared notes preserve the decision context | Gather feedback from the team |

| K | V |
| --- | --- |
| A | B |

> | Nested | Table |
> | --- | --- |
> | Stays | Contained |
`;

export function proseBox({ pane }: TableEditor): DOMRect {
  const paragraph = pane.querySelector('.ProseMirror > p');
  if (!paragraph) throw new Error('the page has a paragraph');
  return paragraph.getBoundingClientRect();
}

export async function widenColumns({ editor }: TableEditor, width: number) {
  const { tr } = editor.state;
  editor.state.doc.child(2).descendants((node, offset) => {
    const at = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 1 + offset;
    if (node.type.spec.tableRole?.endsWith('cell'))
      tr.setNodeMarkup(at, undefined, { ...node.attrs, colwidth: [width] });
  });
  editor.view.dispatch(tr);
  await twoFrames();
}

export async function expectInsidePane(table: TableEditor) {
  await expect
    .poll(() => {
      const { pane, wrapper } = table;
      const { left, right } = pane.getBoundingClientRect();
      const box = wrapper.getBoundingClientRect();
      const prose = proseBox(table);
      const bars = Array.from(pane.querySelectorAll('.ok-table-insert-bar'), (bar) =>
        bar.getBoundingClientRect(),
      );
      return {
        table: box.left >= left && box.right <= right,
        centred: Math.abs(box.left + box.right - prose.left - prose.right) < 2,
        bars:
          bars.length > 0 &&
          bars.every((bar) => bar.left >= left - 0.5 && bar.right <= right + 0.5),
        paneStill: pane.scrollWidth <= pane.clientWidth + 1,
      };
    })
    .toEqual({ table: true, centred: true, bars: true, paneStill: true });
}
