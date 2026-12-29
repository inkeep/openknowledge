import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { textPosition } from '../editor-rig.test-helper';
import { layOutEveryBlock } from '../lay-out-every-block.test-helper';
import { appendToParagraph, applyRemoteChange } from '../pattern-d-provider.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';

type Place = (editor: Editor) => void;
type Position = (editor: Editor) => number;

const startOf =
  (text: string): Position =>
  (editor) =>
    textPosition(editor, text);
const endOf =
  (text: string): Position =>
  (editor) =>
    textPosition(editor, text) + text.length;
const range =
  (from: Position, to: Position): Place =>
  (editor) => {
    const { doc, tr } = editor.state;
    editor.view.dispatch(tr.setSelection(TextSelection.create(doc, from(editor), to(editor))));
  };
const caretAt = (position: Position): Place => range(position, position);
const emptyLine: Position = (editor) => {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found < 0 && node.isTextblock && node.content.size === 0) found = pos + 1;
  });
  return found;
};
const blockSelectedByItsHandle =
  (text: string, type: string): Place =>
  (editor) => {
    const { doc, tr } = editor.state;
    const $text = doc.resolve(textPosition(editor, text));
    let depth = $text.depth;
    while ($text.node(depth).type.name !== type) depth -= 1;
    editor.view.dispatch(tr.setSelection(NodeSelection.create(doc, $text.before(depth))));
  };

async function pasted(source: string, select: Place, target: string, place: Place) {
  const from = await mountClipboardEditor(source);
  from.view.focus();
  select(from);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(from, 'copy', clipboard);
  const page = await mountClipboardEditor(target);
  page.view.focus();
  place(page);
  dispatchClipboardEvent(page, 'paste', clipboard);
  return { page, saved: markdown.serialize(page.getJSON()) };
}

const linesWith = (words: string) => `Alpha ${words}.\n\nBeta ${words}.\n\nGamma three.`;
const lineWithItsEnd = range(startOf('Alpha'), startOf('Beta'));
const fromTheEndOfTheLineBefore: Place = (editor) => {
  const [alpha, beta] = editor.state.doc.children.map(({ nodeSize }) => nodeSize);
  range(
    () => alpha - 1,
    () => alpha + beta - 1,
  )(editor);
};

describe.each([
  ['plain words', 'one', 'one'],
  ['a tag', '#one', '#one'],
  ['a web address', 'https://example.com/one', '<https://example.com/one>'],
])(
  'a line with %s, selected with its line end as Shift and the down key select it',
  (_what, words, inFrontOfLetters) => {
    test.each<[string, string, Place, string]>([
      [
        'the end of a sentence',
        'start here\n\nend here',
        caretAt(endOf('start here')),
        `start hereAlpha ${words}.\n\nend here\n`,
      ],
      ['an empty line', 'start\n\n\nend', caretAt(emptyLine), `start\n\nAlpha ${words}.\n\nend\n`],
      ['an empty page', '', () => {}, `Alpha ${words}.\n`],
      [
        'the end of a list item',
        '- first\n- last',
        caretAt(endOf('first')),
        `- firstAlpha ${words}.\n- last\n`,
      ],
      [
        'the middle of a sentence',
        'left right',
        caretAt(startOf('right')),
        `left Alpha ${inFrontOfLetters}.right\n`,
      ],
    ])('leaves no empty line when pasted at %s', async (_where, target, place, expected) => {
      expect((await pasted(linesWith(words), lineWithItsEnd, target, place)).saved).toBe(expected);
    });

    test.each<[string, string, Place, string]>([
      ['an empty page', '', () => {}, `Beta ${words}.\n`],
      [
        'the start of a heading',
        '## Head',
        caretAt(startOf('Head')),
        `## Beta ${inFrontOfLetters}.Head\n`,
      ],
    ])(
      'leaves nothing empty above %s, selected from the end of the line before',
      async (...row) => {
        const [_where, target, place, expected] = row;
        const { saved } = await pasted(linesWith(words), fromTheEndOfTheLineBefore, target, place);

        expect(saved).toBe(expected);
      },
    );
  },
);

describe.each<[string, string, Position, Position]>([
  ['down to the next heading', 'Intro.\n\n', startOf('Costs'), startOf('Dates')],
  ['from the end of the heading above', '# Plan\n\n', endOf('Plan'), endOf('two')],
])('a section selected %s', (_how, above, from, to) => {
  const source = `${above}## Costs\n\nNine.\n\n- one\n- two\n\n## Dates\n\nMay.`;
  const section = '## Costs\n\nNine.\n\n- one\n- two\n';

  test('brings no empty heading along', async () => {
    const { saved } = await pasted(source, range(from, to), '', () => {});

    expect(saved).toBe(section);
  });

  test('has none in what other programs get', async () => {
    const editor = await mountClipboardEditor(source);
    range(from, to)(editor);
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboard);

    expect(clipboard.getData('text/plain')).toBe(section);
    const { body } = new DOMParser().parseFromString(clipboard.getData('text/html'), 'text/html');
    expect([...body.querySelectorAll('h1, h2')].map((heading) => heading.textContent)).toEqual([
      'Costs',
    ]);
  });
});

test('a section in a callout selected down to the next heading has no empty heading', async () => {
  const editor = await mountClipboardEditor(
    '<Callout type="info">\n  ## Costs\n\n  Nine.\n\n  ## Dates\n\n  May.\n</Callout>',
  );
  range(startOf('Costs'), startOf('Dates'))(editor);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);

  expect(clipboard.getData('text/plain')).toBe('## Costs\n\nNine.\n');
  const { body } = new DOMParser().parseFromString(clipboard.getData('text/html'), 'text/html');
  expect([...body.querySelectorAll('h2')].map((heading) => heading.textContent)).toEqual(['Costs']);
});

test('a section dragged down to the next heading brings none along after somebody else types', async () => {
  layOutEveryBlock();
  const shared = new Y.Doc();
  onTestFinished(() => shared.destroy());
  const editor = await mountClipboardEditor(
    'Intro.\n\n## Costs\n\nNine.\n\n## Dates\n\nMay.',
    null,
    { shared },
  );
  editor.view.focus();
  range(startOf('Costs'), startOf('Dates'))(editor);
  const dataTransfer = new DataTransfer();
  const at = (position: number) => {
    const { left, top, bottom } = editor.view.coordsAtPos(position);
    return { clientX: left, clientY: (top + bottom) / 2, bubbles: true, cancelable: true };
  };
  const { dom } = editor.view;
  dom.dispatchEvent(
    new DragEvent('dragstart', { ...at(textPosition(editor, 'Nine') + 2), dataTransfer }),
  );
  applyRemoteChange(shared, (theirs) =>
    appendToParagraph(theirs.getXmlFragment('default'), 0, ' New.'),
  );
  expect(editor.getText()).toContain('Intro. New.');
  dom.dispatchEvent(new DragEvent('drop', { ...at(endOf('May.')(editor)), dataTransfer }));

  expect(markdown.serialize(editor.getJSON())).toBe(
    'Intro. New.\n\n## Dates\n\nMay.Costs\n\nNine.\n',
  );
});

test('a section cut down to the next heading leaves that heading as it was', async () => {
  const editor = await mountClipboardEditor('Intro.\n\n## Costs\n\nNine.\n\n### Dates\n\nMay.');
  editor.view.focus();
  range(startOf('Costs'), startOf('Dates'))(editor);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'cut', clipboard);

  expect(clipboard.getData('text/plain')).toBe('## Costs\n\nNine.\n');
  expect(markdown.serialize(editor.getJSON())).toBe('Intro.\n\n### Dates\n\nMay.\n');
});

test.each([
  ['a line', 'next line', 'next line'],
  ['a heading', '## Next', 'Next'],
])(
  'a section copied down to the next heading stands above %s it is pasted before',
  async (...row) => {
    const [_what, target, words] = row;
    const plan = '## Costs\n\nNine.\n\n## Dates\n\nMay.';
    const place = caretAt(startOf(words));
    const { saved } = await pasted(plan, range(startOf('Costs'), startOf('Dates')), target, place);

    expect(saved).toBe(`## Costs\n\nNine.\n\n${target}\n`);
  },
);

describe('part of a long page, copied to where a block starts or ends', () => {
  const page = (topic: string, end: string) =>
    `One ${topic}.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.\n\n${end}`;
  const pastedBeforeALine = (topic: string, end: string, to: Position) =>
    pasted(page(topic, end), range(startOf('One'), to), 'next line', caretAt(startOf('next line')));

  test.each([
    ['the start of a list', '- first\n- second', startOf('first')],
    ['the start of the next list item', '- first\n- second', startOf('second')],
    ['the start of a quote', '> first\n>\n> second', startOf('first')],
    ['the start of a heading', '## first', startOf('first')],
    ['the line under a rule', '---\n\nsecond', startOf('second')],
  ])('with a tag it is pasted before a line as without one: down to %s', async (...row) => {
    const [_where, end, to] = row;
    const withTag = await pastedBeforeALine('#topic', end, to);
    const without = await pastedBeforeALine('topic', end, to);

    expect(withTag.saved.replace('#topic', 'topic')).toBe(without.saved);
    expect(withTag.page.state.doc.lastChild?.textContent).toBe('next line');
  });

  test.each([
    ['a code block', '```\nfirst\n```'],
    ['a callout', '<Callout type="info">\n  first\n</Callout>'],
  ])('%s copied with its line end stays whole and leaves the line below alone', async (...row) => {
    const [_what, block] = row;

    const { saved } = await pastedBeforeALine('#topic', `${block}\n\nsecond`, startOf('second'));

    expect(saved).toBe(`${page('#topic', block)}\n\nnext line\n`);
  });

  describe.each(['#topic', 'topic'])('from the end of a line, with %s after it', (topic) => {
    test('a list continues the list it is pasted into', async () => {
      const { saved } = await pasted(
        `- zero\n- first ${topic}\n- second\n\n${page('more', 'Last.')}`,
        range(endOf('zero'), endOf('Last.')),
        '- one\n- two',
        caretAt(endOf('one')),
      );

      expect(saved).toBe(
        `- one\n- first ${topic}\n- second\n\n${page('more', 'Last.')}\n\n- two\n`,
      );
    });

    test('the next line of a quote goes on in the sentence it is pasted into', async () => {
      const { saved } = await pasted(
        `> zero\n>\n> first ${topic}\n\n${page('more', 'Last.')}`,
        range(endOf('zero'), endOf('Last.')),
        'left right',
        caretAt(startOf('right')),
      );

      expect(saved).toBe(`left first ${topic}\n\n${page('more', 'Last.')}right\n`);
    });
  });
});

test('a callout copied with its line end into a sentence stays a callout', async () => {
  const { page } = await pasted(
    '<Callout type="tip">\n\nfirst\n\n%%\nnote\n%%\n\nlast\n\n</Callout>\n\nsecond',
    range(startOf('first'), startOf('second')),
    'left right',
    caretAt(startOf('right')),
  );

  const blocks = page.state.doc.children.map(({ type }) => type.name);
  expect(blocks).toEqual(['paragraph', 'jsxComponent', 'paragraph']);
});

describe('a block selected by its handle', () => {
  test.each([
    ['a heading', 'two', '## Head'],
    ['an underlined heading', 'two', 'Head\n==='],
    ['a heading, when it holds a web address,', 'two https://example.com', '## Head'],
  ])('a list item pasted at the start of %s leaves no empty heading', async (...row) => {
    const [_what, item, target] = row;
    const { page } = await pasted(
      `- one\n- ${item}\n- three`,
      blockSelectedByItsHandle('two', 'listItem'),
      target,
      caretAt(startOf('Head')),
    );

    expect(page.getText()).toBe(`${item}\n\nHead`);
  });

  test('a list item pasted on an empty line takes its place', async () => {
    const { page } = await pasted(
      '- one\n- two\n- three',
      blockSelectedByItsHandle('two', 'listItem'),
      'start\n\n\nend',
      caretAt(emptyLine),
    );

    expect(page.getText()).toBe('start\n\ntwo\n\nend');
  });

  test('a paragraph pasted into its own page keeps its footnote a footnote', async () => {
    const source = 'Alpha[^1] beta.\n\nMore words.\n\n[^1]: The note.';
    const { page } = await pasted(
      source,
      blockSelectedByItsHandle('Alpha', 'paragraph'),
      source,
      caretAt(endOf('More words.')),
    );

    let marks = 0;
    page.state.doc.descendants((node) => {
      if (node.type.name === 'footnoteReference') marks += 1;
    });
    expect(marks).toBe(2);
  });
});

test.each([
  ['mathInline', 'Speed $v=t$ here.', 'Try $v=t$ again.\n'],
  ['footnoteReference', 'Rate[^1] now.\n\n[^1]: Price details.', 'Try [^1] again.\n'],
])('a selected %s replaces a word inside a sentence', async (type, source, expected) => {
  const { saved } = await pasted(
    source,
    (editor) => {
      const { doc, tr } = editor.state;
      doc.descendants((node, pos) => {
        if (node.type.name === type)
          editor.view.dispatch(tr.setSelection(NodeSelection.create(doc, pos)));
      });
    },
    'Try this again.',
    range(startOf('this'), endOf('this')),
  );

  expect(saved).toBe(expected);
});
