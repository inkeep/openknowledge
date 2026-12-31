import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { describe, expect, test } from 'vitest';
import { moveBlockDown, moveBlockUp } from './block-mover';

function run(
  state: EditorState,
  // biome-ignore lint/suspicious/noExplicitAny: ProseMirror Transaction
  cmd: (s: EditorState, d?: (tr: any) => void) => boolean,
): EditorState {
  let next: EditorState | null = null;
  // biome-ignore lint/suspicious/noExplicitAny: ProseMirror Transaction
  cmd(state, (tr: any) => {
    next = state.apply(tr);
  });
  expect(next).not.toBeNull();
  return next as unknown as EditorState;
}

const schema = getSchema(sharedExtensions);
const markdown = new MarkdownManager({ extensions: sharedExtensions });

function stateAt(input: string, first: string, last = first) {
  const doc = schema.nodeFromJSON(markdown.parse(input));
  let from = -1;
  let to = -1;
  doc.descendants((node, pos) => {
    if (node.type.name !== 'paragraph') return;
    if (node.textContent === first) from = pos + 1;
    if (node.textContent === last) to = pos + 1 + (first === last ? 0 : node.content.size);
  });
  return EditorState.create({ doc, selection: TextSelection.create(doc, from, to) });
}

function movedMarkdown(state: EditorState) {
  state.doc.check();
  return markdown.serialize(state.doc.toJSON());
}

describe('keyboard block movement', () => {
  const PAGE = 'A\n\nBox\n\nC\n';

  test.each([
    ['up', moveBlockUp, 'Box\n\nA\n\nC\n'],
    ['down', moveBlockDown, 'A\n\nC\n\nBox\n'],
  ])(
    'moves the block with the caret one place %s and the caret with it',
    (_way, command, expected) => {
      for (const letters of [0, 1, 3]) {
        const state = stateAt(PAGE, 'Box');
        const caret = TextSelection.create(state.doc, state.selection.from + letters);
        const next = run(state.apply(state.tr.setSelection(caret)), command);
        expect(movedMarkdown(next)).toBe(expected);
        expect(next.selection.empty).toBe(true);
        expect(next.selection.$from.parent.textContent).toBe('Box');
        expect(next.selection.$from.parentOffset).toBe(letters);
      }
    },
  );

  test.each([
    ['up', moveBlockUp, 'B', 'Top\n\nA\n\nB\n\n---\n'],
    ['down', moveBlockDown, 'A', 'Top\n\n---\n\nA\n\nB\n'],
  ])('moves a paragraph %s past a divider', (_way, command, moved, expected) => {
    const next = run(stateAt('Top\n\nA\n\n---\n\nB\n', moved), command);
    expect(movedMarkdown(next)).toBe(expected);
    expect(next.selection.$from.parent.textContent).toBe(moved);
  });

  test.each([
    {
      marked: 'two paragraphs',
      page: 'Top\n\nA\n\nB\n\nEnd\n',
      up: 'A\n\nB\n\nTop\n\nEnd\n',
      down: 'Top\n\nEnd\n\nA\n\nB\n',
    },
    {
      marked: 'a paragraph and the first item of a list',
      page: 'Top\n\nA\n\n- B\n- C\n\nEnd\n',
      up: 'A\n\n- B\n- C\n\nTop\n\nEnd\n',
      down: 'Top\n\nEnd\n\nA\n\n- B\n- C\n',
    },
  ])('moves $marked together, and they stay marked', ({ page, up, down }) => {
    const state = stateAt(page, 'A', 'B');
    for (const [command, back, expected] of [
      [moveBlockUp, moveBlockDown, up],
      [moveBlockDown, moveBlockUp, down],
    ] as const) {
      const next = run(state, command);
      expect(movedMarkdown(next)).toBe(expected);
      expect(movedMarkdown(run(next, back))).toBe(page);
    }
  });

  test.each([
    { way: 'up', page: 'Top\n\nA\n\n- B\n', becomes: 'A\n\nTop\n\n- B\n', marks: '', endsIn: 'A' },
    { way: 'up', page: '---\n\nA\n\nB\n', becomes: 'A\n\n---\n\nB\n', marks: '', endsIn: 'A' },
    { way: 'down', page: 'Top\n\nA\n\nB\n', becomes: 'Top\n\nB\n\nA\n', marks: '', endsIn: 'A' },
    {
      way: 'up',
      page: '---\n\nA\n\nmore\n\nB\n',
      becomes: 'A\n\nmore\n\n---\n\nB\n',
      marks: 'Amore',
      endsIn: 'more',
    },
    {
      way: 'up',
      page: '```js title="a.js"\nlet x;\n```\n\nA\n\n- more\n\nB\n',
      becomes: 'A\n\n- more\n\n```js title="a.js"\nlet x;\n```\n\nB\n',
      marks: 'Amore',
      endsIn: 'more',
    },
    {
      way: 'up',
      page: 'Top\n\nA\n\n---\n\nB\n',
      becomes: 'A\n\n---\n\nTop\n\nB\n',
      marks: 'A',
      endsIn: 'Top',
    },
  ])(
    'a marking that ends in front of the next block moves $way without that block, then ends in "$endsIn" and moves back: $page',
    ({ way, page, becomes, marks, endsIn }) => {
      const state = stateAt(page, 'A', 'B');
      const { $to, from } = state.selection;
      const marking = TextSelection.create(state.doc, from, $to.start());
      const [command, back] =
        way === 'up' ? [moveBlockUp, moveBlockDown] : [moveBlockDown, moveBlockUp];
      const next = run(state.apply(state.tr.setSelection(marking)), command);
      expect(movedMarkdown(next)).toBe(becomes);
      const { doc, selection } = next;
      expect(doc.textBetween(selection.from, selection.to)).toBe(marks);
      expect([selection.$from, selection.$to].map(({ parent }) => parent.textContent)).toEqual([
        'A',
        endsIn,
      ]);
      expect(movedMarkdown(run(next, back))).toBe(page);
    },
  );

  test('leaves the cursor at the start of a marking whose last block is a group of tabs, where no line follows it', () => {
    const tabs =
      '<Tabs>\n<Tab label="One">\n\nShown.\n\n</Tab>\n\n<Tab label="Two">\n\nHidden.\n\n</Tab>\n</Tabs>';
    const state = stateAt(`A\n\n${tabs}\n\nB\n\n- C\n`, 'A', 'B');
    const { $to, from } = state.selection;
    const marking = TextSelection.create(state.doc, from, $to.start());

    const { doc, selection } = run(state.apply(state.tr.setSelection(marking)), moveBlockDown);

    expect(doc.children.map(({ textContent }) => textContent)).toEqual([
      'B',
      'A',
      'Shown.Hidden.',
      'C',
    ]);
    expect([selection.empty, selection.$from.parent.textContent]).toEqual([true, 'A']);
  });

  test('leaves the first and the last block of a page where they are', () => {
    expect(moveBlockUp(stateAt(PAGE, 'A'), undefined)).toBe(false);
    expect(moveBlockDown(stateAt(PAGE, 'C'), undefined)).toBe(false);
  });
});

describe('keyboard list item movement', () => {
  test.each([
    ['bullet', '- A\n- B\n- C\n', '- A\n- C\n- B\n'],
    ['ordered', '1. A\n2. B\n3. C\n', '1. A\n2. C\n3. B\n'],
    ['task', '- [ ] A\n- [ ] B\n- [x] C\n', '- [ ] A\n- [x] C\n- [ ] B\n'],
  ])('moves a %s item up and back down without losing its selection', (_kind, input, expected) => {
    const state = stateAt(input, 'C');
    const next = run(state, moveBlockUp);
    expect(movedMarkdown(next)).toBe(expected);
    expect(next.selection.$from.parent.textContent).toBe('C');
    expect(movedMarkdown(run(next, moveBlockDown))).toBe(input);
  });

  test('moves a selected group together and keeps that group selected', () => {
    const state = stateAt('- A\n- B\n- C\n- D\n', 'B', 'C');
    const next = run(state, moveBlockDown);
    expect(movedMarkdown(next)).toBe('- A\n- D\n- B\n- C\n');
    expect(next.selection.$from.parent.textContent).toBe('B');
    expect(next.selection.$to.parent.textContent).toBe('C');
    expect(movedMarkdown(run(next, moveBlockUp))).toBe('- A\n- B\n- C\n- D\n');
  });

  test('keeps nested descendants with a moved parent', () => {
    const next = run(stateAt('- A\n  - Child\n- B\n', 'A'), moveBlockDown);
    expect(movedMarkdown(next)).toBe('- B\n- A\n  - Child\n');
  });

  test('moves a first nested item before its parent', () => {
    const next = run(stateAt('- Parent\n  - Child\n  - Sibling\n- End\n', 'Child'), moveBlockUp);
    expect(movedMarkdown(next)).toBe('- Child\n- Parent\n  - Sibling\n- End\n');
    expect(next.selection.$from.parent.textContent).toBe('Child');
  });

  test('moves a last nested item after its parent', () => {
    const next = run(
      stateAt('- Parent\n  - Child\n  - Sibling\n- End\n', 'Sibling'),
      moveBlockDown,
    );
    expect(movedMarkdown(next)).toBe('- Parent\n  - Child\n- Sibling\n- End\n');
  });

  test('moves an entire selected nested group without leaving an empty list', () => {
    const next = run(
      stateAt('- Parent\n  - Child\n  - Sibling\n- End\n', 'Child', 'Sibling'),
      moveBlockDown,
    );
    expect(movedMarkdown(next)).toBe('- Parent\n- Child\n- Sibling\n- End\n');
    expect(next.selection.$from.parent.textContent).toBe('Child');
    expect(next.selection.$to.parent.textContent).toBe('Sibling');
  });

  test.each([
    [moveBlockUp, 'Before\n\n1. A\n2. B\n', 'A', '1. A\n\nBefore\n\n1. B\n'],
    [moveBlockDown, '1. A\n2. B\n\nAfter\n', 'B', '1. A\n\nAfter\n\n1. B\n'],
  ])('moves an edge item across a neighboring document block', (command, input, item, expected) => {
    const next = run(stateAt(input, item), command);
    expect(movedMarkdown(next)).toBe(expected);
    expect(next.selection.$from.parent.textContent).toBe(item);
  });

  test.each([
    [moveBlockUp, 'Before\n\n> - A\n> - B\n', 'A', '> - A\n> - B\n\nBefore\n'],
    [moveBlockDown, '> - A\n> - B\n\nAfter\n', 'B', 'After\n\n> - A\n> - B\n'],
  ])('moves the enclosing blockquote at a list boundary', (command, input, item, expected) => {
    expect(movedMarkdown(run(stateAt(input, item), command))).toBe(expected);
  });

  test.each([
    ['1. A\n1. B\n', '1. A\n1. B\n'],
    ['7. A\n9. B\n', '7. A\n9. B\n'],
  ])('preserves whole-list ordinals when relocating the selected list', (input, expected) => {
    expect(movedMarkdown(run(stateAt(`${input}\nAfter\n`, 'A', 'B'), moveBlockDown))).toBe(
      `After\n\n${expected}`,
    );
    expect(movedMarkdown(run(stateAt(`Before\n\n${input}`, 'A', 'B'), moveBlockUp))).toBe(
      `${expected}\nBefore\n`,
    );
  });

  test('does not move the whole list when an item reaches a document boundary', () => {
    expect(moveBlockUp(stateAt('- A\n- B\n', 'A'), undefined)).toBe(false);
    expect(moveBlockDown(stateAt('- A\n- B\n', 'B'), undefined)).toBe(false);
  });
});
