import { describe, expect, test } from 'vitest';
import { mergeTextLines } from './text-line-merge.ts';

const WORK = 4_000_000;

const WORDS = { joinsWords: true };

describe('mergeTextLines', () => {
  test('disjoint line edits merge with every untouched byte kept, CRLF, tabs and no final newline included', () => {
    const base =
      'def a():\r\n\treturn 1\r\n\r\ndef b():\r\n\treturn 2\r\n\r\ndef c():\r\n\treturn 3';
    const ours =
      'def a():\r\n\treturn 10\r\n\r\ndef b():\r\n\treturn 2\r\n\r\ndef c():\r\n\treturn 3';
    const theirs =
      'def a():\r\n\treturn 1\r\n\r\ndef b():\r\n\treturn 2\r\n\r\ndef c():\r\n\treturn 30';

    expect(mergeTextLines(base, ours, theirs, WORK, WORDS)).toEqual({
      kind: 'merged',
      text: 'def a():\r\n\treturn 10\r\n\r\ndef b():\r\n\treturn 2\r\n\r\ndef c():\r\n\treturn 30',
      lineCount: 8,
    });
  });

  test('edits to the same line are a conflict carrying each side of the region', () => {
    const base = 'name: app\nversion: 1\nport: 80\nhost: a\nmode: dev\n';
    const ours = 'name: app\nversion: 1\nport: 8080\nhost: a\nmode: dev\n';
    const theirs = 'name: app\nversion: 1\nport: 9090\nhost: a\nmode: dev\n';

    expect(mergeTextLines(base, ours, theirs, WORK, WORDS)).toEqual({
      kind: 'conflicts',
      text: ours,
      losesTheirs: true,
      conflicts: [
        { baseLine: 2, base: 'port: 80\n', ours: 'port: 8080\n', theirs: 'port: 9090\n' },
      ],
    });
  });

  test('a conflict on one line leaves the edits both sides made to other lines in the text', () => {
    const base = 'name: app\nversion: 1\nport: 80\nhost: a\nmode: dev\n';
    const ours = 'name: mine\nversion: 1\nport: 8080\nhost: a\nmode: dev\n';
    const theirs = 'name: app\nversion: 1\nport: 9090\nhost: a\nmode: live\n';

    expect(mergeTextLines(base, ours, theirs, WORK, WORDS)).toMatchObject({
      kind: 'conflicts',
      text: 'name: mine\nversion: 1\nport: 8080\nhost: a\nmode: live\n',
      losesTheirs: true,
    });
  });

  test('a run of touching lines keeps each side on the lines only it changed', () => {
    expect(
      mergeTextLines('a\nb\nc\nd\n', 'a\nB\nC\nd\n', 'a\nb\nc2\nD\n', WORK, WORDS),
    ).toMatchObject({
      kind: 'conflicts',
      text: 'a\nB\nC\nD\n',
      losesTheirs: true,
    });
  });

  test.each([
    {
      change: 'a line renamed right above one added here',
      base: 'graph TD\n  A-->B\n  B-->Ship\n',
      ours: 'graph TD\n  A-->B\n  B-->Ship\n  B-->Notes\n',
      theirs: 'graph TD\n  A-->B\n  B-->Ship on Friday\n',
      text: 'graph TD\n  A-->B\n  B-->Ship on Friday\n  B-->Notes\n',
    },
    {
      change: 'a line added right under one changed here',
      base: 'a\nb\nc\n',
      ours: 'a\nB\nc\n',
      theirs: 'a\nb\nx\nc\n',
      text: 'a\nB\nx\nc\n',
    },
    {
      change: 'a line added at the very top, above one changed here',
      base: 'a\nb\n',
      ours: 'A\nb\n',
      theirs: 'x\na\nb\n',
      text: 'x\nA\nb\n',
    },
    {
      change: 'a line added above and another removed below one changed here',
      base: 'x = 1\ny = 2\nz = 3\n',
      ours: 'x = 10\ny = 2\nz = 3\n',
      theirs: 'w = 0\nx = 1\nz = 3\n',
      text: 'w = 0\nx = 10\nz = 3\n',
    },
    {
      change: 'a line moved past the ones changed here',
      base: 'a\nb\nc\n',
      ours: 'a\nB\nC\n',
      theirs: 'b\nc\na\n',
      text: 'B\nC\na\n',
    },
    {
      change: 'a line added under a last line without a line break, renamed there',
      base: 'a\nb',
      ours: 'a\nb\nc',
      theirs: 'a\nB',
      text: 'a\nB\nc',
    },
    {
      change: 'lines added by both under a last line without a line break',
      base: 'a\r\nb',
      ours: 'a\r\nb\r\nc',
      theirs: 'a\r\nb\r\nd',
      text: 'a\r\nb\r\nc\r\nd',
    },
    {
      change: 'the same line added by both, with a last line break only there',
      base: 'a\nb',
      ours: 'a\nb\nc',
      theirs: 'a\nb\nc\n',
      text: 'a\nb\nc\n',
    },
    {
      change: 'a last line typed further here, given a line break there',
      base: 'a\nb',
      ours: 'a\nbc',
      theirs: 'A\nb\n',
      text: 'A\nbc',
    },
    {
      change: 'a last line typed further there, given a line break here',
      base: 'a\nb',
      ours: 'A\nb\n',
      theirs: 'a\nbc',
      text: 'A\nbc',
    },
    {
      change: 'another label of the line renamed here',
      base: 'graph TD\n  A[Dock intake]-->B[Seal cargo]\n',
      ours: 'graph TD\n  A[Gate intake]-->B[Seal cargo]\n',
      theirs: 'graph TD\n  A[Dock intake]-->B[Dock audit]\n',
      text: 'graph TD\n  A[Gate intake]-->B[Dock audit]\n',
    },
    {
      change: 'another label of the line renamed here, with lines added around it',
      base: 'graph TD\n  A[Dock intake] --> B[Seal cargo]\n',
      ours: 'graph TD\n  A[Gate intake] --> B[Seal cargo]\n',
      theirs: 'graph TD\n  N --> A\n  A[Dock intake] --> B[Dock audit]\n  B --> C[Seal the gate]\n',
      text: 'graph TD\n  N --> A\n  A[Gate intake] --> B[Dock audit]\n  B --> C[Seal the gate]\n',
    },
    {
      change: 'the start of a long line rewritten, its end typed further here',
      base: 'We ship on Friday. Then we',
      ours: 'We ship on Friday. Then we rest',
      theirs: 'They ship on Monday. Then we',
      text: 'They ship on Monday. Then we rest',
    },
    {
      change: 'the word right behind one typed here',
      base: 'We ship Friday\n',
      ours: 'We ship on Friday\n',
      theirs: 'We ship Monday\n',
      text: 'We ship on Monday\n',
    },
    {
      change: 'the word behind which one typed on with a comma here',
      base: 'We ship on Friday\n',
      ours: 'We ship on Friday, then we rest\n',
      theirs: 'We ship on Monday\n',
      text: 'We ship on Monday, then we rest\n',
    },
    {
      change: 'the last word of a Chinese sentence whose first word is changed here',
      base: '北京欢迎你\n',
      ours: '上海欢迎你\n',
      theirs: '北京欢迎您\n',
      text: '上海欢迎您\n',
    },
    {
      change: 'lines added by both to an empty file',
      base: '',
      ours: 'mine',
      theirs: 'theirs',
      text: 'mine\ntheirs',
    },
    {
      change: 'lines added by both at the top of a file with a byte order mark',
      base: '\uFEFFa\nb\n',
      ours: '\uFEFFx\na\nb\n',
      theirs: '\uFEFFy\na\nb\n',
      text: '\uFEFFx\ny\na\nb\n',
    },
  ])('$change: both stay', ({ base, ours, theirs, text }) => {
    expect(mergeTextLines(base, ours, theirs, WORK, WORDS)).toMatchObject({
      kind: 'conflicts',
      text,
      losesTheirs: false,
    });
  });

  test.each([
    {
      change: 'one version number changed in two places',
      base: 'a\nversion: 1.2.3\nb\n',
      ours: 'a\nversion: 1.2.4\nb\n',
      theirs: 'a\nversion: 1.3.3\nB\n',
      text: 'a\nversion: 1.2.4\nB\n',
    },
    {
      change: 'one price changed at both ends',
      base: 'Total: $1,234,567\n',
      ours: 'Total: $2,234,567\n',
      theirs: 'Total: $1,234,890\n',
      text: 'Total: $2,234,567\n',
    },
    {
      change: 'one path changed at both ends',
      base: 'open C:\\old\\a.txt\n',
      ours: 'open D:\\old\\a.txt\n',
      theirs: 'open C:\\old\\b.txt\n',
      text: 'open D:\\old\\a.txt\n',
    },
    {
      change: 'a phone number with only digits between the two changes',
      base: 'Call 202 555 0123\n',
      ours: 'Call 303 555 0123\n',
      theirs: 'Call 202 555 0145\n',
      text: 'Call 303 555 0123\n',
    },
    {
      change: 'both halves of one emoji',
      base: 'Pilot 👨‍🚀\n',
      ours: 'Pilot 👩‍🚀\n',
      theirs: 'Pilot 👨‍🔬\n',
      text: 'Pilot 👩‍🚀\n',
    },
    {
      change: 'the year of a Chinese date here and its day there',
      base: '2026年12月30日\n',
      ours: '2027年12月30日\n',
      theirs: '2026年12月31日\n',
      text: '2027年12月30日\n',
    },
    {
      change: 'one word replaced by both, and another one there',
      base: 'We ship boxes on Friday\n',
      ours: 'We ship crates on Friday\n',
      theirs: 'We ship crate on Monday\n',
      text: 'We ship crates on Friday\n',
    },
    {
      change: 'another word, in a copy that holds half of a word typed here',
      base: 'We ship on Friday if all is\n',
      ours: 'We ship on Friday if all is safe\n',
      theirs: 'We ship on Monday if all is sa\n',
      text: 'We ship on Monday if all is safe\n',
    },
    {
      change: 'another word, in a copy that holds half of a word typed right before one',
      base: 'Review the shipment on Friday',
      ours: 'Review the safshipment on Friday',
      theirs: 'Review the sashipment on Monday',
      text: 'Review the safshipment on Monday',
    },
    {
      change: 'one line replaced by two here',
      base: 'a\nb\nc\nd\n',
      ours: 'a\nb1\nb2\nc\nd\n',
      theirs: 'a\nB\nC\nD\n',
      text: 'a\nb1\nb2\nc\nd\n',
    },
    {
      change: 'a function removed there, and one added where a line is changed here',
      base: 'function a() {\n}\nm1\nm2\nm3\nx = 1\n',
      ours: 'function a() {\n}\nm1\nm2\nm3\nx = 10\n',
      theirs: 'm1\nm2\nm3\nfunction b() {\n}\n',
      text: 'm1\nm2\nm3\nx = 10\n',
    },
    {
      change: 'a function moved there, and a bracket added where a line is changed here',
      base: 'function a() {\n  one();\n}\nm1\nm2\nm3\nm4\nn\nx = 1\n',
      ours: 'function a() {\n  one();\n}\nm1\nm2\nm3\nm4\nn\nx = 10\n',
      theirs: 'm1\nm2\nm3\nm4\nfunction a() {\n  one();\n}\nn\nif (y) {\n}\n',
      text: 'm1\nm2\nm3\nm4\nfunction a() {\n  one();\n}\nn\nx = 10\n',
    },
    {
      change: 'a last line typed further here, missing there',
      base: 'a\nb\nc',
      ours: 'a\nb\ncd',
      theirs: 'A\nb\n',
      text: 'A\nb\ncd',
    },
    {
      change: 'the only line changed here and removed there',
      base: 'a',
      ours: 'b',
      theirs: '',
      text: 'b',
    },
  ])('$change: ours wins where both changed lines', ({ base, ours, theirs, text }) => {
    expect(mergeTextLines(base, ours, theirs, WORK, WORDS)).toMatchObject({
      kind: 'conflicts',
      text,
      losesTheirs: true,
    });
  });

  test.each([
    {
      move: 'into the lines replaced here',
      base: 'a\nb\nc\nd\n',
      ours: 'a\nb\nX\n',
      theirs: 'b\nc\na\nd\n',
    },
    {
      move: 'past a line kept here, with another line break',
      base: 'a\rb\rc',
      ours: 'c',
      theirs: 'a\rc\nb',
    },
    {
      move: 'in exchange for the line changed here',
      base: 'a\nm1\nm2\nx\n',
      ours: 'a\nm1\nm2\nX\n',
      theirs: 'x\nm1\nm2\na\n',
    },
    {
      move: 'out of the lines changed here',
      base: 'function a() {\n  one();\n}\nm1\nm2\nm3\n',
      ours: 'function a() {\n  one(1);\n}\nm1\nm2\nm3\n',
      theirs: 'm1\nm2\nm3\nfunction a() {\n  one();\n}\n',
    },
  ])('a line moved there $move: ours stays whole', ({ base, ours, theirs }) => {
    expect(mergeTextLines(base, ours, theirs, WORK, WORDS)).toMatchObject({
      kind: 'conflicts',
      text: ours,
      losesTheirs: true,
    });
  });

  test.each([
    {
      change: 'a word typed on, behind whose first letters stands a semicolon there',
      base: 'sto\n',
      ours: 'store(re)\n',
      theirs: 'sto;\n',
    },
    {
      change: 'a word typed behind a comma that is gone there',
      base: "show('ab', );\n",
      ours: "show('ab', x);\n",
      theirs: 'show("ab");\n',
    },
    {
      change: 'a line typed on an empty line that is gone there',
      base: 'start()\n\narchive()\n',
      ours: 'start()\n# store\narchive()\n',
      theirs: 'start()\narchive()\n',
    },
    {
      change: 'a line typed on an empty line that is gone there, with Windows line ends',
      base: 'start()\r\n\r\narchive()\r\n',
      ours: 'start()\r\n# store\r\narchive()\r\n',
      theirs: 'start()\r\narchive()\r\n',
    },
    {
      change: 'a line typed on an empty line that is gone there, and the next line changed there',
      base: 'open()\n\nclose()\n',
      ours: 'open()\ncommit()\nclose()\n',
      theirs: 'open()\ndisconnect()\n',
    },
    {
      change: 'words typed behind a word that is another one there',
      base: 'Buy some milk\n',
      ours: 'Buy some milk today\n',
      theirs: 'Buy fresh milk\n',
    },
  ])('$change: without joining words the lines typed here stay as they are', (row) => {
    expect(
      mergeTextLines(row.base, row.ours, row.theirs, WORK, { joinsWords: false }),
    ).toMatchObject({ kind: 'conflicts', text: row.ours, losesTheirs: true });
  });

  test('a byte order mark on an untouched first line survives a merge', () => {
    const base = '\uFEFF{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n';
    const ours = '\uFEFF{\n  "a": 10,\n  "b": 2,\n  "c": 3\n}\n';
    const theirs = '\uFEFF{\n  "a": 1,\n  "b": 2,\n  "c": 30\n}\n';

    expect(mergeTextLines(base, ours, theirs, WORK, WORDS)).toEqual({
      kind: 'merged',
      text: '\uFEFF{\n  "a": 10,\n  "b": 2,\n  "c": 30\n}\n',
      lineCount: 5,
    });
  });

  test('nested YAML indentation and untouched mixed line endings are kept byte for byte', () => {
    const base = 'root:\r\n  child:\n    - one\r\n    - two\n  other: x\r\nlast: y\n';
    const ours = 'root:\r\n  child:\n    - uno\r\n    - two\n  other: x\r\nlast: y\n';
    const theirs = 'root:\r\n  child:\n    - one\r\n    - two\n  other: x\r\nlast: z\n';

    expect(mergeTextLines(base, ours, theirs, WORK, WORDS)).toEqual({
      kind: 'merged',
      text: 'root:\r\n  child:\n    - uno\r\n    - two\n  other: x\r\nlast: z\n',
      lineCount: 6,
    });
  });

  test('the same change made on both sides merges as that change', () => {
    const base = 'graph TD\n  A --> B\n  B --> C\n';
    const both = 'graph TD\n  A --> B\n  B --> D\n';

    expect(mergeTextLines(base, both, both, WORK, WORDS)).toEqual({
      kind: 'merged',
      text: both,
      lineCount: 3,
    });
  });

  test('a deletion on one side and an insertion on the other both land', () => {
    const base = 'all:\n\tbuild\n\nbuild:\n\tcc main.c\n\nclean:\n\trm -f main\n';
    const ours = 'all:\n\tbuild\n\nbuild:\n\tcc main.c\n';
    const theirs = 'all:\n\tbuild test\n\nbuild:\n\tcc main.c\n\nclean:\n\trm -f main\n';

    expect(mergeTextLines(base, ours, theirs, WORK, WORDS)).toEqual({
      kind: 'merged',
      text: 'all:\n\tbuild test\n\nbuild:\n\tcc main.c\n',
      lineCount: 5,
    });
  });

  test('both sides appending different lines at the end is a conflict whose text keeps both, ours first', () => {
    const base = 'one\ntwo\n';

    expect(mergeTextLines(base, 'one\ntwo\nmine\n', 'one\ntwo\ntheirs\n', WORK, WORDS)).toEqual({
      kind: 'conflicts',
      text: 'one\ntwo\nmine\ntheirs\n',
      losesTheirs: false,
      conflicts: [{ baseLine: 2, base: '', ours: 'mine\n', theirs: 'theirs\n' }],
    });
  });

  test('a file that uses lone carriage returns merges line by line', () => {
    const base = 'a\rb\rc\rd\re';

    expect(mergeTextLines(base, 'a\rB\rc\rd\re', 'a\rb\rc\rD\re', WORK, WORDS)).toEqual({
      kind: 'merged',
      text: 'a\rB\rc\rD\re',
      lineCount: 5,
    });
  });

  test('edits on two touching lines count as overlapping and are a conflict', () => {
    expect(mergeTextLines('a\nb\nc\nd\n', 'a\nB\nc\nd\n', 'a\nb\nC\nd\n', WORK, WORDS)).toEqual({
      kind: 'conflicts',
      text: 'a\nB\nC\nd\n',
      losesTheirs: false,
      conflicts: [{ baseLine: 1, base: 'b\nc\n', ours: 'B\nc\n', theirs: 'b\nC\n' }],
    });
  });

  test('one replaced row on each side of a file of identical rows lands at its own row', () => {
    const rows = Array.from({ length: 4_000 }, () => 'same,row\n');
    const withRow = (index: number, row: string): string =>
      rows.map((existing, at) => (at === index ? row : existing)).join('');
    const merged = [...rows];
    merged[10] = 'ours,row\n';
    merged[3_990] = 'theirs,row\n';

    expect(
      mergeTextLines(
        rows.join(''),
        withRow(10, 'ours,row\n'),
        withRow(3_990, 'theirs,row\n'),
        WORK,
        WORDS,
      ),
    ).toEqual({ kind: 'merged', text: merged.join(''), lineCount: 4_000 });
  });

  test('one edit at each end of a file of 140,000 short lines merges', () => {
    const rows = Array.from({ length: 140_000 }, (_, index) => `${index % 10}\n`);
    const ours = ['first\n', ...rows.slice(1)];
    const theirs = [...rows.slice(0, -1), 'last\n'];
    const merged = ['first\n', ...rows.slice(1, -1), 'last\n'];

    expect(mergeTextLines(rows.join(''), ours.join(''), theirs.join(''), WORK, WORDS)).toEqual({
      kind: 'merged',
      text: merged.join(''),
      lineCount: 140_000,
    });
  });

  test('edits scattered across a large file on both sides exceed the work budget', () => {
    const rows = Array.from({ length: 20_000 }, (_, index) => `${index}\n`);
    const editedEvery = (offset: number, mark: string): string =>
      rows.map((row, index) => (index % 20 === offset ? `${mark}${row}` : row)).join('');

    expect(
      mergeTextLines(rows.join(''), editedEvery(0, 'o'), editedEvery(10, 't'), WORK, WORDS),
    ).toEqual({
      kind: 'over-budget',
    });
  });
});
