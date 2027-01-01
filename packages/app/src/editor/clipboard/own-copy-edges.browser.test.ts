import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { CellSelection, cellAround } from '@tiptap/pm/tables';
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

const renamed = (clipboard: DataTransfer) => {
  const html = clipboard.getData('text/html');
  clipboard.setData('text/html', html.replace(/data-ok-copy="[^"]+"/, 'data-ok-copy="unknown"'));
};

async function pasted(
  source: string,
  select: Place,
  target: string,
  place: Place,
  onTheWay?: (clipboard: DataTransfer) => void,
) {
  const from = await mountClipboardEditor(source);
  from.view.focus();
  select(from);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(from, 'copy', clipboard);
  onTheWay?.(clipboard);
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
  ['Pack **maps**.', 'a heading', '### Dates', 'Dates'],
  ['Pack [maps](https://example.org).', 'a heading', '### Dates', 'Dates'],
  ['Pack **maps**.', 'a line', 'Next dates', 'Next'],
  ['`Pack maps`', 'a line', 'Next dates', 'Next'],
])('the line "%s" copied down to a heading stands alone before %s', async (...row) => {
  const [line, _before, target, words] = row;
  const { saved } = await pasted(
    `${line}\n\n## Costs`,
    range(startOf('Pack'), startOf('Costs')),
    target,
    caretAt(startOf(words)),
  );
  expect(saved).toBe(`${line}\n\n${target}\n`);
});

test('the last words of a line copied down to a heading stand alone before another heading', async () => {
  const { saved } = await pasted(
    'Pack maps.\n\n## Costs',
    range(startOf('maps'), startOf('Costs')),
    '### Dates',
    caretAt(startOf('Dates')),
  );
  expect(saved).toBe('maps.\n\n### Dates\n');
});

test.each([
  ['**New York**', 'a sentence', 'Flights to resume.', 'Flights to **New York**resume.\n'],
  [
    '**New York**',
    'a cell',
    '| resume. |\n| - |\n| x |',
    '| **New York**resume. |\n| - |\n| x |\n',
  ],
  ['New York', 'a sentence', 'Flights to resume.', 'Flights to New York\n\nresume.\n'],
])('"%s" selected down to the next heading goes on the line of %s', async (...row) => {
  const [line, _where, target, expected] = row;
  const { saved } = await pasted(
    `${line}\n\n## Costs`,
    range(startOf('New'), startOf('Costs')),
    target,
    caretAt(startOf('resume')),
  );
  expect(saved).toBe(expected);
});

test('a line selected down to the next heading goes on at the end of a sentence', async () => {
  const { saved } = await pasted(
    'New York\n\n## Costs',
    range(startOf('New'), startOf('Costs')),
    'Flights:',
    caretAt(endOf('Flights:')),
  );
  expect(saved).toBe('Flights:New York\n');
});

test.each([
  ['a line', 'Run this.\n\nThen restart', '```sh\nmake all\n```\n\nThen restart\n'],
  ['a line', 'Run this.\n\n## Then restart', '```sh\nmake all\n```\n\n## Then restart\n'],
  ['an item', '- Run this.\n- Then restart', '- make all\n- Then restart\n'],
])('a command copied from a code block replaces %s with its end in "%s"', async (...row) => {
  const [_what, target, expected] = row;
  const { saved } = await pasted(
    '```sh\nmake all\n```',
    range(startOf('make'), endOf('make all')),
    target,
    range(startOf('Run'), startOf('Then')),
  );
  expect(saved).toBe(expected);
});

function drag(editor: Editor, type: 'dragstart' | 'drop', at: number, dataTransfer: DataTransfer) {
  const { left, top, bottom } = editor.view.coordsAtPos(at);
  const place = { clientX: left, clientY: (top + bottom) / 2 };
  editor.view.dom.dispatchEvent(
    new DragEvent(type, { ...place, bubbles: true, cancelable: true, dataTransfer }),
  );
}

test.each([
  ['Pack maps.', 'page'],
  ['Pack **maps**.', 'page'],
  ['Pack maps.', 'window'],
  ['Pack **maps**.', 'window'],
])(
  'the line "%s" dragged to another %s stands above the heading it is dropped before',
  async (line, where) => {
    layOutEveryBlock();
    const dataTransfer = new DataTransfer();
    const from = await mountClipboardEditor(`${line}\n\n## Costs`);
    from.view.focus();
    range(startOf('Pack'), startOf('Costs'))(from);
    if (where === 'page') drag(from, 'dragstart', textPosition(from, 'Pack'), dataTransfer);
    else dispatchClipboardEvent(from, 'copy', dataTransfer);

    const page = await mountClipboardEditor('### Dates');
    drag(page, 'drop', textPosition(page, 'Dates'), dataTransfer);

    expect(markdown.serialize(page.getJSON())).toBe(`${line}\n\n### Dates\n`);
  },
);

test.each([
  ['an empty line', 'May.\n\n\nJune.', 'May.\n\nmake all\n\nJune.'],
  ['an empty bullet', '- May\n- \n- June', '- May\n- make all\n- June'],
  ['an empty code block', '```sh\n\n```', '```sh\nmake all\n```'],
])('a line dragged from above the next heading onto %s fills it', async (...row) => {
  const [_where, target, expected] = row;
  layOutEveryBlock();
  const editor = await mountClipboardEditor(`make all\n\n## Setup\n\n${target}`);
  editor.view.focus();
  range(startOf('make'), startOf('Setup'))(editor);
  const dataTransfer = new DataTransfer();
  drag(editor, 'dragstart', textPosition(editor, 'make'), dataTransfer);
  drag(editor, 'drop', emptyLine(editor), dataTransfer);

  expect(markdown.serialize(editor.getJSON())).toBe(`## Setup\n\n${expected}\n`);
});

test.each([
  ['a sentence', 'Flights to resume.', 'resume', 'Flights to Pack maps.\n\nresume.'],
  ['code', '```sh\nrun && go\n```', 'run', '```sh\nPack maps.run && go\n```'],
])('a line dragged from above the next heading into %s goes in there', async (...row) => {
  const [_where, target, words, expected] = row;
  layOutEveryBlock();
  const editor = await mountClipboardEditor(`Pack maps.\n\n## Costs\n\n${target}`);
  editor.view.focus();
  range(startOf('Pack'), startOf('Costs'))(editor);
  const dataTransfer = new DataTransfer();
  drag(editor, 'dragstart', textPosition(editor, 'Pack'), dataTransfer);
  drag(editor, 'drop', textPosition(editor, words), dataTransfer);

  expect(markdown.serialize(editor.getJSON())).toBe(`## Costs\n\n${expected}\n`);
});

test.each(['cut', 'copy', 'drag'] as const)(
  'a line selected down to the next heading stays above the destination heading on %s',
  async (action) => {
    layOutEveryBlock();
    const editor = await mountClipboardEditor(
      'Intro.\n\nPack maps.\n\n## Costs\n\nNine.\n\n### Dates\n\nMay.',
    );
    editor.view.focus();
    range(startOf('Pack'), startOf('Costs'))(editor);
    const dataTransfer = new DataTransfer();
    if (action === 'drag') {
      drag(editor, 'dragstart', textPosition(editor, 'maps'), dataTransfer);
      drag(editor, 'drop', textPosition(editor, 'Dates'), dataTransfer);
    } else {
      dispatchClipboardEvent(editor, action, dataTransfer);
      caretAt(startOf('Dates'))(editor);
      dispatchClipboardEvent(editor, 'paste', dataTransfer);
    }

    const original = action === 'copy' ? 'Pack maps.\n\n' : '';
    expect(markdown.serialize(editor.getJSON())).toBe(
      `Intro.\n\n${original}## Costs\n\nNine.\n\nPack maps.\n\n### Dates\n\nMay.\n`,
    );
  },
);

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
  ])('a list item pasted at the start of %s stands above it', async (...row) => {
    const [_what, item, target] = row;
    const { saved } = await pasted(
      `- one\n- ${item}\n- three`,
      blockSelectedByItsHandle('two', 'listItem'),
      target,
      caretAt(startOf('Head')),
    );

    expect(saved).toBe(`- ${item}\n\n${target}\n`);
  });

  test.each([
    ['a checked task', '- one', '- [x] two'],
    ['a parent and child', '- one', '- two\n  - child'],
    ['a numbered item', '1. one', '2. two'],
    ['a task with a comment', '- one', '- [x] two %%keep%%'],
  ])('cutting %s to an empty line keeps the item together', async (_name, first, item) => {
    const editor = await mountClipboardEditor(`${first}\n${item}\n\nstart\n\n\nend`);
    editor.view.focus();
    blockSelectedByItsHandle('two', 'listItem')(editor);
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'cut', clipboard);
    caretAt(emptyLine)(editor);
    dispatchClipboardEvent(editor, 'paste', clipboard);

    expect(markdown.serialize(editor.getJSON())).toBe(`${first}\n\nstart\n\n${item}\n\nend\n`);
  });

  test('cutting a parent to an empty item keeps the child in the same list', async () => {
    const editor = await mountClipboardEditor('- one\n- two\n  - child\n- three\n- \n');
    editor.view.focus();
    blockSelectedByItsHandle('two', 'listItem')(editor);
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'cut', clipboard);
    caretAt(emptyLine)(editor);
    dispatchClipboardEvent(editor, 'paste', clipboard);

    expect(markdown.serialize(editor.getJSON())).toBe('- one\n- three\n- two\n  - child\n');
  });

  test.each<[string, string, Place, string]>([
    ['on an empty line', 'start\n\n\nend', caretAt(emptyLine), 'start\n\n- [x] two\n\nend\n'],
    ['behind a sentence', 'start here', caretAt(endOf('here')), 'start here\n\n- [x] two\n'],
    ['behind an item', '- a\n- b', caretAt(endOf('a')), '- a\n- [x] two\n- b\n'],
  ])('a checked task copied and pasted %s stays a checked task', async (...row) => {
    const [_where, target, place, expected] = row;
    const { saved } = await pasted(
      '- one\n- [x] two',
      blockSelectedByItsHandle('two', 'listItem'),
      target,
      place,
    );

    expect(saved).toBe(expected);
  });

  const manyBelow = `- two${'\n  - child'.repeat(10)}`;

  test.each<[string, string, string, ((clipboard: DataTransfer) => void)?]>([
    ['with many below it', manyBelow, manyBelow],
    ['with many below it from another browser', manyBelow, manyBelow, renamed],
    [
      'with a link written by its label',
      '- two [guide][docs]\n\n[docs]: https://example.com/guide',
      '- two [guide](https://example.com/guide)',
    ],
  ])('an item %s stands beside the item it is pasted behind', async (...row) => {
    const [_what, item, arrived, onTheWay] = row;
    const { saved } = await pasted(
      `- one\n${item}`,
      blockSelectedByItsHandle('two', 'listItem'),
      '- a\n- b',
      caretAt(endOf('a')),
      onTheWay,
    );

    expect(saved).toBe(`- a\n${arrived}\n- b\n`);
  });

  test.each([
    ['a checked task goes into each of them', '- one\n- [x] two', '| - [x] two | - [x] two |'],
    [
      'an item with one below it goes into one of them',
      '- one\n- two\n  - child',
      '|  | - two<br />- child |',
    ],
  ])('pasted over marked cells, %s', async (_what, source, row) => {
    const { saved } = await pasted(
      source,
      blockSelectedByItsHandle('two', 'listItem'),
      '| a | b |\n| - | - |\n| c | d |',
      (editor) => {
        const { doc, tr } = editor.state;
        const [first, last] = ['c', 'd'].map(
          (text) => cellAround(doc.resolve(textPosition(editor, text)))?.pos ?? 0,
        );
        editor.view.dispatch(tr.setSelection(CellSelection.create(doc, first, last)));
      },
    );

    expect(saved).toBe(`| a | b |\n| - | - |\n${row}\n`);
  });

  test.each([
    ['in a list item', '- one\n- two', range(startOf('two'), endOf('two'))],
    [
      'from the end of a heading into an item',
      '## Intro\n\n- two words',
      range(endOf('Intro'), endOf('two')),
    ],
  ])('words marked %s and copied go into the sentence', async (_where, source, words) => {
    const { saved } = await pasted(source, words, 'left right', caretAt(startOf('right')));

    expect(saved).toBe('left tworight\n');
  });

  test('a table is copied as Markdown, and what is pasted over one takes its place', async () => {
    const table = '| a | b |\n| :-- | --: |\n| c | d |';
    const chosen = blockSelectedByItsHandle('c', 'table');
    const editor = await mountClipboardEditor(`one\n\n${table}`);
    editor.view.focus();
    chosen(editor);
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboard);
    expect(clipboard.getData('text/plain')).toBe(`${table}\n`);

    const words = range(startOf('two'), endOf('two'));
    const { saved } = await pasted('two', words, `one\n\n${table}`, chosen);
    expect(saved).toBe('one\n\ntwo\n');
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
