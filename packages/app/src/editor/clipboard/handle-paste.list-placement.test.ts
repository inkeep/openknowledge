import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { describe, expect, test } from 'vitest';
import { headlessEditor } from '../headless-editor.test-helper';
import { createHandlePaste } from './handle-paste';
import { createClipboardTextSerializer } from './serialize';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function editorWith(md: string): Editor {
  return headlessEditor({ content: mdManager.parse(md), extensions: sharedExtensions });
}

function pasteMarkdown(editor: Editor, payload: string): boolean {
  const dt = {
    clipboardData: {
      types: ['text/plain', 'text/html'],
      getData: (k: string) =>
        k === 'text/plain' ? payload : k === 'text/html' ? '<ul><li>x</li></ul>' : '',
    },
  } as unknown as ClipboardEvent;
  return createHandlePaste({ mdManager })(editor.view, dt);
}

function itemParaRange(doc: ProseMirrorNode, n: number): { start: number; end: number } {
  let i = 0;
  let found: { start: number; end: number } | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === 'listItem') {
      if (i === n) {
        const para = node.firstChild;
        const start = pos + 2;
        found = { start, end: start + (para ? para.content.size : 0) };
        return false;
      }
      i++;
    }
    return true;
  });
  if (!found) throw new Error(`listItem ${n} not found`);
  return found;
}

function textStart(doc: ProseMirrorNode, text: string, within = ''): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.textContent.includes(within)) {
      const offset = node.textContent.indexOf(text);
      if (offset >= 0) found = pos + offset;
    }
  });
  if (found < 0) throw new Error(`${text} not found`);
  return found;
}

function setCaret(editor: Editor, pos: number): void {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
}

interface ItemShape {
  checked: boolean | null;
  text: string;
  nested: string[];
}

function firstListItems(doc: ProseMirrorNode): ItemShape[] {
  let list: ProseMirrorNode | null = null;
  doc.forEach((node) => {
    if (!list && node.type.name === 'list') list = node;
  });
  if (!list) throw new Error('no top-level list');
  const items: ItemShape[] = [];
  (list as ProseMirrorNode).forEach((item) => {
    if (item.type.name !== 'listItem') return;
    let text: string | null = null;
    const nested: string[] = [];
    item.forEach((child) => {
      if (child.type.name === 'paragraph' && text === null) text = child.textContent;
      if (child.type.name === 'list') {
        child.forEach((ni) => {
          if (ni.type.name === 'listItem') nested.push(ni.textContent);
        });
      }
    });
    items.push({ checked: item.attrs.checked, text: text ?? '', nested });
  });
  return items;
}

function topLevelTypes(doc: ProseMirrorNode): string[] {
  const names: string[] = [];
  doc.forEach((node) => {
    names.push(node.type.name);
  });
  return names;
}

function serialize(editor: Editor): string {
  return mdManager.serialize(editor.getJSON());
}

function hasOrphanShapes(md: string): boolean {
  return /- \[ \] - \[ \]/.test(md) || /^\s*\\- /m.test(md) || /- - /.test(md);
}

const TASK_SEED = ['- [ ] alpha', '- [ ] bravo', '- [x] charlie', '- [ ] delta', '- [ ] echo'].join(
  '\n',
);

describe('list paste placement — tracer: full copy→paste round trip', () => {
  test('copying a real item and pasting it at another item start splices a sibling above', () => {
    const source = editorWith(TASK_SEED);
    const bravo = itemParaRange(source.state.doc, 1);
    source.view.dispatch(
      source.state.tr.setSelection(TextSelection.create(source.state.doc, bravo.start, bravo.end)),
    );
    const payload = createClipboardTextSerializer({ mdManager })(
      source.state.selection.content(),
      source.view,
    );
    expect(payload).toBe('- [ ] bravo\n');

    const target = editorWith(TASK_SEED);
    setCaret(target, itemParaRange(target.state.doc, 3).start);
    expect(pasteMarkdown(target, payload)).toBe(true);

    expect(firstListItems(target.state.doc).map((i) => i.text)).toEqual([
      'alpha',
      'bravo',
      'charlie',
      'bravo',
      'delta',
      'echo',
    ]);
    expect(hasOrphanShapes(serialize(target))).toBe(false);
  });
});

describe('list paste placement — caret at item start (siblings above)', () => {
  test('single task item pastes as a sibling above the intact target, no orphan shape', () => {
    const editor = editorWith(TASK_SEED);
    setCaret(editor, itemParaRange(editor.state.doc, 3).start);

    expect(pasteMarkdown(editor, '- [ ] bravo\n')).toBe(true);

    const items = firstListItems(editor.state.doc);
    expect(items.map((i) => i.text)).toEqual([
      'alpha',
      'bravo',
      'charlie',
      'bravo',
      'delta',
      'echo',
    ]);
    expect(items[3]).toEqual({ checked: false, text: 'bravo', nested: [] });
    expect(items[4]).toEqual({ checked: false, text: 'delta', nested: [] });
    expect(items.every((i) => i.text.length > 0)).toBe(true);

    const md = serialize(editor);
    expect(md).toContain('- [ ] bravo\n- [ ] delta\n');
    expect(hasOrphanShapes(md)).toBe(false);
  });

  test('two copied items paste above the first item preserving order', () => {
    const editor = editorWith(TASK_SEED);
    setCaret(editor, itemParaRange(editor.state.doc, 0).start);

    expect(pasteMarkdown(editor, '- [ ] bravo\n- [x] charlie\n')).toBe(true);

    const items = firstListItems(editor.state.doc);
    expect(items.map((i) => i.text)).toEqual([
      'bravo',
      'charlie',
      'alpha',
      'bravo',
      'charlie',
      'delta',
      'echo',
    ]);
    expect(items[1]).toEqual({ checked: true, text: 'charlie', nested: [] });
    expect(hasOrphanShapes(serialize(editor))).toBe(false);
  });
});

describe('list paste placement — caret at item end (siblings below, not children)', () => {
  test('single item pastes as a sibling below the target, never nested as a child', () => {
    const editor = editorWith(TASK_SEED);
    setCaret(editor, itemParaRange(editor.state.doc, 3).end);

    expect(pasteMarkdown(editor, '- [ ] bravo\n')).toBe(true);

    const items = firstListItems(editor.state.doc);
    expect(items.map((i) => i.text)).toEqual([
      'alpha',
      'bravo',
      'charlie',
      'delta',
      'bravo',
      'echo',
    ]);
    expect(items[3]).toEqual({ checked: false, text: 'delta', nested: [] });
    expect(items[4]).toEqual({ checked: false, text: 'bravo', nested: [] });

    const md = serialize(editor);
    expect(md).toContain('- [ ] delta\n- [ ] bravo\n');
    expect(hasOrphanShapes(md)).toBe(false);
  });

  test('the words of an item go on with a sentence that ends in a space', () => {
    const editor = editorWith('- Sign out and \\\n  x\n- Lock up');
    const { doc } = editor.state;
    const at = textStart(doc, 'Sign out and ') + 'Sign out and '.length;
    editor.view.dispatch(editor.state.tr.delete(at, itemParaRange(doc, 0).end));
    setCaret(editor, at);

    expect(pasteMarkdown(editor, '- Go home\n')).toBe(true);
    expect(serialize(editor)).toBe('- Sign out and Go home\n- Lock up\n');
  });

  test.each([
    ['a link to a page', '- See [[Page]]', '- Go home', '- See [[Page]]\n- Go home\n'],
    ['a formula', '- Area is $x$', '- Go home', '- Area is $x$\n- Go home\n'],
    [
      'a sentence, when it is a task',
      '- [ ] Buy milk ',
      '- [x] Go home',
      '- [ ] Buy milk\n- [x] Go home\n',
    ],
  ])('an item stays an item behind %s', (_what, page, copied, pasted) => {
    const editor = editorWith(page);
    const { end } = itemParaRange(editor.state.doc, 0);
    const missing = page.endsWith(' ') ? ' ' : '';
    if (missing) editor.view.dispatch(editor.state.tr.insertText(missing, end));
    setCaret(editor, end + missing.length);

    expect(pasteMarkdown(editor, copied)).toBe(true);
    expect(serialize(editor)).toBe(pasted);
  });

  test('an item stays an item on the empty line below a line that ends in a space', () => {
    const editor = editorWith('- word');
    const { schema, tr, doc } = editor.state;
    const { end } = itemParaRange(doc, 0);
    editor.view.dispatch(tr.insert(end, [schema.text(' '), schema.nodes.hardBreak.create()]));
    setCaret(editor, itemParaRange(editor.state.doc, 0).end);

    expect(pasteMarkdown(editor, '- Go home')).toBe(true);
    expect(firstListItems(editor.state.doc).map((item) => item.text)).toEqual(['word ', 'Go home']);
  });

  test('two copied items paste below the target as siblings', () => {
    const editor = editorWith(TASK_SEED);
    setCaret(editor, itemParaRange(editor.state.doc, 4).end);

    expect(pasteMarkdown(editor, '- [ ] bravo\n- [x] charlie\n')).toBe(true);

    expect(firstListItems(editor.state.doc).map((i) => i.text)).toEqual([
      'alpha',
      'bravo',
      'charlie',
      'delta',
      'echo',
      'bravo',
      'charlie',
    ]);
    expect(firstListItems(editor.state.doc).every((i) => i.nested.length === 0)).toBe(true);
    expect(hasOrphanShapes(serialize(editor))).toBe(false);
  });
});

describe('list paste placement — caret mid-item (split at caret)', () => {
  test('mid-item paste splits the item: text-before stays, pasted follows, text-after trails', () => {
    const editor = editorWith(TASK_SEED);
    setCaret(editor, itemParaRange(editor.state.doc, 3).start + 2);

    expect(pasteMarkdown(editor, '- [ ] bravo\n')).toBe(true);

    const items = firstListItems(editor.state.doc);
    expect(items.map((i) => i.text)).toEqual([
      'alpha',
      'bravo',
      'charlie',
      'de',
      'bravo',
      'lta',
      'echo',
    ]);
    expect(items[3]).toEqual({ checked: false, text: 'de', nested: [] });
    expect(items[5]).toEqual({ checked: false, text: 'lta', nested: [] });
    expect(hasOrphanShapes(serialize(editor))).toBe(false);
  });
});

describe('list paste placement — nested lists, ordered, plain-bullet uniformity', () => {
  test('a pasted item keeps its own nested list as a child (nested lists preserved)', () => {
    const editor = editorWith(TASK_SEED);
    setCaret(editor, itemParaRange(editor.state.doc, 4).end);

    expect(pasteMarkdown(editor, '- [ ] parent\n  - [ ] child-a\n  - [ ] child-b\n')).toBe(true);

    const items = firstListItems(editor.state.doc);
    expect(items.map((i) => i.text)).toEqual([
      'alpha',
      'bravo',
      'charlie',
      'delta',
      'echo',
      'parent',
    ]);
    expect(items[5]).toEqual({ checked: false, text: 'parent', nested: ['child-a', 'child-b'] });
    expect(hasOrphanShapes(serialize(editor))).toBe(false);
  });

  test('plain-bullet paste at item start splices siblings with no orphan (OP16 control)', () => {
    const editor = editorWith('- alpha\n- bravo\n- charlie');
    setCaret(editor, itemParaRange(editor.state.doc, 2).start);

    expect(pasteMarkdown(editor, '- bravo\n')).toBe(true);

    const items = firstListItems(editor.state.doc);
    expect(items.map((i) => i.text)).toEqual(['alpha', 'bravo', 'bravo', 'charlie']);
    expect(items.every((i) => i.checked === null)).toBe(true);

    const md = serialize(editor);
    expect(md).toContain('- bravo\n- charlie\n');
    expect(hasOrphanShapes(md)).toBe(false);
  });

  test('ordered-list items pasted into a bullet list adopt the target level', () => {
    const editor = editorWith('- alpha\n- bravo\n- charlie');
    setCaret(editor, itemParaRange(editor.state.doc, 2).end);

    expect(pasteMarkdown(editor, '1. one\n2. two\n')).toBe(true);

    expect(firstListItems(editor.state.doc).map((i) => i.text)).toEqual([
      'alpha',
      'bravo',
      'charlie',
      'one',
      'two',
    ]);
    expect(topLevelTypes(editor.state.doc).filter((t) => t === 'list')).toHaveLength(1);
    expect(hasOrphanShapes(serialize(editor))).toBe(false);
  });
});

describe('list paste placement — caret lands after pasted content', () => {
  test('the caret ends inside the last pasted item at its text end', () => {
    const editor = editorWith(TASK_SEED);
    setCaret(editor, itemParaRange(editor.state.doc, 3).start);

    pasteMarkdown(editor, '- [ ] bravo\n- [x] charlie\n');

    const { $from } = editor.state.selection;
    expect($from.parent.textContent).toBe('charlie');
    expect($from.parentOffset).toBe($from.parent.content.size);
  });
});

describe('list paste placement — closed-slice path preserved for non-list / non-list-caret', () => {
  test('list content pasted outside any list keeps the closed-slice behavior', () => {
    const editor = editorWith('plain paragraph');
    setCaret(editor, 1);

    expect(pasteMarkdown(editor, '- [ ] one\n- [ ] two\n')).toBe(true);

    expect(firstListItems(editor.state.doc).map((i) => i.text)).toEqual(['one', 'two']);
    expect(hasOrphanShapes(serialize(editor))).toBe(false);
  });
});

describe('list paste placement — containers never opened (FR5 / QA-006)', () => {
  test('a copied block component pasted at a paragraph caret preserves descriptor identity', () => {
    const editor = editorWith('before');
    setCaret(editor, 3);

    expect(pasteMarkdown(editor, '<Callout>\n\nnote\n\n</Callout>\n')).toBe(true);

    let component: ProseMirrorNode | null = null;
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'jsxComponent') component = node;
      return true;
    });
    expect(component).not.toBeNull();
    expect(serialize(editor)).toContain('<Callout>');
    expect((component as unknown as ProseMirrorNode).attrs.componentName).toBe('Callout');
  });

  test('a copied component with the caret in a list item does not trigger the list splice', () => {
    const editor = editorWith(TASK_SEED);
    setCaret(editor, itemParaRange(editor.state.doc, 3).start);

    expect(pasteMarkdown(editor, '<Callout>\n\nnote\n\n</Callout>\n')).toBe(true);

    let component: ProseMirrorNode | null = null;
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'jsxComponent') component = node;
      return true;
    });
    expect(component).not.toBeNull();
    expect((component as unknown as ProseMirrorNode).attrs.componentName).toBe('Callout');
  });
});

describe('list paste placement — payload and guard edges', () => {
  test('a payload of two separate lists splices every item as a sibling, in payload order', () => {
    const editor = editorWith(TASK_SEED);
    setCaret(editor, itemParaRange(editor.state.doc, 3).start);

    expect(pasteMarkdown(editor, '- [ ] one\n\n1. two\n')).toBe(true);

    const items = firstListItems(editor.state.doc);
    expect(items.map((i) => i.text)).toEqual([
      'alpha',
      'bravo',
      'charlie',
      'one',
      'two',
      'delta',
      'echo',
    ]);
    expect(items[3]?.checked).toBe(false);
    expect(items[4]?.checked).toBeNull();
    expect(topLevelTypes(editor.state.doc).filter((t) => t === 'list')).toHaveLength(1);
    expect(hasOrphanShapes(serialize(editor))).toBe(false);
  });

  test('paste at the start of a nested item splices siblings at the nested level', () => {
    const editor = editorWith('- [ ] parent\n  - [ ] childA\n  - [ ] childB');
    setCaret(editor, itemParaRange(editor.state.doc, 2).start);

    expect(pasteMarkdown(editor, '- [ ] new\n')).toBe(true);

    const items = firstListItems(editor.state.doc);
    expect(items.map((i) => i.text.startsWith('parent'))).toEqual([true]);
    expect(items[0]?.nested).toEqual(['childA', 'new', 'childB']);
    expect(hasOrphanShapes(serialize(editor))).toBe(false);
  });

  test.each([
    {
      where: 'the words of one item',
      page: TASK_SEED,
      select: ['delta', 'delta'],
      becomes: '- [ ] alpha\n- [ ] bravo\n- [x] charlie\n- [ ] pasted\n- [ ] echo\n',
    },
    {
      where: 'the middle of a word',
      page: '- alpha\n- delta',
      select: ['l', 't'],
      from: 'delta',
      becomes: '- alpha\n- de\n- [ ] pasted\n- a\n',
    },
    {
      where: 'words that run from one item into another',
      page: '- alpha\n- bravo\n- charlie\n- delta',
      select: ['avo', 'char'],
      becomes: '- alpha\n- br\n- [ ] pasted\n- lie\n- delta\n',
    },
    {
      where: 'the words of an item with items under it',
      page: '- alpha\n- parent\n  - child\n- echo',
      select: ['parent', 'parent'],
      becomes: '- alpha\n- [ ] pasted\n  - child\n- echo\n',
    },
    {
      where: 'the words of a nested item',
      page: '- parent\n  - child\n  - other',
      select: ['child', 'child'],
      becomes: '- parent\n  - [ ] pasted\n  - other\n',
    },
    {
      where: 'the first paragraph of an item with two',
      page: '- alpha\n- one\n\n  two\n- echo',
      select: ['one', 'one'],
      becomes: '- alpha\n- [ ] pasted\n\n  two\n- echo\n',
    },
    {
      where: 'the second paragraph of an item with three',
      page: '- one\n\n  two\n\n  three\n- echo',
      select: ['two', 'two'],
      becomes: '- one\n- [ ] pasted\n\n  three\n- echo\n',
    },
    {
      where: 'the last word of an item written as a heading',
      page: '- # some parent\n- echo',
      select: ['parent', 'parent'],
      becomes: '- # some\n- [ ] pasted\n- echo\n',
    },
    {
      where: 'an item written as a heading, with items under it',
      page: '- # parent\n  - child\n- echo',
      select: ['parent', 'parent'],
      becomes: '- [ ] pasted\n  - child\n- echo\n',
    },
  ])(
    'an item pasted over $where takes their place and leaves no empty item',
    ({ page, select, from, becomes }) => {
      const editor = editorWith(page);
      const { doc } = editor.state;
      const start = textStart(doc, select[0], from);
      const end = textStart(doc, select[1], from) + select[1].length;
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, start, end)));

      expect(pasteMarkdown(editor, '- [ ] pasted\n')).toBe(true);
      expect(serialize(editor)).toBe(becomes);
      expect(editor.state.selection.$from.parent.textContent).toBe('pasted');
    },
  );

  test.each([
    {
      where: 'a quote',
      page: '- intro\n\n  > some old words',
      becomes: (rest: string) => `- intro\n\n  > some\n  >\n  > - pasted\n  >\n  > ${rest}\n`,
    },
    {
      where: 'a heading',
      page: '- intro\n\n  ## some old words',
      becomes: (rest: string) => `- intro\n\n  ## some\n\n  - pasted\n\n  ## ${rest}\n`,
    },
    {
      where: 'a table cell',
      page: '- intro\n\n  | some old words | b |\n  | --- | --- |\n  | c | d |',
      becomes: (rest: string) =>
        `- intro\n\n  | some <br />- pasted<br />${rest} | b |\n  | --- | --- |\n  | c | d |\n`,
    },
  ])(
    'an item pasted in $where of another item goes in there and leaves that item whole',
    ({ page, becomes }) => {
      for (const { over, rest } of [
        { over: 'old ', rest: 'words' },
        { over: '', rest: 'old words' },
      ]) {
        const editor = editorWith(page);
        const { doc } = editor.state;
        const start = textStart(doc, 'old');
        editor.view.dispatch(
          editor.state.tr.setSelection(TextSelection.create(doc, start, start + over.length)),
        );

        expect(pasteMarkdown(editor, '- pasted\n')).toBe(true);
        expect(() => editor.state.doc.check()).not.toThrow();
        expect(serialize(editor)).toBe(becomes(rest));
      }
    },
  );

  test('an item pasted over words that run from an item into a quote below keeps the rest of both', () => {
    const editor = editorWith('- some old\n\n> new words');
    const { doc } = editor.state;
    const start = textStart(doc, 'old');
    const end = textStart(doc, 'words');
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, start, end)));

    expect(pasteMarkdown(editor, '- pasted\n')).toBe(true);
    expect(() => editor.state.doc.check()).not.toThrow();
    expect(serialize(editor)).toBe('- some\n  - pasted\n\n> words\n');
  });

  test.each(['parent', '# parent'])(
    'an item pasted at the end of "- %s", with items under it, goes between them, with no empty item',
    (parent) => {
      const editor = editorWith(`- ${parent}\n  - child\n- echo`);
      setCaret(editor, textStart(editor.state.doc, 'parent') + 'parent'.length);

      expect(pasteMarkdown(editor, '- pasted\n')).toBe(true);
      expect(serialize(editor)).toBe(`- ${parent}\n- pasted\n  - child\n- echo\n`);
      expect(editor.state.selection.$from.parent.textContent).toBe('pasted');
    },
  );

  test.each(['parent', '# parent'])(
    'a heading pasted at the end of "- %s", with items under it, leaves no empty item',
    (parent) => {
      const editor = editorWith(`- ${parent}\n  - child\n- echo`);
      setCaret(editor, textStart(editor.state.doc, 'parent') + 'parent'.length);

      expect(pasteMarkdown(editor, '## pasted')).toBe(true);
      expect(() => editor.state.doc.check()).not.toThrow();
      expect(serialize(editor)).toBe(`- ${parent}\n\n## pasted\n\n- child\n- echo\n`);
    },
  );

  test('an item pasted on the cleared line of an item keeps the items under it', () => {
    const editor = editorWith('- parent\n  - child\n- echo');
    const start = textStart(editor.state.doc, 'parent');
    editor.view.dispatch(editor.state.tr.delete(start, start + 'parent'.length));
    setCaret(editor, start);

    expect(pasteMarkdown(editor, '- pasted\n')).toBe(true);
    expect(serialize(editor)).toBe('- pasted\n  - child\n- echo\n');
  });

  test.each([
    { pasted: '- pasted', becomes: '- # one\n- pasted\n- # two\n' },
    { pasted: '## pasted', becomes: '- # one\n\n## pasted\n\n- # two\n' },
  ])(
    '"$pasted" in the middle of an item written as a heading splits that item in two',
    ({ pasted, becomes }) => {
      const editor = editorWith('- # one two');
      setCaret(editor, textStart(editor.state.doc, 'two'));

      expect(pasteMarkdown(editor, pasted)).toBe(true);
      expect(() => editor.state.doc.check()).not.toThrow();
      expect(serialize(editor)).toBe(becomes);
    },
  );

  test.each(['- top\n  - one two\n\n  below', '- top\n  - mid\n    - one two\n\n  below'])(
    'a heading pasted in a nested item with text below its list leaves a page the editor accepts: %j',
    (page) => {
      const editor = editorWith(page);
      const { textContent } = editor.state.doc;
      setCaret(editor, textStart(editor.state.doc, 'two'));

      expect(pasteMarkdown(editor, '## pasted')).toBe(true);
      expect(() => editor.state.doc.check()).not.toThrow();
      expect(editor.state.doc.textContent).toBe(textContent.replace('two', 'pastedtwo'));
    },
  );

  test.each(['![x](y.png)', '## heading', '> quote'])(
    'an item pasted on the empty first line of an item written as "%s" goes above it',
    (block) => {
      const editor = editorWith(`- ${block}\n- echo`);
      setCaret(editor, itemParaRange(editor.state.doc, 0).start);

      expect(pasteMarkdown(editor, '- pasted\n')).toBe(true);
      expect(serialize(editor)).toBe(`- pasted\n- ${block}\n- echo\n`);
    },
  );
});
