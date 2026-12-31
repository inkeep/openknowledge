import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { getMetrics } from './metrics';
import {
  checkMergeOutput,
  countKeptBlocks,
  MAX_CONSTRUCT_CHECK_BYTES,
  MAX_LCS_CELLS,
  reconcile,
} from './reconciliation';

const documentPath = 'fidelity-doc.md';
const cleanMerge = { dedupSkipped: false } as const;
const parser = new MarkdownManager({ extensions: sharedExtensions });
const rootTypes = (md: string): string[] => parser.parseToMdast(md).children.map((c) => c.type);

interface SpikeCase {
  readonly name: string;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
  readonly expected:
    | { readonly kind: 'noop' }
    | { readonly kind: 'clean' | 'merged'; readonly newContent: string };
}

const SPIKE_CASES: readonly SpikeCase[] = [
  {
    name: 'CONTROL-1 all-LF canonical document, both sides edit different blocks',
    base: '# Title\n\nPara one.\n\nPara two.\n\nPara three.\n',
    ours: '# Title\n\nPara one EDITED by ours.\n\nPara two.\n\nPara three.\n',
    theirs: '# Title\n\nPara one.\n\nPara two.\n\nPara three EDITED by theirs.\n',
    expected: {
      kind: 'merged',
      newContent:
        '# Title\n\nPara one EDITED by ours.\n\nPara two.\n\nPara three EDITED by theirs.\n',
    },
  },
  {
    name: 'CONTROL-2 ours, theirs and base identical',
    base: '# Title\n\nPara one.\n\nPara two.\n\nPara three.\n',
    ours: '# Title\n\nPara one.\n\nPara two.\n\nPara three.\n',
    theirs: '# Title\n\nPara one.\n\nPara two.\n\nPara three.\n',
    expected: { kind: 'noop' },
  },
  {
    name: 'CONTROL-3 ours equals base, so theirs lands verbatim',
    base: '# Title\r\n\r\n    code line 1\r\n    code line 2\r\n\r\nAfter.\r\n',
    ours: '# Title\r\n\r\n    code line 1\r\n    code line 2\r\n\r\nAfter.\r\n',
    theirs: '# Title\r\n\r\n    code line 1\r\n    code line 2\r\n\r\nAfter EDITED by theirs.\r\n',
    expected: {
      kind: 'clean',
      newContent:
        '# Title\r\n\r\n    code line 1\r\n    code line 2\r\n\r\nAfter EDITED by theirs.\r\n',
    },
  },
  {
    name: 'Q1.a CRLF base and ours with one-line blocks, LF theirs edits another block',
    base: '# Title\r\n\r\nPara one.\r\n\r\nPara two.\r\n',
    ours: '# Title\r\n\r\nPara one EDITED by ours.\r\n\r\nPara two.\r\n',
    theirs: '# Title\n\nPara one.\n\nPara two EDITED by theirs.\n',
    expected: {
      kind: 'merged',
      newContent: '# Title\n\nPara one EDITED by ours.\n\nPara two EDITED by theirs.\n',
    },
  },
  {
    name: 'Q1.b CRLF ours edit makes a two-line block, LF theirs edits another block',
    base: '# Title\r\n\r\nPara one.\r\n\r\nPara two.\r\n',
    ours: '# Title\r\n\r\nPara one EDITED by ours.\r\nSecond line by ours.\r\n\r\nPara two.\r\n',
    theirs: '# Title\n\nPara one.\n\nPara two EDITED by theirs.\n',
    expected: {
      kind: 'merged',
      newContent:
        '# Title\n\nPara one EDITED by ours.\nSecond line by ours.\n\nPara two EDITED by theirs.\n',
    },
  },
  {
    name: 'Q1.c CRLF untouched two-line block, LF theirs edits another block',
    base: '# Title\r\n\r\nMulti one.\r\nMulti two.\r\n\r\nPara A.\r\n\r\nPara B.\r\n',
    ours: '# Title\r\n\r\nMulti one.\r\nMulti two.\r\n\r\nPara A EDITED by ours.\r\n\r\nPara B.\r\n',
    theirs: '# Title\n\nMulti one.\nMulti two.\n\nPara A.\n\nPara B EDITED by theirs.\n',
    expected: {
      kind: 'merged',
      newContent:
        '# Title\n\nMulti one.\nMulti two.\n\nPara A EDITED by ours.\n\nPara B EDITED by theirs.\n',
    },
  },
  {
    name: 'Q1.d CRLF ours edits a two-line block whose LF theirs copy differs only in endings',
    base: '# Title\r\n\r\nMulti one.\r\nMulti two.\r\n\r\nPara B.\r\n',
    ours: '# Title\r\n\r\nMulti one EDITED by ours.\r\nMulti two.\r\n\r\nPara B.\r\n',
    theirs: '# Title\n\nMulti one.\nMulti two.\n\nPara B EDITED by theirs.\n',
    expected: {
      kind: 'merged',
      newContent: '# Title\n\nMulti one EDITED by ours.\nMulti two.\n\nPara B EDITED by theirs.\n',
    },
  },
  {
    name: 'Q1.e LF base and ours, CRLF theirs edits a two-line block',
    base: '# Title\n\nPara A.\n\nPara B.\nPara B continued.\n',
    ours: '# Title\n\nPara A EDITED by ours.\n\nPara B.\nPara B continued.\n',
    theirs: '# Title\r\n\r\nPara A.\r\n\r\nPara B EDITED by theirs.\r\nPara B continued.\r\n',
    expected: {
      kind: 'merged',
      newContent:
        '# Title\r\n\r\nPara A EDITED by ours.\r\n\r\nPara B EDITED by theirs.\r\nPara B continued.\r\n',
    },
  },
  {
    name: 'Q1.f all-CRLF triple with one-line blocks',
    base: '# Title\r\n\r\nPara one.\r\n\r\nPara two.\r\n',
    ours: '# Title\r\n\r\nPara one EDITED by ours.\r\n\r\nPara two.\r\n',
    theirs: '# Title\r\n\r\nPara one.\r\n\r\nPara two EDITED by theirs.\r\n',
    expected: {
      kind: 'merged',
      newContent: '# Title\r\n\r\nPara one EDITED by ours.\r\n\r\nPara two EDITED by theirs.\r\n',
    },
  },
  {
    name: 'Q1.g all-CRLF triple with two-line blocks',
    base: '# Title\r\n\r\nA1.\r\nA2.\r\n\r\nB1.\r\nB2.\r\n\r\nC1.\r\nC2.\r\n',
    ours: '# Title\r\n\r\nA1 EDITED by ours.\r\nA2.\r\n\r\nB1.\r\nB2.\r\n\r\nC1.\r\nC2.\r\n',
    theirs: '# Title\r\n\r\nA1.\r\nA2.\r\n\r\nB1.\r\nB2.\r\n\r\nC1 EDITED by theirs.\r\nC2.\r\n',
    expected: {
      kind: 'merged',
      newContent:
        '# Title\r\n\r\nA1 EDITED by ours.\r\nA2.\r\n\r\nB1.\r\nB2.\r\n\r\nC1 EDITED by theirs.\r\nC2.\r\n',
    },
  },
  {
    name: 'Q2.a four-space indented code block at a block boundary',
    base: '# Title\n\nIntro.\n\n    code line 1\n    code line 2\n\nAfter.\n',
    ours: '# Title\n\nIntro EDITED by ours.\n\n    code line 1\n    code line 2\n\nAfter.\n',
    theirs: '# Title\n\nIntro.\n\n    code line 1\n    code line 2\n\nAfter EDITED by theirs.\n',
    expected: {
      kind: 'merged',
      newContent:
        '# Title\n\nIntro EDITED by ours.\n\n    code line 1\n    code line 2\n\nAfter EDITED by theirs.\n',
    },
  },
  {
    name: 'Q2.b four-space indented list continuation paragraph',
    base: 'Intro.\n\n- item one\n\n    continuation of item one\n\n- item two\n\nAfter.\n',
    ours: 'Intro EDITED by ours.\n\n- item one\n\n    continuation of item one\n\n- item two\n\nAfter.\n',
    theirs:
      'Intro.\n\n- item one\n\n    continuation of item one\n\n- item two\n\nAfter EDITED by theirs.\n',
    expected: {
      kind: 'merged',
      newContent:
        'Intro EDITED by ours.\n\n- item one\n\n    continuation of item one\n\n- item two\n\nAfter EDITED by theirs.\n',
    },
  },
  {
    name: 'Q2.c two-space indented list continuation paragraph',
    base: 'Intro.\n\n- item one\n\n  continuation of item one\n\n- item two\n\nAfter.\n',
    ours: 'Intro EDITED by ours.\n\n- item one\n\n  continuation of item one\n\n- item two\n\nAfter.\n',
    theirs:
      'Intro.\n\n- item one\n\n  continuation of item one\n\n- item two\n\nAfter EDITED by theirs.\n',
    expected: {
      kind: 'merged',
      newContent:
        'Intro EDITED by ours.\n\n- item one\n\n  continuation of item one\n\n- item two\n\nAfter EDITED by theirs.\n',
    },
  },
];

describe('the thirteen CRLF and indentation spike cases merge byte-exact', () => {
  test.each(SPIKE_CASES)('$name', ({ base, ours, theirs, expected }) => {
    const outcome = reconcile({ documentPath, base, ours, theirs });
    expect(outcome).toMatchObject(expected);
  });

  test.each(SPIKE_CASES.filter((c) => c.name.startsWith('Q2')))(
    'the core parser reads the same root constructs in base and output: $name',
    ({ base, ours, theirs }) => {
      const outcome = reconcile({ documentPath, base, ours, theirs });
      if (outcome.kind !== 'merged') throw new Error(`expected merged, got ${outcome.kind}`);
      expect(rootTypes(outcome.newContent)).toEqual(rootTypes(base));
    },
  );
});

describe('assembly keeps every separator, leading and trailing byte', () => {
  test('two blank lines stay two and a missing final newline stays missing', () => {
    const outcome = reconcile({
      documentPath,
      base: 'A\n\n\nB\n\nC',
      ours: 'A ours\n\n\nB\n\nC',
      theirs: 'A\n\n\nB\n\nC theirs',
    });
    expect(outcome).toEqual({
      kind: 'merged',
      newContent: 'A ours\n\n\nB\n\nC theirs',
      mergedBlocks: 3,
    });
  });

  test('a separator one side changed before an untouched block keeps that change', () => {
    const outcome = reconcile({
      documentPath,
      base: 'A\n\nB\n\nC\n',
      ours: 'A\n\n\n\nB\n\nC\n',
      theirs: 'A\n\nB\n\nC theirs\n',
    });
    expect(outcome).toMatchObject({ kind: 'merged', newContent: 'A\n\n\n\nB\n\nC theirs\n' });
  });

  test("a side's modified block and its inserted block carry that side's separators", () => {
    const outcome = reconcile({
      documentPath,
      base: 'A\n\nB\n\nC\n',
      ours: 'A ours\n\nB\n\nC\n',
      theirs: 'A\n\n\n\nB theirs\n\n\nX theirs\n\nC\n',
    });
    expect(outcome).toMatchObject({
      kind: 'merged',
      newContent: 'A ours\n\n\n\nB theirs\n\n\nX theirs\n\nC\n',
    });
  });

  test('deleting the first block leaves no leading blank lines', () => {
    const outcome = reconcile({
      documentPath,
      base: 'A\n\nB\n',
      ours: 'B\n',
      theirs: 'A\n\nB\n\nC\n',
    });
    expect(outcome).toMatchObject({ kind: 'merged', newContent: 'B\n\nC\n' });
  });

  test('trailing bytes come from theirs when theirs changed them, otherwise from ours', () => {
    expect(
      reconcile({ documentPath, base: 'A\n\nB', ours: 'A ours\n\nB', theirs: 'A\n\nB\n' }),
    ).toMatchObject({ kind: 'merged', newContent: 'A ours\n\nB\n' });
    expect(
      reconcile({ documentPath, base: 'A\n\nB\n', ours: 'A ours\n\nB', theirs: 'A\n\nB theirs\n' }),
    ).toMatchObject({ kind: 'merged', newContent: 'A ours\n\nB theirs' });
  });
});

describe('line endings', () => {
  test('when ours converted the whole file and theirs did not, the output takes ours convention', () => {
    const outcome = reconcile({
      documentPath,
      base: '# T\r\n\r\nA.\r\nA2.\r\n\r\nB.\r\n',
      ours: '# T\n\nA ours.\nA2.\n\nB.\n',
      theirs: '# T\r\n\r\nA.\r\nA2.\r\n\r\nB theirs.\r\n',
    });
    expect(outcome).toMatchObject({
      kind: 'merged',
      newContent: '# T\n\nA ours.\nA2.\n\nB theirs.\n',
    });
  });

  test('when both sides converted a mixed file to different conventions, theirs wins', () => {
    const outcome = reconcile({
      documentPath,
      base: '# T\r\n\r\nA.\n\nB.\r\n',
      ours: '# T\n\nA ours.\n\nB.\n',
      theirs: '# T\r\n\r\nA.\r\n\r\nB theirs.\r\n',
    });
    expect(outcome).toMatchObject({
      kind: 'merged',
      newContent: '# T\r\n\r\nA ours.\r\n\r\nB theirs.\r\n',
    });
  });

  test('without a whole-file conversion each block keeps its own endings', () => {
    const outcome = reconcile({
      documentPath,
      base: '# T\r\n\r\nA.\r\n\r\nB.\r\nB2.\r\n',
      ours: '# T\r\n\r\nA ours.\r\n\r\nB.\r\nB2.\r\n',
      theirs: '# T\r\n\r\nA.\r\n\r\nB theirs.\nB2.\r\n',
    });
    expect(outcome).toMatchObject({
      kind: 'merged',
      newContent: '# T\r\n\r\nA ours.\r\n\r\nB theirs.\nB2.\r\n',
    });
  });
});

describe('classification under the raw-byte definition of changed', () => {
  test('both sides making the identical edit land it once', () => {
    const outcome = reconcile({
      documentPath,
      base: 'A\n\nB\n\nC\n',
      ours: 'A\n\nB edited\n\nC\n',
      theirs: 'A\n\nB edited\n\nC\n',
    });
    expect(outcome).toEqual({
      kind: 'merged',
      newContent: 'A\n\nB edited\n\nC\n',
      mergedBlocks: 3,
    });
  });

  test('a whitespace-only outside change inside a paragraph ours edited keeps both versions', () => {
    const outcome = reconcile({
      documentPath,
      base: 'A\n\nPara text here.\n\nC\n',
      ours: 'A\n\nPara text EDITED.\n\nC\n',
      theirs: 'A\n\nPara  text here.\n\nC theirs\n',
    });
    expect(outcome).toEqual({
      kind: 'both-kept',
      newContent: 'A\n\nPara text EDITED.\n\nPara  text here.\n\nC theirs\n',
      kept: [
        {
          blockIndex: 1,
          base: 'Para text here.',
          ours: 'Para text EDITED.',
          theirs: 'Para  text here.',
          landed: 'both',
        },
      ],
    });
  });

  test('an insert the engine reads as an edit, beside the same insert from theirs, is refused instead of landing twice', () => {
    const outcome = reconcile({
      documentPath,
      base: 'A\n\nB\n\nC\n',
      ours: 'A\n\nX\n\nB edited\n\nC\n',
      theirs: 'A\n\nX\n\nB\n\nC\n',
    });
    expect(outcome).toEqual({
      kind: 'refused',
      reason: 'check-failed',
      failure: { check: 'single-occurrence', outputBlockIndex: 2 },
    });
  });

  test('the size cap still refuses as too-large before any merge or check runs', () => {
    const perSide = Math.ceil(Math.sqrt(MAX_LCS_CELLS)) + 10;
    const blocks = (prefix: string): string =>
      `${Array.from({ length: perSide }, (_, i) => `${prefix} ${i}.`).join('\r\n\r\n')}\r\n`;
    const outcome = reconcile({
      documentPath,
      base: blocks('base'),
      ours: blocks('ours'),
      theirs: blocks('theirs'),
    });
    expect(outcome).toEqual({ kind: 'refused', reason: 'too-large' });
  });
});

describe('a block both sides changed keeps both versions, ours first', () => {
  test('a mid-document paragraph lands ours then theirs, each byte-exact, with no markers', () => {
    expect(
      reconcile({
        documentPath,
        base: '# Title\n\nShared.\n\nTail.\n',
        ours: '# Title\n\nShared, ours.\n\nTail.\n',
        theirs: '# Title\n\nShared, theirs.\n\nTail.\n',
      }),
    ).toEqual({
      kind: 'both-kept',
      newContent: '# Title\n\nShared, ours.\n\nShared, theirs.\n\nTail.\n',
      kept: [
        {
          blockIndex: 1,
          base: 'Shared.',
          ours: 'Shared, ours.',
          theirs: 'Shared, theirs.',
          landed: 'both',
        },
      ],
    });
  });

  test("the gap between the two versions is theirs' own separator before its version", () => {
    const outcome = reconcile({
      documentPath,
      base: 'A\n\nB\n\nC\n',
      ours: 'A\n\nB ours\n\nC\n',
      theirs: 'A\n\n\nB theirs\n\nC\n',
    });
    expect(outcome).toMatchObject({
      kind: 'both-kept',
      newContent: 'A\n\n\nB ours\n\n\nB theirs\n\nC\n',
    });
  });

  test('a first-block collision separates the two versions with the document blank line', () => {
    expect(
      reconcile({
        documentPath,
        base: 'A\n\nB\n',
        ours: 'A ours\n\nB\n',
        theirs: 'A theirs\n\nB\n',
      }),
    ).toMatchObject({ kind: 'both-kept', newContent: 'A ours\n\nA theirs\n\nB\n' });
    expect(
      reconcile({ documentPath, base: 'A\n', ours: 'A ours\n', theirs: 'A theirs\n' }),
    ).toMatchObject({ kind: 'both-kept', newContent: 'A ours\n\nA theirs\n' });
  });

  test('CRLF documents keep CRLF in both versions and between them', () => {
    expect(
      reconcile({
        documentPath,
        base: '# T\r\n\r\nP.\r\n\r\nQ.\r\n',
        ours: '# T\r\n\r\nP ours.\r\n\r\nQ.\r\n',
        theirs: '# T\r\n\r\nP theirs.\r\n\r\nQ.\r\n',
      }),
    ).toMatchObject({
      kind: 'both-kept',
      newContent: '# T\r\n\r\nP ours.\r\n\r\nP theirs.\r\n\r\nQ.\r\n',
    });
  });

  test('a block ours deleted and theirs changed restores the outside version in place, landed as theirs only', () => {
    expect(
      reconcile({
        documentPath,
        base: 'A\n\nB\n\nC\n',
        ours: 'A\n\nC\n',
        theirs: 'A\n\nB theirs\n\nC\n',
      }),
    ).toEqual({
      kind: 'both-kept',
      newContent: 'A\n\nB theirs\n\nC\n',
      kept: [{ blockIndex: 1, base: 'B', ours: '', theirs: 'B theirs', landed: 'theirs' }],
    });
  });

  test('a block ours changed and theirs deleted keeps the version here, landed as ours only', () => {
    expect(
      reconcile({
        documentPath,
        base: 'A\n\nB\n\nC\n',
        ours: 'A\n\nB ours\n\nC\n',
        theirs: 'A\n\nC\n',
      }),
    ).toEqual({
      kind: 'both-kept',
      newContent: 'A\n\nB ours\n\nC\n',
      kept: [{ blockIndex: 1, base: 'B', ours: 'B ours', theirs: '', landed: 'ours' }],
    });
  });

  test('only blocks that landed as both versions count as kept twice', () => {
    const outcome = reconcile({
      documentPath,
      base: 'A\n\nB\n\nC\n\nD\n',
      ours: 'A ours\n\nC\n\nD ours\n',
      theirs: 'A theirs\n\nB theirs\n\nC\n\nD\n',
    });
    expect(outcome).toMatchObject({
      kind: 'both-kept',
      newContent: 'A ours\n\nA theirs\n\nB theirs\n\nC\n\nD ours\n',
    });
    if (outcome.kind !== 'both-kept') return;
    expect(outcome.kept.map((pair) => pair.landed)).toEqual(['both', 'theirs']);
    expect(countKeptBlocks(outcome.kept).duplicated).toBe(1);
  });

  test("the check accepts both versions and refuses an output that drops or alters theirs' version", () => {
    const sides = {
      ...cleanMerge,
      base: 'A\n\nB\n\nC\n',
      ours: 'A\n\nB ours\n\nC\n',
      theirs: 'A\n\nB theirs\n\nC\n',
    };
    expect(checkMergeOutput({ ...sides, newContent: 'A\n\nB ours\n\nB theirs\n\nC\n' })).toBeNull();
    expect(checkMergeOutput({ ...sides, newContent: 'A\n\nB ours\n\nC\n' })).toEqual({
      check: 'side-bytes',
      side: 'theirs',
      sideBlockIndex: 1,
    });
    expect(checkMergeOutput({ ...sides, newContent: 'A\n\nB ours\n\nB  theirs\n\nC\n' })).toEqual({
      check: 'side-bytes',
      side: 'theirs',
      sideBlockIndex: 1,
    });
  });
});

describe('edits to different lines of one block', () => {
  const rows = '| Item | Count |\n| --- | --- |\n| Pears | 1 |\n| Plums | 2 |';

  test('distinguishes an insertion from a split that matches the edit here', () => {
    const base = '- Wash and dry\n- Pack\n';
    const ours = '- Wash\n- Pack\n';
    const insert = '- Wash and dry\n- Dry\n- Pack\n';
    const split = '- Wash\n- Dry\n- Pack\n';

    expect(reconcile({ documentPath, base, ours, theirs: insert })).toMatchObject({
      kind: 'merged',
      newContent: '- Wash\n- Dry\n- Pack\n',
    });
    expect(reconcile({ documentPath, base, ours, theirs: split })).toMatchObject({
      kind: 'both-kept',
      newContent: `${ours}\n${split}`,
    });
  });

  test.each(['', '\n'])(
    'a page that ends without a line break here or outside keeps both versions while an item is being typed (%j)',
    (end) => {
      const base = '- Plan\n- Send';
      const ours = `- Plan it\n- Send${end}`;
      const theirs = `- Plan\n- Book\n- Send${end === '' ? '\n' : ''}`;

      expect(reconcile({ documentPath, base: base + end, ours, theirs })).toMatchObject({
        kind: 'both-kept',
      });
    },
  );

  test.each([
    {
      name: 'the first and last line of a nested quote',
      base: '> ### Oven\n>\n> > ### Rack\n',
      ours: '> ### Oven\n>\n> > ### Rack, middle\n',
      theirs: '> ### Oven, hot\n>\n> > ### Rack\n',
      merged: '> ### Oven, hot\n>\n> > ### Rack, middle\n',
    },
    {
      name: 'two neighbouring table rows',
      base: `Stock.\n\n${rows}\n\nEnd.\n`,
      ours: `Stock.\n\n${rows.replace('| 1 |', '| 10 |')}\n\nEnd.\n`,
      theirs: `Stock.\n\n${rows.replace('| 2 |', '| 20 |')}\n\nEnd.\n`,
      merged: `Stock.\n\n${rows.replace('| 1 |', '| 10 |').replace('| 2 |', '| 20 |')}\n\nEnd.\n`,
    },
    {
      name: 'a line was added outside right after one changed here',
      base: 'Top.\n\n- Wash\n- Peel\n- Bake\n',
      ours: 'Top.\n\n- Wash\n- Peel thinly\n- Bake\n',
      theirs: 'Top.\n\n- Wash\n- Peel\n- Core\n- Bake\n',
      merged: 'Top.\n\n- Wash\n- Peel thinly\n- Core\n- Bake\n',
    },
    {
      name: 'lines were added outside right below one changed here and further down',
      base: '- Wash\n- Peel\n- Bake\n',
      ours: '- Wash\n- Peel thinly\n- Bake\n',
      theirs: '- Wash\n- Peel\n- Core\n- Slice\n- Bake\n- Serve\n',
      merged: '- Wash\n- Peel thinly\n- Core\n- Slice\n- Bake\n- Serve\n',
    },
    {
      name: 'a row was added outside right below one changed here',
      base: `${rows}\n`,
      ours: `${rows.replace('| 1 |', '| 10 |')}\n`,
      theirs: `${rows.replace('| 1 |', '| 1 |\n| Figs | 3 |')}\n`,
      merged: `${rows.replace('| 1 |', '| 10 |\n| Figs | 3 |')}\n`,
    },
    {
      name: 'a step was added outside at the end of a numbered list that is being changed there',
      base: '1. Plan\n2. Print\n',
      ours: '1. Plan\n2. Print two\n',
      theirs: '1. Plan\n2. Print\n3. File\n',
      merged: '1. Plan\n2. Print two\n3. File\n',
    },
    {
      name: 'an item was added outside right below one changed here and above a blank line',
      base: '- Wash\n- Peel\n\n- Bake\n',
      ours: '- Wash\n- Peel thinly\n\n- Bake\n',
      theirs: '- Wash\n- Peel\n- Core\n\n- Bake\n',
      merged: '- Wash\n- Peel thinly\n- Core\n\n- Bake\n',
    },
    {
      name: 'an item was added outside right below one changed here and above more text of their parent',
      base: '- Trip\n  - Book room\n\n  Ask Ana.\n',
      ours: '- Trip\n  - Book room for two\n\n  Ask Ana.\n',
      theirs: '- Trip\n  - Book room\n  - Order lunch\n\n  Ask Ana.\n',
      merged: '- Trip\n  - Book room for two\n  - Order lunch\n\n  Ask Ana.\n',
    },
    {
      name: 'an item was added outside right below an empty one filled in here',
      base: '- Wash\n-\n- Bake\n',
      ours: '- Wash\n- Peel\n- Bake\n',
      theirs: '- Wash\n-\n- Core\n- Bake\n',
      merged: '- Wash\n- Peel\n- Core\n- Bake\n',
    },
    {
      name: 'a row edited here and a later row removed outside',
      base: `${rows}\n| Figs | 3 |\n`,
      ours: `${rows.replace('| 1 |', '| 10 |')}\n| Figs | 3 |\n`,
      theirs: `${rows}\n`,
      merged: `${rows.replace('| 1 |', '| 10 |')}\n`,
    },
    {
      name: 'a task ticked here and a nested task added outside',
      base: '- [ ] Wash\n- [ ] Peel\n  - [ ] Core\n- [ ] Bake\n',
      ours: '- [x] Wash\n- [ ] Peel\n  - [ ] Core\n- [ ] Bake\n',
      theirs: '- [ ] Wash\n- [ ] Peel\n  - [ ] Core\n  - [ ] Slice\n- [ ] Bake\n',
      merged: '- [x] Wash\n- [ ] Peel\n  - [ ] Core\n  - [ ] Slice\n- [ ] Bake\n',
    },
    {
      name: 'two lines of a code block with a blank line inside',
      base: '```js\nheat();\n\nbake();\n```\n',
      ours: '```js\nheat(180);\n\nbake();\n```\n',
      theirs: '```js\nheat();\n\nbake(40);\n```\n',
      merged: '```js\nheat(180);\n\nbake(40);\n```\n',
    },
    {
      name: 'two lines of a paragraph in a CRLF file',
      base: 'Wash.\r\nPeel.\r\nBake.\r\n',
      ours: 'Wash well.\r\nPeel.\r\nBake.\r\n',
      theirs: 'Wash.\r\nPeel.\r\nBake slowly.\r\n',
      merged: 'Wash well.\r\nPeel.\r\nBake slowly.\r\n',
    },
    {
      name: 'a line edited here in a file the outside edit converted to LF',
      base: 'Wash.\r\nPeel.\r\nBake.\r\n',
      ours: 'Wash well.\r\nPeel.\r\nBake.\r\n',
      theirs: 'Wash.\nPeel.\nBake slowly.\n',
      merged: 'Wash well.\nPeel.\nBake slowly.\n',
    },
    {
      name: 'a row added here and an earlier row edited outside',
      base: `${rows}\n`,
      ours: `${rows}\n| Figs | 3 |\n`,
      theirs: `${rows.replace('| 1 |', '| 10 |')}\n`,
      merged: `${rows.replace('| 1 |', '| 10 |')}\n| Figs | 3 |\n`,
    },
    {
      name: 'a row removed here and an earlier row edited outside',
      base: `${rows}\n| Figs | 3 |\n`,
      ours: `${rows}\n`,
      theirs: `${rows.replace('| 1 |', '| 10 |')}\n| Figs | 3 |\n`,
      merged: `${rows.replace('| 1 |', '| 10 |')}\n`,
    },
    {
      name: 'a task ticked on both sides and another ticked outside',
      base: '- [ ] Wash\n- [ ] Peel\n- [ ] Bake\n',
      ours: '- [x] Wash\n- [ ] Peel\n- [ ] Bake\n',
      theirs: '- [x] Wash\n- [ ] Peel\n- [x] Bake\n',
      merged: '- [x] Wash\n- [ ] Peel\n- [x] Bake\n',
    },
    {
      name: 'a task ticked on both sides, one ticked here and one added outside',
      base: '- [ ] Wash\n- [ ] Peel\n- [ ] Core\n- [ ] Bake\n',
      ours: '- [x] Wash\n- [x] Peel\n- [ ] Core\n- [ ] Bake\n',
      theirs: '- [x] Wash\n- [ ] Peel\n- [ ] Core\n- [ ] Bake\n- [ ] Cool\n',
      merged: '- [x] Wash\n- [x] Peel\n- [ ] Core\n- [ ] Bake\n- [ ] Cool\n',
    },
    {
      name: 'a task ticked on both sides, one ticked outside and one added at the top here',
      base: '- [ ] Wash\n- [ ] Peel\n- [ ] Core\n- [ ] Bake\n',
      ours: '- [ ] Rinse\n- [ ] Wash\n- [ ] Peel\n- [ ] Core\n- [x] Bake\n',
      theirs: '- [ ] Wash\n- [ ] Peel\n- [x] Core\n- [x] Bake\n',
      merged: '- [ ] Rinse\n- [ ] Wash\n- [ ] Peel\n- [x] Core\n- [x] Bake\n',
    },
    {
      name: 'two steps below the properties of a skill file',
      base: '---\nname: baking\n---\n\n1. Wash\n2. Peel\n3. Bake\n',
      ours: '---\nname: baking\n---\n\n1. Wash well\n2. Peel\n3. Bake\n',
      theirs: '---\nname: baking\n---\n\n1. Wash\n2. Peel\n3. Bake slowly\n',
      merged: '---\nname: baking\n---\n\n1. Wash well\n2. Peel\n3. Bake slowly\n',
    },
    {
      name: 'two items of a list that a paragraph added outside moved down the page',
      base: 'Top.\n\n- Wash\n- Peel\n- Bake\n',
      ours: 'Top.\n\n- Wash well\n- Peel\n- Bake\n',
      theirs: 'New.\n\nTop.\n\n- Wash\n- Peel\n- Bake slowly\n',
      merged: 'New.\n\nTop.\n\n- Wash well\n- Peel\n- Bake slowly\n',
    },
  ])('land together in one block: $name', ({ base, ours, theirs, merged }) => {
    expect(reconcile({ documentPath, base, ours, theirs })).toMatchObject({
      kind: 'merged',
      newContent: merged,
    });
  });

  test.each([
    {
      name: 'both sides changed one of its lines',
      base: 'Wash.\nPeel.\nBake.',
      ours: 'Wash well.\nPeel here.\nBake.',
      theirs: 'Wash.\nPeel there.\nBake.',
    },
    {
      name: 'a line added outside would close the longer code block made here',
      base: '```\nheat\nbake\n```',
      ours: '~~~\nheat\nbake\n~~~',
      theirs: '```\nheat\n~~~\nbake\n```',
    },
    {
      name: 'both sides added a table row',
      base: rows,
      ours: `${rows}\n| Figs | 3 |`,
      theirs: `${rows}\n| Dates | 4 |`,
    },
    {
      name: 'both sides added the same item and one added another',
      base: '- Wash',
      ours: '- Wash\n- Peel',
      theirs: '- Wash\n- Peel\n- Bake',
    },
    {
      name: 'both sides added the same item and another came after it here',
      base: '- Wash\n- Peel',
      ours: '- Wash\n- Peel\n- Figs\n- Dates',
      theirs: '- Wash\n- Peel\n- Figs',
    },
    {
      name: 'an item was added under a parent deleted outside',
      base: '- Veg\n  - Kale\n- Fruit\n  - Pear\n- Bread',
      ours: '- Veg\n  - Kale\n- Fruit\n  - Pear\n  - Figs\n- Bread',
      theirs: '- Veg\n  - Kale\n- Bread',
    },
    {
      name: 'an item was added outside under a parent deleted here',
      base: '- Wash\n- Peel\n- Bake',
      ours: '- Wash\n- Bake',
      theirs: '- Wash\n- Peel\n  - Thinly\n- Bake',
    },
    {
      name: 'an item was added outside under a parent renamed here',
      base: '- Veg\n  - Kale\n  - Leek\n- Fruit',
      ours: '- Greens\n  - Kale\n  - Leek\n- Fruit',
      theirs: '- Veg\n  - Kale\n  - Leek\n  - Peas\n- Fruit',
    },
    {
      name: 'an item was indented here and got a child outside',
      base: '- Tasks\n  - Sort\n- Tasks\n- Done',
      ours: '- Tasks\n  - Sort\n  - Tasks\n- Done',
      theirs: '- Tasks\n  - Sort\n- Tasks\n  - Next\n- Done',
    },
    {
      name: 'an item was indented here and children were added outside in two places',
      base: '- Tasks\n  - Sort\n- Tasks\n  - Pack\n- Done',
      ours: '- Tasks\n  - Sort\n  - Tasks\n  - Pack\n- Done',
      theirs: '- Tasks\n  - First\n  - Sort\n- Tasks\n  - Pack\n  - Next\n- Done',
    },
    {
      name: 'a step was removed, one added and the others changed here, and one was added outside',
      base: '- Wash\n- Peel\n- Bake',
      ours: '- Peel thinly\n- Bake slowly\n- Serve',
      theirs: '- Wash\n- Core\n- Peel\n- Bake',
    },
    {
      name: 'the list was numbered anew here and got a first item outside',
      base: '3. Pack\n4. Ship',
      ours: '5. Pack\n6. Ship',
      theirs: '2. Label\n3. Pack\n4. Ship',
    },
    {
      name: 'a step was added here below one that lost its last saved words outside',
      base: '- Wash\n- Peel thinly\n- Bake',
      ours: '- Wash\n- Peel thinly\n- Core\n- Bake',
      theirs: '- Wash twice\n- Peel\n- Bake',
    },
    {
      name: 'steps were edited here on both sides of one that stands twice, and one was added outside',
      base: '- Add water\n- Stir\n- Add sugar\n- Stir\n- Bake',
      ours: '- Add brown sugar\n- Stir\n- Bake slowly\n- Cool\n- Serve',
      theirs: '- Add water\n- Stir\n- Measure sugar\n- Add sugar\n- Stir\n- Bake',
    },
    {
      name: 'a task was checked off here and renamed outside, with a copy of the list below',
      base: '- [ ] Inspect\n- [ ] Send',
      ours: '- [x] Inspect\n- [ ] Send',
      theirs: '- [ ] Inspect truck A\n- [ ] Send\n- [ ] Inspect\n- [ ] Send',
    },
    {
      name: 'two steps changed places here and one was added outside below them',
      base: '- Wash\n- Peel\n- Bake',
      ours: '- Wash\n- Bake\n- Peel',
      theirs: '- Wash\n- Peel\n- Bake\n- Serve',
    },
    {
      name: 'a task was checked off here and renamed outside, with the old one under a new heading',
      base: '- [ ] Inspect',
      ours: '- [x] Inspect',
      theirs: '- [ ] Inspect truck A\n## Tuesday\n- [ ] Inspect',
    },
    {
      name: 'a line was added outside to a paragraph right below one typed on here',
      base: 'Wash.\nPeel.',
      ours: 'Wash.\nPeel thinly.',
      theirs: 'Wash.\nPeel.\nBake.',
    },
    {
      name: 'a line was added outside to a code block right below one typed on here',
      base: '```yaml\n- wash\n- peel\n```',
      ours: '```yaml\n- wash\n- peel thinly\n```',
      theirs: '```yaml\n- wash\n- peel\n- bake\n```',
    },
    {
      name: 'the columns were swapped here and a row was added outside',
      base: rows,
      ours: '| Count | Item |\n| --- | --- |\n| 1 | Pears |\n| 2 | Plums |',
      theirs: `${rows}\n| Figs | 3 |`,
    },
    {
      name: 'the table header changed here and a row was removed outside',
      base: rows,
      ours: rows.replace('Count', 'Boxes'),
      theirs: rows.replace('\n| Plums | 2 |', ''),
    },
    {
      name: 'an item was added outside between one changed here and its details',
      base: '- Plan\n- Book room\n  - Check price\n- Finish',
      ours: '- Plan\n- Book room for two\n  - Check price\n- Finish',
      theirs: '- Plan\n- Book room\n- Order lunch\n  - Check price\n- Finish',
    },
    {
      name: 'an item was added outside between one changed here and its details, indented with a tab',
      base: '- Plan\n  - Book room\n\t- Check price\n- Finish',
      ours: '- Plan\n  - Book room for two\n\t- Check price\n- Finish',
      theirs: '- Plan\n  - Book room\n  - Order lunch\n\t- Check price\n- Finish',
    },
    {
      name: 'an item was added outside between one changed here and the rest of its text',
      base: '- Plan\n- Book room\n  with a view\n- Finish',
      ours: '- Plan\n- Book rooms\n  with a view\n- Finish',
      theirs: '- Plan\n- Book room\n- Order lunch\n  with a view\n- Finish',
    },
    {
      name: 'a step was added outside below one changed here with the number of the next one',
      base: '1. Plan\n2. Print\n3. Finish',
      ours: '1. Plan\n2. Print two\n3. Finish',
      theirs: '1. Plan\n2. Print\n3. Copy\n3. Finish',
    },
    {
      name: 'a line was added outside right before one changed here',
      base: '- Wash\n- Peel\n- Bake',
      ours: '- Wash\n- Peel thinly\n- Bake',
      theirs: '- Wash\n- Core\n- Peel\n- Bake',
    },
    {
      name: 'the only copies left of a repeated line are different ones',
      base: '- Wash\n- Peel\n- Core\n- Wash',
      ours: '- Rinse\n- Peel\n- Core\n- Wash',
      theirs: '- Wash\n- Peel\n- Core',
    },
    {
      name: 'an item renamed here was also added outside',
      base: '- Wash\n- Peel\n- Bake',
      ours: '- Figs\n- Peel\n- Bake',
      theirs: '- Wash\n- Peel\n- Bake\n- Figs',
    },
    {
      name: 'the joined lines would make three lists of two',
      base: '- Wash\n- Peel\n- Bake',
      ours: '* Wash\n- Peel\n- Bake',
      theirs: '- Wash\n- Peel\n* Bake',
    },
    {
      name: 'each side deleted another item and both added the same one',
      base: '- Wash\n- Peel\n- Bake',
      ours: '- Peel\n- Bake\n- Serve',
      theirs: '- Wash\n- Bake\n- Serve',
    },
    {
      name: 'each side deleted another item, both added the same one and one fell away outside',
      base: '- Wash\n- Peel\n- Bake\n- Cool\n- Serve',
      ours: '- Peel\n- Bake\n- Rest\n- Cool\n- Serve',
      theirs: '- Wash\n- Bake\n- Rest\n- Cool',
    },
    {
      name: 'both sides renamed an item and the old name was added again outside',
      base: '- Wash\n- Peel\n- Bake\n- Cool',
      ours: '- Rinse\n- Peel\n- Bake\n- Cool',
      theirs: '- Rinse\n- Peel\n- Wash\n- Bake\n- Cool',
    },
    {
      name: 'two functions with the same line changed places outside and that line changed here',
      base: '```\nwash {\n  wait 1\n}\npeel {\n  wait 1\n}\n```',
      ours: '```\nwash {\n  wait 9\n}\npeel {\n  wait 1\n}\n```',
      theirs: '```\npeel {\n  wait 1\n}\nwash {\n  wait 1\n}\n```',
    },
    {
      name: 'two functions changed places outside, one with a new line, and the last line changed here',
      base: '```\nwash:\n  rest\n  wait 1\npeel:\n  rest\n  wait 1\n```',
      ours: '```\nwash:\n  rest\n  wait 1\npeel:\n  rest\n  wait 9\n```',
      theirs: '```\npeel:\n  core\n  rest\n  wait 1\nwash:\n  rest\n  wait 1\n```',
    },
    {
      name: 'its line endings are mixed',
      base: 'Wash.\r\nPeel.\nBake.',
      ours: 'Wash well.\r\nPeel.\nBake.',
      theirs: 'Wash.\r\nPeel.\nBake slowly.',
    },
  ])('keep both versions of the block when $name', ({ base, ours, theirs }) => {
    expect(
      reconcile({
        documentPath,
        base: `Top.\n\n${base}\n`,
        ours: `Top.\n\n${ours}\n`,
        theirs: `Top.\n\n${theirs}\n`,
      }),
    ).toMatchObject({
      kind: 'both-kept',
      newContent: `Top.\n\n${ours}\n\n${theirs}\n`,
      kept: [{ ours, theirs, landed: 'both' }],
    });
  });

  test.each([
    {
      name: 'a step was added outside below a changed one, and their parent above a blank line changed here',
      base: '- Upgrade staging\n\n  - Install update\n',
      ours: '- Upgrade production\n\n  - Install update v2\n',
      theirs: '- Upgrade staging\n\n  - Install update\n  - Seed orders\n',
      expected:
        '- Upgrade production\n\n  - Install update v2\n\n  - Install update\n  - Seed orders\n',
    },
    {
      name: 'an item was added outside between one changed here and its details below a blank line',
      base: '- Plan\n- Book room\n\n  - Check price\n',
      ours: '- Plan\n- Book room for two\n\n  - Check price\n',
      theirs: '- Plan\n- Book room\n- Order lunch\n\n  - Check price\n',
      expected:
        '- Plan\n- Book room for two\n\n- Plan\n- Book room\n- Order lunch\n\n  - Check price\n',
    },
    {
      name: 'an item was added outside between one changed here and its details below a blank line, indented with a tab',
      base: '- Plan\n  - Book room\n\n\t- Check price\n',
      ours: '- Plan\n  - Book room for two\n\n\t- Check price\n',
      theirs: '- Plan\n  - Book room\n  - Order lunch\n\n\t- Check price\n',
      expected:
        '- Plan\n  - Book room for two\n\n- Plan\n  - Book room\n  - Order lunch\n\n\t- Check price\n',
    },
    {
      name: 'the block was deleted here and the next one changed',
      base: '- Apples\n\n- Bread\n',
      ours: '- Bread rye\n',
      theirs: '- Apples\n  - green\n\n- Bread\n',
      expected: '- Bread rye\n\n- Apples\n  - green\n',
    },
    {
      name: 'the block was deleted here and the next one, which shares a line, changed',
      base: '- Wash\n- Apples\n\n- Wash\n- Bread\n',
      ours: '- Wash\n- Bread rye\n',
      theirs: '- Wash well\n- Apples\n\n- Wash\n- Bread\n',
      expected: '- Wash\n- Bread rye\n\n- Wash well\n- Apples\n',
    },
    {
      name: 'a block that shares a line was added here before the changed one',
      base: '- Wash\n- Bread\n',
      ours: '- Wash\n- Apples\n\n- Wash\n- Bread rye\n',
      theirs: '- Wash well\n- Bread\n',
      expected: '- Wash\n- Apples\n\n- Wash well\n- Bread\n\n- Wash\n- Bread rye\n',
    },
    {
      name: 'a block that shares a line was added here before an unchanged one',
      base: '- Wash\n- Bread\n\nEnd.\n',
      ours: '- Wash\n- Apples\n\n- Wash\n- Bread rye\n\nEnd.\n',
      theirs: '- Wash well\n- Bread\n\nEnd.\n',
      expected: '- Wash\n- Apples\n\n- Wash well\n- Bread\n\n- Wash\n- Bread rye\n\nEnd.\n',
    },
    {
      name: 'the block was deleted outside, the next one changed and another added',
      base: '- Wash\n- Apples\n\n- Wash\n- Bread\n',
      ours: '- Wash well\n- Apples\n\n- Wash\n- Bread\n',
      theirs: '- Wash\n- Bread rye\n\nNew para\n',
      expected: '- Wash well\n- Apples\n\n- Wash\n- Bread rye\n\nNew para\n',
    },
    {
      name: 'the block was deleted here, the next one changed and another added',
      base: '- Wash\n- Apples\n\n- Wash\n- Bread\n',
      ours: '- Wash\n- Bread rye\n\nNew para\n',
      theirs: '- Wash well\n- Apples\n\n- Wash\n- Bread\n',
      expected: '- Wash\n- Bread rye\n\n- Wash well\n- Apples\n\nNew para\n',
    },
    {
      name: 'the block before it was deleted outside and another added after it',
      base: '- Wash\n- Apples\n\n- Wash\n- Bread\n',
      ours: '- Wash\n- Apples\n\n- Wash well\n- Bread\n',
      theirs: '- Wash\n- Bread rye\n\n- Wash\n- Cocoa\n',
      expected: '- Wash\n- Bread rye\n\n- Wash well\n- Bread\n\n- Wash\n- Cocoa\n',
    },
    {
      name: 'each side deleted one of two dividers, outside with the block before it',
      base: '- Wash\n- Apples\n\n***\n\n- Wash\n- Bread\n\n***\n\nEnd.\n',
      ours: '- Wash well\n- Apples\n\n***\n\n- Wash\n- Bread\n\nEnd.\n',
      theirs: '- Wash\n- Bread rye\n\n***\n\nThe end.\n',
      expected: '- Wash well\n- Apples\n\n- Wash\n- Bread rye\n\n***\n\nThe end.\n',
    },
    {
      name: 'the blocks around it were repeated outside around another list',
      base: 'Buy:\n\n- Wash\n- Apples\n\nEnd.\n',
      ours: 'Buy:\n\n- Wash well\n- Apples\n\nEnd.\n',
      theirs: 'Buy:\n\n- Wash\n- Pears\n\nEnd.\n\nBuy:\n\n- Wash\n- Bread\n\nEnd.\n',
      expected:
        'Buy:\n\n- Wash\n- Pears\n\nEnd.\n\nBuy:\n\n- Wash well\n- Apples\n\n- Wash\n- Bread\n\nEnd.\n',
    },
    {
      name: 'the block before it was repeated outside before another list',
      base: '***\n\n- Wash\n- Apples\n\nEnd.\n',
      ours: '***\n\n- Wash well\n- Apples\n\nEnd.\n',
      theirs: '***\n\n- Wash\n- Pears\n\n***\n\n- Wash\n- Bread\n\nEnd.\n',
      expected:
        '***\n\n- Wash\n- Pears\n\n***\n\n- Wash well\n- Apples\n\n- Wash\n- Bread\n\nEnd.\n',
    },
    {
      name: 'two lists changed places outside',
      base: 'Monday\n\n- [ ] Wash\n- [ ] Peel\n- [ ] Apples\n\nTuesday\n\nMarket.\n\n- [x] Wash\n- [ ] Peel\n- [ ] Bread\n\nEnd.\n',
      ours: 'Monday\n\n- [x] Wash\n- [x] Peel\n- [ ] Apples\n\nTuesday\n\nMarket.\n\n- [x] Wash\n- [ ] Peel\n- [ ] Bread\n\nEnd.\n',
      theirs:
        'Monday\n\n- [x] Wash\n- [ ] Peel\n- [ ] Bread\n\nTuesday\n\nMarket.\n\n- [ ] Wash\n- [ ] Peel\n- [ ] Apples\n\nEnd.\n',
      expected:
        'Monday\n\n- [x] Wash\n- [x] Peel\n- [ ] Apples\n\n- [x] Wash\n- [ ] Peel\n- [ ] Bread\n\nTuesday\n\nMarket.\n\n- [ ] Wash\n- [ ] Peel\n- [ ] Apples\n\nEnd.\n',
    },
    {
      name: 'two lists changed places outside and the one moved away was edited there',
      base: 'Monday\n\n- Wash\n- Apples\n\nTuesday\n\n- Wash\n- Bread\n\nEnd.\n',
      ours: 'Monday\n\n- Wash well\n- Apples\n\nTuesday\n\n- Wash\n- Bread\n\nEnd.\n',
      theirs: 'Monday\n\n- Wash\n- Bread\n\nTuesday\n\n- Wash\n- Pears\n\nEnd.\n',
      expected:
        'Monday\n\n- Wash well\n- Apples\n\n- Wash\n- Bread\n\nTuesday\n\n- Wash\n- Pears\n\nEnd.\n',
    },
    {
      name: 'the block moved down outside and a new list took its place',
      base: 'Monday\n\n- Wash\n- Apples\n\nTuesday\n\nMarket.\n\nEnd.\n',
      ours: 'Monday\n\n- Wash well\n- Apples\n\nTuesday\n\nMarket.\n\nEnd.\n',
      theirs: 'Monday\n\n- Wash\n- Bread\n\nTuesday\n\nMarket.\n\n- Wash\n- Apples\n\nEnd.\n',
      expected:
        'Monday\n\n- Wash well\n- Apples\n\n- Wash\n- Bread\n\nTuesday\n\nMarket.\n\n- Wash\n- Apples\n\nEnd.\n',
    },
    {
      name: 'the block was split in three here',
      base: '- a\n- b\n- c\n',
      ours: '- a\n\nb\n\n- c\n',
      theirs: '- a\n- b\n- c\n- d\n',
      expected: '- a\n\n- a\n- b\n- c\n- d\n\nb\n\n- c\n',
    },
    {
      name: 'the joined block would read like an untouched one',
      base: '- [x] Wash\n- [x] Peel\n\nAgain.\n\n- [ ] Wash\n- [ ] Peel\n\nEnd.\n',
      ours: '- [x] Wash\n- [x] Peel\n\nAgain.\n\n- [x] Wash\n- [ ] Peel\n\nEnd.\n',
      theirs: 'Again.\n\n- [ ] Wash\n- [x] Peel\n\nEnd.\n',
      expected: 'Again.\n\n- [x] Wash\n- [ ] Peel\n\n- [ ] Wash\n- [x] Peel\n\nEnd.\n',
    },
  ])('keep both versions when $name', ({ base, ours, theirs, expected }) => {
    expect(reconcile({ documentPath, base, ours, theirs })).toMatchObject({
      kind: 'both-kept',
      newContent: expected,
    });
  });

  test('lines that would make three lists of two are not joined on a page too large to parse', () => {
    const padding = 'word '.repeat(Math.ceil((MAX_CONSTRUCT_CHECK_BYTES + 1024) / 5));
    const page = (list: string) => `${padding}\n\n${list}\n`;
    expect(
      reconcile({
        documentPath,
        base: page('- Wash\n- Peel\n- Bake'),
        ours: page('* Wash\n- Peel\n- Bake'),
        theirs: page('- Wash\n- Peel\n* Bake'),
      }),
    ).toMatchObject({
      kind: 'both-kept',
      newContent: page('* Wash\n- Peel\n- Bake\n\n- Wash\n- Peel\n* Bake'),
    });
  });

  test.each([
    {
      name: 'on different lines',
      ours: ['name: baking', 'name: bread'],
      theirs: ['Bakes', 'Bakes bread'],
    },
    {
      name: 'on different lines after a blank line',
      ours: ['tools: Read', 'tools: Bash'],
      theirs: ['license: MIT', 'license: ISC'],
    },
    {
      name: 'by adding the same property',
      ours: ['baking\n', 'baking\nmodel: small\n'],
      theirs: ['baking\n', 'baking\nmodel: large\n'],
    },
  ])('properties both sides changed $name are not joined', ({ ours, theirs }) => {
    const base =
      '---\nname: baking\ndescription: |\n  Bakes\n\n  Slowly\ntools: Read\nlicense: MIT\n---\n\nSteps.\n';
    expect(
      reconcile({
        documentPath,
        base,
        ours: base.replace(ours[0], ours[1]),
        theirs: base.replace(theirs[0], theirs[1]),
      }),
    ).toMatchObject({ kind: 'both-kept' });
  });

  const LINES = {
    quote: (n: number, depth: number) => `${'> '.repeat(depth + 1)}step ${n}`,
    list: (n: number, depth: number) => `${'  '.repeat(depth)}- step ${n}`,
    table: (n: number) => `| step ${n} | ${n} |`,
    code: (n: number, depth: number) => `${'  '.repeat(depth)}step(${n});`,
    paragraph: (n: number) => `step ${n},`,
  } as const;
  const WRAP: Record<keyof typeof LINES, readonly [string[], string[]]> = {
    quote: [[], []],
    list: [[], []],
    table: [['| Step | No |', '| --- | --- |'], []],
    code: [['```js'], ['```']],
    paragraph: [[], []],
  };
  const edits = (size: number) =>
    fc.uniqueArray(
      fc.record({
        at: fc.nat(size - 1),
        kind: fc.constantFrom('change', 'insert', 'delete'),
        depth: fc.nat(1),
        shared: fc.boolean(),
      }),
      { minLength: 1, maxLength: 3, selector: ({ at }) => at },
    );
  const scenario = fc
    .record({
      type: fc.constantFrom('quote', 'list', 'table', 'code', 'paragraph'),
      depths: fc.array(fc.nat(1), { minLength: 2, maxLength: 5 }),
    })
    .chain(({ type, depths }) =>
      fc.record({
        type: fc.constant(type),
        depths: fc.constant(depths),
        ours: edits(depths.length),
        theirs: edits(depths.length),
      }),
    );
  type Scenario = typeof scenario extends fc.Arbitrary<infer S> ? S : never;

  function sidesOf({ type, depths, ours, theirs }: Scenario) {
    const line = LINES[type];
    const [open, close] = WRAP[type];
    const baseLines = depths.map((depth, n) => line(n, n === 0 ? 0 : depth));
    const documentOf = (lines: readonly string[]) =>
      `# Top\n\n${[...open, ...lines, ...close].join('\n')}\n\nEnd.\n`;
    const edited = (side: Scenario['ours'], first: number) => {
      const slots = baseLines.map((text) => [text]);
      side.forEach(({ at, kind, depth, shared }, index) => {
        const fresh = shared ? line(300 + at, 0) : line(first + index, depth);
        if (kind === 'insert') slots[at].push(fresh);
        else slots[at].splice(0, 1, ...(kind === 'change' ? [fresh] : []));
      });
      return slots.flat();
    };
    return {
      base: documentOf(baseLines),
      ours: documentOf(edited(ours, 100)),
      theirs: documentOf(edited(theirs, 200)),
    };
  }

  const contentLines = (md: string): string[] => md.split('\n').filter((line) => line !== '');
  const linesUnderParents = (md: string): string[] => {
    let parent = '';
    return contentLines(md).map((line) => {
      if (!line.startsWith(' ')) parent = line;
      return `${parent} > ${line}`;
    });
  };

  test('any two edits keep every line owed, and a joined line stays single and under its parent', () => {
    let joined = 0;
    fc.assert(
      fc.property(scenario, (generated) => {
        const { base, ours, theirs } = sidesOf(generated);
        fc.pre(ours !== base && theirs !== base && ours !== theirs);
        const outcome = reconcile({ documentPath, base, ours, theirs });
        if (outcome.kind !== 'merged' && outcome.kind !== 'both-kept')
          throw new Error(`unexpected ${outcome.kind}`);
        const { newContent } = outcome;
        const baseLines = contentLines(base);
        const ourLines = contentLines(ours);
        const theirLines = contentLines(theirs);
        const result = contentLines(newContent);
        const ourAdded = ourLines.filter((line) => !baseLines.includes(line));
        const theirAdded = theirLines.filter((line) => !baseLines.includes(line));
        const owed = [
          ...ourAdded,
          ...theirAdded,
          ...baseLines.filter((line) => ourLines.includes(line) && theirLines.includes(line)),
        ];
        expect(result).toEqual(expect.arrayContaining(owed));
        if (outcome.kind === 'merged') {
          if (ourAdded.length > 0 && theirAdded.length > 0) joined++;
          expect([...result].sort()).toEqual([...new Set(owed)].sort());
          for (const side of [ourLines, theirLines])
            expect(result.filter((line) => side.includes(line))).toEqual(
              side.filter((line) => result.includes(line)),
            );
          expect(rootTypes(newContent)).toEqual(rootTypes(base));
          if (generated.type === 'list') {
            const sides = [...linesUnderParents(ours), ...linesUnderParents(theirs)];
            expect(sides).toEqual(expect.arrayContaining(linesUnderParents(newContent)));
          }
        }
        if (newContent !== theirs) {
          expect(
            reconcile({ documentPath, base: theirs, ours: newContent, theirs: newContent }),
          ).toMatchObject({ kind: 'merged', newContent });
        }
      }),
      { numRuns: 300, seed: 3 },
    );
    expect(joined).toBeGreaterThan(0);
  });

  test('repeated rounds of edits to different rows never add a second table', () => {
    let saved = `${rows}\n`;
    for (let round = 1; round <= 6; round++) {
      const outcome = reconcile({
        documentPath,
        base: saved,
        ours: saved.replace(/\| Pears \| \d+ \|/, `| Pears | ${round}0 |`),
        theirs: saved.replace(/\| Plums \| \d+ \|/, `| Plums | ${round}5 |`),
      });
      if (outcome.kind !== 'merged') throw new Error(`expected merged, got ${outcome.kind}`);
      saved = outcome.newContent;
    }
    expect(saved).toBe(`${rows.replace('| 1 |', '| 60 |').replace('| 2 |', '| 65 |')}\n`);
  });
});

describe('checkMergeOutput', () => {
  const base = 'Intro.\n\n    code\n\nAfter.\n';
  const ours = 'Intro.\n\n    code\n\nAfter.\n\n- new item\n';
  const theirs = 'Intro.\n\n    code\n\nAfter EDITED.\n';

  test('accepts the merge reconcile produces', () => {
    const outcome = reconcile({ documentPath, base, ours, theirs });
    expect(outcome).toMatchObject({
      kind: 'merged',
      newContent: 'Intro.\n\n    code\n\nAfter EDITED.\n\n- new item\n',
    });
    expect(
      checkMergeOutput({
        ...cleanMerge,
        base,
        ours,
        theirs,
        newContent: 'Intro.\n\n    code\n\nAfter EDITED.\n\n- new item\n',
      }),
    ).toBeNull();
  });

  test('refuses a duplicated block', () => {
    expect(
      checkMergeOutput({
        ...cleanMerge,
        base,
        ours,
        theirs,
        newContent: 'Intro.\n\n    code\n\nAfter EDITED.\n\n- new item\n\n- new item\n',
      }),
    ).toEqual({ check: 'single-occurrence', outputBlockIndex: 4 });
  });

  test('refuses a respelled untouched block', () => {
    expect(
      checkMergeOutput({
        ...cleanMerge,
        base,
        ours,
        theirs,
        newContent: 'Intro.\n\ncode\n\nAfter EDITED.\n\n- new item\n',
      }),
    ).toEqual({ check: 'untouched-verbatim', baseBlockIndex: 1 });
  });

  test('refuses an untouched block whose line endings were respelled without a whole-file conversion', () => {
    expect(
      checkMergeOutput({
        ...cleanMerge,
        base: 'A.\r\nA2.\r\n\r\nB.\r\n',
        ours: 'A.\r\nA2.\r\n\r\nB ours.\r\n',
        theirs: 'A.\r\nA2.\r\n\r\nB ours.\r\n\r\nC.\r\n',
        newContent: 'A.\nA2.\r\n\r\nB ours.\r\n\r\nC.\r\n',
      }),
    ).toEqual({ check: 'untouched-verbatim', baseBlockIndex: 0 });
  });

  test('refuses a side block that lost bytes', () => {
    expect(
      checkMergeOutput({
        ...cleanMerge,
        base: 'A.\n\nB.\n',
        ours: 'A.\n\nLine one  \nLine two\n',
        theirs: 'A theirs.\n\nB.\n',
        newContent: 'A theirs.\n\nLine one\nLine two\n',
      }),
    ).toEqual({ check: 'side-bytes', side: 'ours', sideBlockIndex: 1 });
  });

  test('refuses a side block that is missing', () => {
    expect(
      checkMergeOutput({
        ...cleanMerge,
        base,
        ours,
        theirs,
        newContent: 'Intro.\n\n    code\n\nAfter EDITED.\n',
      }),
    ).toEqual({ check: 'side-bytes', side: 'ours', sideBlockIndex: 3 });
  });

  test('refuses an output whose blocks are all faithful but one now parses as a different construct', () => {
    expect(
      checkMergeOutput({
        ...cleanMerge,
        base,
        ours,
        theirs,
        newContent: 'Intro.\n\n- new item\n\n    code\n\nAfter EDITED.\n',
      }),
    ).toEqual({ check: 'construct', outputBlockIndex: 2 });
  });
});

describe('documents the strict parse rejects', () => {
  test('an unparseable block nobody touched does not stop an ordinary merge', () => {
    const outcome = reconcile({
      documentPath,
      base: '# T\n\nA.\n\n<Foo>broken</Bar>\n\nB.\n',
      ours: '# T\n\nA ours.\n\n<Foo>broken</Bar>\n\nB.\n',
      theirs: '# T\n\nA.\n\n<Foo>broken</Bar>\n\nB theirs.\n',
    });
    expect(outcome).toEqual({
      kind: 'merged',
      newContent: '# T\n\nA ours.\n\n<Foo>broken</Bar>\n\nB theirs.\n',
      mergedBlocks: 4,
    });
  });

  test('an output that fails to parse when every source parses is refused as a parse failure', () => {
    expect(
      checkMergeOutput({
        ...cleanMerge,
        base: 'A\n\nB\n',
        ours: 'A\n\n<Foo>\n\nB\n\n</Foo>\n',
        theirs: 'A\n\nB theirs\n',
        newContent: 'A\n\n</Foo>\n\nB theirs\n\n<Foo>\n',
      }),
    ).toEqual({ check: 'parse' });
  });
});

describe('a skipped construct check is counted once per merge', () => {
  test('a source the strict parse rejects counts one skip; an ordinary merge counts none', () => {
    const before = getMetrics().reconcileConstructCheckSkipped;
    reconcile({ documentPath, base: 'A\n\nB\n', ours: 'A ours\n\nB\n', theirs: 'A\n\nB theirs\n' });
    expect(getMetrics().reconcileConstructCheckSkipped).toBe(before);
    reconcile({
      documentPath,
      base: '# T\n\nA.\n\n<Foo>broken</Bar>\n\nB.\n',
      ours: '# T\n\nA ours.\n\n<Foo>broken</Bar>\n\nB.\n',
      theirs: '# T\n\nA.\n\n<Foo>broken</Bar>\n\nB theirs.\n',
    });
    expect(getMetrics().reconcileConstructCheckSkipped).toBe(before + 1);
  });

  test('an oversized merge counts one skip', () => {
    const padding = 'Filler words. '.repeat(Math.ceil((MAX_CONSTRUCT_CHECK_BYTES + 1024) / 14));
    const before = getMetrics().reconcileConstructCheckSkipped;
    const outcome = reconcile({
      documentPath,
      base: `${padding}\n\nA\n\nB\n`,
      ours: `${padding}\n\nA ours\n\nB\n`,
      theirs: `${padding}\n\nA\n\nB theirs\n`,
    });
    expect(outcome.kind).toBe('merged');
    expect(getMetrics().reconcileConstructCheckSkipped).toBe(before + 1);
  });
});

describe('the construct check size bound', () => {
  const filler = (bytes: number): string => 'Filler words. '.repeat(Math.ceil(bytes / 14));
  const shape = (padding: string) => ({
    ...cleanMerge,
    base: `${padding}\n\nIntro.\n\n    code\n\nAfter.\n`,
    ours: `${padding}\n\nIntro.\n\n    code\n\nAfter.\n\n- new item\n`,
    theirs: `${padding}\n\nIntro.\n\n    code\n\nAfter EDITED.\n`,
    newContent: `${padding}\n\nIntro.\n\n- new item\n\n    code\n\nAfter EDITED.\n`,
  });

  test('a construct-changing output under the bound is refused', () => {
    expect(checkMergeOutput(shape(filler(1024)))).toEqual({
      check: 'construct',
      outputBlockIndex: 3,
    });
  });

  test('the same output over the bound is not refused, since only the byte checks run', () => {
    expect(checkMergeOutput(shape(filler(MAX_CONSTRUCT_CHECK_BYTES + 1024)))).toBeNull();
  });
});
