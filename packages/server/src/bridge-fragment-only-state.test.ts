import type { Document } from '@hocuspocus/server';
import { COMMENT_THREAD_MARK_NAME, findCommentThreadRange } from '@inkeep/openknowledge-core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN, applyAgentMarkdownWrite } from './agent-sessions.ts';
import { withPreservedFragmentOnlyState } from './bridge-fragment-only-state.ts';
import { fragmentHasCommentThreadMark } from './comments/mark-bridge.ts';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
import {
  findXmlTextContaining,
  plainText,
  plainTextsContaining,
} from './fragment-text.test-helper.ts';
import { mdManager, schema } from './md-manager.ts';
import { setupServerObservers } from './server-observers.ts';

const BOB = 'Bob:';
const CANONICAL_CALLOUT =
  '<Callout type="info">\n  Bob: started\n\n  Other line.\n</Callout>\n\nAfter.\n';
const LIST_IN_CALLOUT =
  '<Callout type="info">\n\n- Bob: started\n- Carol: started\n\n</Callout>\n\nWrap up\n';
const AUTHORED_CALLOUT =
  '<Callout type="info">\n\nBob: started\n\nOther line.\n\n</Callout>\n\nAfter.\n';
const AUTHORED_NESTED_CALLOUTS =
  '<Callout type="info">\n\n<Callout type="warning">\n\nBob: started\n\n</Callout>\n\n</Callout>\n\nAfter.\n';
const AUTHORED_CALLOUT_IN_LIST =
  '- Item one\n\n  <Callout type="info">\n\n  Bob: started\n\n  </Callout>\n\n- Item two\n';

function parse(markdown: string): PMNode {
  return schema.nodeFromJSON(mdManager.parseWithFallback(markdown));
}

function serialize(node: PMNode): string {
  return mdManager.serialize(node.toJSON());
}

function applyTarget(doc: Y.Doc, fragment: Y.XmlFragment, target: PMNode): void {
  doc.transact(() => {
    updateYFragment(doc, fragment, target, { mapping: new Map(), isOMark: new Map() });
  });
}

interface Session {
  readonly doc: Y.Doc;
  readonly fragment: Y.XmlFragment;
  projected(): PMNode;
  drained(): string;
}

function seeded(seed: string | PMNode): Session {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  applyTarget(doc, fragment, typeof seed === 'string' ? parse(seed) : seed);
  const projected = (): PMNode => yXmlFragmentToProseMirrorRootNode(fragment, schema);
  return { doc, fragment, projected, drained: () => serialize(projected()) };
}

function typeAtEnd(session: Session, needle: string, typed: string): Y.XmlText {
  const typist = findXmlTextContaining(session.fragment, needle);
  if (!typist) throw new Error(`no fragment text holds ${JSON.stringify(needle)}`);
  const ops = typist.toDelta() as { attributes?: Record<string, unknown> }[];
  session.doc.transact(() => typist.insert(typist.length, typed, ops.at(-1)?.attributes ?? {}));
  return typist;
}

function tablesOf(node: Y.XmlFragment | Y.XmlElement): Y.XmlElement[] {
  return node.toArray().flatMap((child) => {
    if (!(child instanceof Y.XmlElement)) return [];
    return child.nodeName === 'table' ? [child] : tablesOf(child);
  });
}

function tableCellAt(fragment: Y.XmlFragment, row: number, column: number, table = 0): unknown {
  const cells = tablesOf(fragment)[table]?.get(row);
  return cells instanceof Y.XmlElement ? cells.get(column) : undefined;
}

interface Rederived {
  readonly derived: PMNode;
  readonly target: PMNode;
  eventsOn(typist: Y.XmlText): number;
}

function rederive(session: Session, next: string, typists: readonly Y.XmlText[] = []): Rederived {
  const derived = parse(next);
  const target = withPreservedFragmentOnlyState(session.fragment, schema, derived);
  const events = new Map<Y.XmlText, number>(typists.map((typist) => [typist, 0]));
  const listeners = typists.map((typist) => {
    const listener = (): void => {
      events.set(typist, (events.get(typist) ?? 0) + 1);
    };
    typist.observe(listener);
    return () => typist.unobserve(listener);
  });
  applyTarget(session.doc, session.fragment, target);
  for (const detach of listeners) detach();
  return { derived, target, eventsOn: (typist) => events.get(typist) ?? -1 };
}

function expectSerializerInvisible(result: Rederived): void {
  expect(serialize(result.target)).toBe(serialize(result.derived));
}

function expectSpaceKept(
  session: Session,
  result: Rederived,
  needle: string,
  expected: string,
): void {
  expect(plainTextsContaining(session.fragment, needle)).toEqual([expected]);
  expectSerializerInvisible(result);
}

function expectCarried(
  session: Session,
  result: Rederived,
  typist: Y.XmlText,
  needle: string,
  expected: string,
): void {
  expectSpaceKept(session, result, needle, expected);
  expect(findXmlTextContaining(session.fragment, needle)).toBe(typist);
  expect(result.eventsOn(typist)).toBe(0);
}

function expectDerivedWins(session: Session, result: Rederived): void {
  expect(session.projected().toJSON().content).toEqual(result.derived.toJSON().content);
  expectSerializerInvisible(result);
}

describe('withPreservedFragmentOnlyState returns the derived node untouched', () => {
  test('when no paragraph or heading in the fragment ends in typed whitespace', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    const derived = parse('- Bob: started\n- Carol: started!\n');

    expect(withPreservedFragmentOnlyState(session.fragment, schema, derived)).toBe(derived);
  });

  test('when the only trailing whitespace sits inside marked text', () => {
    const session = seeded('Intro\n\n- Bob: **started**\n- Carol: started\n');
    typeAtEnd(session, BOB, ' ');
    const derived = parse('Intro\n\n- Bob: **started**\n- Carol: started!\n');

    expect(withPreservedFragmentOnlyState(session.fragment, schema, derived)).toBe(derived);
  });
});

describe('a re-derive keeps a typist trailing space the Y.Text change did not touch', () => {
  test('on a list-item paragraph when another item changes', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('- Carol: started', '- Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('on a top-level paragraph when another paragraph changes', () => {
    const session = seeded('Bob: started\n\nCarol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('Carol: started', 'Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('on a heading when the paragraph below changes', () => {
    const session = seeded('# Bob: started\n\nCarol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('Carol: started', 'Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('in a table cell when another row changes', () => {
    const session = seeded(
      '| Name | Status |\n| --- | --- |\n| Bob: started | x |\n| Carol | y |\n',
    );
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(session, session.drained().replace('| Carol |', '| Carol! |'), [
      typist,
    ]);

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('for a run of trailing tabs and spaces', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped \t\t');
    const result = rederive(
      session,
      session.drained().replace('- Carol: started', '- Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped \t\t');
  });

  test('after a hard break that ends the paragraph and already reads <br />', () => {
    const session = seeded('Bob: started<br />\n\nCarol: started\n');
    const paragraph = findXmlTextContaining(session.fragment, BOB)?.parent as Y.XmlElement;
    const typist = new Y.XmlText(' ');
    session.doc.transact(() => paragraph.insert(paragraph.length, [typist]));
    const result = rederive(session, session.drained().replace('Carol: started', 'Carol: done'), [
      typist,
    ]);

    expect(findXmlTextContaining(session.fragment, BOB)?.parent).toBe(paragraph);
    const kept = paragraph.toArray();
    expect((kept[1] as Y.XmlElement).getAttribute('sourceRaw')).toBe('<br />');
    expect(kept.at(-1)).toBe(typist);
    expect(plainText(typist)).toBe(' ');
    expect(result.eventsOn(typist)).toBe(0);
    expect(plainTextsContaining(session.fragment, 'Carol')).toEqual(['Carol: done']);
    expectSerializerInvisible(result);
  });

  test('after a hard break that ends the paragraph and has no source spelling yet', () => {
    const session = seeded('Bob: started\n\nCarol: started\n');
    const paragraph = findXmlTextContaining(session.fragment, BOB)?.parent as Y.XmlElement;
    session.doc.transact(() =>
      paragraph.insert(paragraph.length, [new Y.XmlElement('hardBreak'), new Y.XmlText(' ')]),
    );
    const result = rederive(session, session.drained().replace('Carol: started', 'Carol: done'));

    const kept = paragraph.toArray();
    expect((kept[1] as Y.XmlElement).getAttribute('sourceRaw')).toBe('<br />');
    expect(plainText(kept.at(-1) as Y.XmlText)).toBe(' ');
    expectSerializerInvisible(result);
  });

  test('when the lines above and below it in the same list both change', () => {
    const session = seeded('- Alice: started\n- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session
        .drained()
        .replace('- Alice: started', '- Alice: done')
        .replace('- Carol: started', '- Carol: done'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('when a heading is inserted above it and the paragraph below changes', () => {
    const session = seeded('Intro\n\nBob: started\n\nCarol: started\n\nDave: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session
        .drained()
        .replace('Intro\n\n', 'Intro\n\n## Update\n\n')
        .replace('Carol: started', 'Carol: done'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('when the heading above the list and another item of the list both change', () => {
    const session = seeded('# Plan\n\n- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('# Plan', '# Plan!').replace('- Carol: started', '- Carol: done'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('when an agent replace adds a line directly above it and edits the line below', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      '- Alice: started\n- Bob: started shipped\n- Carol: started!\n',
    );

    expectSpaceKept(session, result, BOB, 'Bob: started shipped ');
  });

  test('when a paragraph is inserted directly above it and another deleted below', () => {
    const session = seeded('Intro\n\nBob: started\n\nCarol: started\n\nDave: started\n');
    typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session
        .drained()
        .replace('Intro\n\n', 'Intro\n\nNew line\n\n')
        .replace('Carol: started\n\n', ''),
    );

    expectSpaceKept(session, result, BOB, 'Bob: started shipped ');
  });

  test('when a paragraph is inserted directly above it', () => {
    const session = seeded('Intro\n\nBob: started\n\nCarol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('Intro\n\n', 'Intro\n\nNew line\n\n'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('inside a canonical-form Callout when text after it changes', () => {
    const session = seeded(CANONICAL_CALLOUT);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(session, session.drained().replace('After.', 'After!'), [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('in a list nested in a Callout when another item of that list changes', () => {
    const session = seeded(LIST_IN_CALLOUT);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('- Carol: started', '- Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('alongside a comment thread anchored on the same paragraph', () => {
    const base = parse('- Bob: started\n- Carol: started\n');
    let anchorFrom = -1;
    base.descendants((node, pos) => {
      if (anchorFrom === -1 && node.isText && node.textContent.startsWith('Bob')) anchorFrom = pos;
      return anchorFrom === -1;
    });
    const commented = new Transform(base).addMark(
      anchorFrom,
      anchorFrom + 'Bob'.length,
      schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId: 'thread-1' }),
    ).doc;
    const session = seeded(commented);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('- Carol: started', '- Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
    expect(fragmentHasCommentThreadMark(session.fragment)).toBe(true);
    const live = session.projected();
    const range = findCommentThreadRange(live, 'thread-1');
    expect(range).not.toBeNull();
    expect(live.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe('Bob');
  });

  test('without slowing down on a long blank run inside another paragraph', () => {
    const wide = `wide${' '.repeat(40_000)}gap`;
    const session = seeded(`Bob: started\n\n${wide}\n\nCarol: started\n`);
    typeAtEnd(session, BOB, ' ');
    const derived = parse(`Bob: started\n\n${wide}\n\nCarol: started!\n`);

    const start = performance.now();
    const target = withPreservedFragmentOnlyState(session.fragment, schema, derived);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(250);
    applyTarget(session.doc, session.fragment, target);
    expect(plainTextsContaining(session.fragment, BOB)).toEqual(['Bob: started ']);
    expect(plainTextsContaining(session.fragment, 'gap')).toEqual([wide]);
  });
});

describe('a re-derive keeps a typist trailing space when the Y.Text change is on the typist line', () => {
  const caretAtEnd = (typist: Y.XmlText): Y.RelativePosition =>
    Y.createRelativePositionFromTypeIndex(typist, typist.length, -1);

  function expectCaretAtEnd(session: Session, typist: Y.XmlText, caret: Y.RelativePosition): void {
    const at = Y.createAbsolutePositionFromRelativePosition(caret, session.doc);
    expect(at?.type).toBe(typist);
    expect(at?.index).toBe(typist.length);
  }

  test.each([
    ['a list item', '- Bob: started\n- Carol: started\n'],
    ['a paragraph', 'Bob: started\n\nCarol: started\n'],
    ['a heading', '# Bob: started\n\nCarol: started\n'],
    ['a table cell', '| Name | Status |\n| --- | --- |\n| Bob: started | x |\n'],
    ['a canonical Callout', CANONICAL_CALLOUT],
  ])('in %s, with the caret still behind the space', (_label, seed) => {
    const session = seeded(seed);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const caret = caretAtEnd(typist);
    const result = rederive(
      session,
      session.drained().replace('Bob: started shipped', 'Bob: finished, shipped'),
    );

    expectSpaceKept(session, result, BOB, 'Bob: finished, shipped ');
    expectCaretAtEnd(session, typist, caret);
  });

  test('when the word before the space is the one that changed', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const caret = caretAtEnd(typist);
    const result = rederive(session, session.drained().replace('started shipped', 'started done'));

    expectSpaceKept(session, result, BOB, 'Bob: started done ');
    expectCaretAtEnd(session, typist, caret);
  });
});

describe('a re-derive takes the derived node where the fragment differs beyond the dropped class', () => {
  test.each([
    ['a list item', '- Bob: started\n- Carol: started\n', '- \n- Carol: started\n'],
    ['a heading', '# Bob: started\n\nCarol: started\n', '#\n\nCarol: started\n'],
  ])('when the Y.Text change emptied the typist line in %s', (_label, seed, emptied) => {
    const session = seeded(seed);
    typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(session, emptied);

    expectDerivedWins(session, result);
  });

  test('for trailing whitespace the typist added inside a code block', () => {
    const session = seeded('```\nconst a = 1\n```\n\n- Bob: started\n- Carol: started\n');
    typeAtEnd(session, 'const a', ' ');
    const typist = typeAtEnd(session, BOB, ' ');
    const result = rederive(
      session,
      '```\nconst a = 1\n```\n\n- Bob: started\n- Carol: started!\n',
      [typist],
    );

    expect(plainTextsContaining(session.fragment, 'const a')).toEqual(['const a = 1']);
    expectCarried(session, result, typist, BOB, 'Bob: started ');
  });

  test('for trailing whitespace Y.Text holds inside a code block the fragment lacks', () => {
    const session = seeded('```\nconst a = 1 \n```\n\n- Bob: started\n- Carol: started\n');
    const coder = findXmlTextContaining(session.fragment, 'const a');
    session.doc.transact(() => coder?.delete((coder?.length ?? 1) - 1, 1));
    const typist = typeAtEnd(session, BOB, ' ');
    const result = rederive(
      session,
      '```\nconst a = 1 \n```\n\n- Bob: started\n- Carol: started!\n',
      [typist],
    );

    expect(plainTextsContaining(session.fragment, 'const a')).toEqual(['const a = 1 ']);
    expectCarried(session, result, typist, BOB, 'Bob: started ');
  });

  test('for a trailing no-break space', () => {
    const session = seeded('- Bob: started\n- Carol: started\n- Dave: started\n');
    typeAtEnd(session, BOB, '\u00a0');
    const typist = typeAtEnd(session, 'Dave:', ' ');
    const result = rederive(session, '- Bob: started\n- Carol: started!\n- Dave: started\n', [
      typist,
    ]);

    expect(plainTextsContaining(session.fragment, BOB)).toEqual(['Bob: started']);
    expectCarried(session, result, typist, 'Dave:', 'Dave: started ');
  });

  test.each([
    ['strong', '- Bob: **started**'],
    ['a link', '- Bob: [started](https://example.test)'],
    ['inline code', '- Bob: `started`'],
  ])('for a trailing space typed inside %s', (_label, bobLine) => {
    const session = seeded(`${bobLine}\n- Carol: started\n- Dave: started\n`);
    typeAtEnd(session, 'started', ' ');
    const typist = typeAtEnd(session, 'Dave:', ' ');
    const result = rederive(session, `${bobLine}\n- Carol: started!\n- Dave: started\n`, [typist]);

    expect(
      plainTextsContaining(session.fragment, 'started').filter((t) => t.endsWith(' ')),
    ).toEqual(['Dave: started ']);
    expect(session.projected().child(0).child(0).toJSON()).toEqual(
      result.derived.child(0).child(0).toJSON(),
    );
    expectCarried(session, result, typist, 'Dave:', 'Dave: started ');
  });

  test('for a whitespace-only paragraph', () => {
    const session = seeded('-\n- Carol: started\n- Dave: started\n');
    const empty = session.fragment.get(0) as Y.XmlElement;
    const paragraph = (empty.get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    session.doc.transact(() => paragraph.insert(paragraph.length, [new Y.XmlText(' ')]));
    const typist = typeAtEnd(session, 'Dave:', ' ');
    const result = rederive(session, '-\n- Carol: started!\n- Dave: started\n', [typist]);

    expect(session.projected().child(0).child(0).toJSON()).toEqual(
      result.derived.child(0).child(0).toJSON(),
    );
    expectCarried(session, result, typist, 'Dave:', 'Dave: started ');
  });

  test('for duplicated blocks, keeping the surviving copy space', () => {
    const session = seeded('Intro\n\nBob: started\n\nCarol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const paragraph = typist.parent as Y.XmlElement;
    const at = session.fragment.toArray().indexOf(paragraph);
    session.doc.transact(() => session.fragment.insert(at + 1, [paragraph.clone()]));
    expect(plainTextsContaining(session.fragment, BOB)).toHaveLength(2);
    const result = rederive(session, 'Intro\n\nBob: started shipped\n\nCarol: started!\n');

    expect(plainTextsContaining(session.fragment, BOB)).toEqual(['Bob: started shipped ']);
    expect(plainTextsContaining(session.fragment, 'Carol')).toEqual(['Carol: started!']);
    expectSerializerInvisible(result);
  });
});

function numberedLines(count: number, from: number, mark: string): string {
  return Array.from({ length: count }, (_, i) => `Line ${from + i}${mark}`).join('\n\n');
}

describe('past the edit budget a re-derive takes the derived blocks of the edited run only', () => {
  test('dropping the space on a typist line inside a run of more than 32 replaced blocks', () => {
    const session = seeded(
      `${numberedLines(40, 0, '.')}\n\nBob: started\n\n${numberedLines(40, 40, '.')}\n`,
    );
    typeAtEnd(session, BOB, ' ');
    const result = rederive(
      session,
      `${numberedLines(40, 0, '!')}\n\nBob: started\n\n${numberedLines(40, 40, '!')}\n`,
    );

    expectDerivedWins(session, result);
    expect(plainTextsContaining(session.fragment, BOB)).toEqual(['Bob: started']);
  });

  test('keeping the space on a typist line above more than 32 replaced blocks', () => {
    const session = seeded(`Bob: started\n\n${numberedLines(40, 0, '.')}\n`);
    const typist = typeAtEnd(session, BOB, ' ');
    const result = rederive(session, `Bob: started\n\n${numberedLines(40, 0, '!')}\n`, [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started ');
    expect(plainTextsContaining(session.fragment, 'Line 39')).toEqual(['Line 39!']);
  });

  test('keeping the space on a typist line below more than 32 replaced blocks', () => {
    const session = seeded(`${numberedLines(40, 0, '.')}\n\nBob: started\n`);
    const typist = typeAtEnd(session, BOB, ' ');
    const result = rederive(session, `${numberedLines(40, 0, '!')}\n\nBob: started\n`, [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started ');
    expect(plainTextsContaining(session.fragment, 'Line 0')).toEqual(['Line 0!']);
  });
});

function expectRawBlockDerivedWins(session: Session, result: Rederived, bobText: string): void {
  expectSerializerInvisible(result);
  expect(plainTextsContaining(session.fragment, BOB)).toEqual([bobText]);
  expect(session.projected().toJSON().content).toEqual(result.derived.toJSON().content);
}

describe('at a raw-preserving container a re-derive keeps the typist space only when the block bytes stay the same', () => {
  test('drops the space when Y.Text rewrites another line of a drained Callout back to its authored form', () => {
    const session = seeded(AUTHORED_CALLOUT);
    typeAtEnd(session, BOB, ' shipped ');
    expect(session.drained()).toBe(
      '<Callout type="info">\n  Bob: started shipped\n\n  Other line.\n</Callout>\n\nAfter.\n',
    );
    const result = rederive(
      session,
      '<Callout type="info">\n\nBob: started shipped\n\nOther line edited.\n\n</Callout>\n\nAfter.\n',
    );

    expectRawBlockDerivedWins(session, result, 'Bob: started shipped');
  });

  test.each([
    ['an exact revert of a drained Callout to its authored form', AUTHORED_CALLOUT],
    [
      'an edit after a Callout whose authored form Y.Text still holds undrained',
      AUTHORED_CALLOUT.replace('After.', 'After!'),
    ],
  ])('drops the space when the Callout itself is unchanged, for %s', (_label, next) => {
    const session = seeded(AUTHORED_CALLOUT);
    typeAtEnd(session, BOB, ' ');
    const result = rederive(session, next);

    expectRawBlockDerivedWins(session, result, 'Bob: started');
  });

  test('keeps the space in a canonical Callout nested in a canonical Callout when text after both changes', () => {
    const session = seeded(AUTHORED_NESTED_CALLOUTS);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    expect(session.drained()).toBe(
      '<Callout type="info">\n  <Callout type="warning">\n    Bob: started shipped\n  </Callout>\n</Callout>\n\nAfter.\n',
    );
    const result = rederive(session, session.drained().replace('After.', 'After!'), [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('drops the space when a drained nested Callout pair reverts to its authored form and text after it changes', () => {
    const session = seeded(AUTHORED_NESTED_CALLOUTS);
    typeAtEnd(session, BOB, ' ');
    const result = rederive(session, AUTHORED_NESTED_CALLOUTS.replace('After.', 'After!'));

    expectRawBlockDerivedWins(session, result, 'Bob: started');
  });

  test('keeps the space in a canonical Callout inside a list item when another item changes', () => {
    const session = seeded(AUTHORED_CALLOUT_IN_LIST);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    expect(session.drained()).toBe(
      '- Item one\n\n  <Callout type="info">\n    Bob: started shipped\n  </Callout>\n\n- Item two\n',
    );
    const result = rederive(session, session.drained().replace('Item two', 'Item two!'), [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('drops the space when a Callout inside a list item reverts to its authored form and another item changes', () => {
    const session = seeded(AUTHORED_CALLOUT_IN_LIST);
    typeAtEnd(session, BOB, ' ');
    const result = rederive(session, AUTHORED_CALLOUT_IN_LIST.replace('Item two', 'Item two!'));

    expectRawBlockDerivedWins(session, result, 'Bob: started');
  });
});

interface ObservedServer {
  readonly server: Y.Doc;
  source(): string;
  typeFromReplica(needle: string, typed: string): void;
  dispose(): void;
}

function observedServer(seed: string): ObservedServer {
  const server = new Y.Doc();
  server.transact(() => applyDiskContentToDoc(server, seed), FILE_WATCHER_ORIGIN);
  const dispose = setupServerObservers({
    doc: server,
    xmlFragment: server.getXmlFragment('default'),
    ytext: server.getText('source'),
    mdManager,
    schema,
    documentPath: 'all-hands/raw-container-controls',
  });
  const typeFromReplica = (needle: string, typed: string): void => {
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(server));
    replica.transact(() => {
      const text = findXmlTextContaining(replica.getXmlFragment('default'), needle);
      if (!text) throw new Error(`no fragment text holds ${JSON.stringify(needle)}`);
      text.insert(text.length, typed);
    });
    Y.applyUpdate(server, Y.encodeStateAsUpdate(replica, Y.encodeStateVector(server)), {
      source: 'connection',
      context: { origin: `wysiwyg-${needle}` },
    });
  };
  return { server, source: () => server.getText('source').toString(), typeFromReplica, dispose };
}

function asDocument(ydoc: Y.Doc): Document {
  return {
    name: 'all-hands/raw-container-controls.md',
    awareness: undefined,
    getText: (n: string) => ydoc.getText(n),
    getMap: (n: string) => ydoc.getMap(n),
    getXmlFragment: (n: string) => ydoc.getXmlFragment(n),
    transact: (fn: () => void, origin?: unknown) => ydoc.transact(fn, origin),
    on: ydoc.on.bind(ydoc),
    off: ydoc.off.bind(ydoc),
  } as unknown as Document;
}

const AGENT_REWRITTEN_CALLOUT =
  '<Callout type="info">\n\nBob: started shipped\n\nOther line edited.\n\n</Callout>\n\nAfter.\n';

const WRITES_OF_AN_AUTHORED_CALLOUT: ReadonlyArray<{
  writer: string;
  typed: string;
  written: string;
  write: (observed: ObservedServer) => void;
}> = [
  {
    writer: 'a file-watcher revert of a drained Callout to its authored form',
    typed: ' ',
    written: AUTHORED_CALLOUT,
    write: ({ server }) =>
      server.transact(() => applyDiskContentToDoc(server, AUTHORED_CALLOUT), FILE_WATCHER_ORIGIN),
  },
  {
    writer: 'a file-watcher revert of a drained Callout to its authored form with an edit after it',
    typed: ' ',
    written: AUTHORED_CALLOUT.replace('After.', 'After!'),
    write: ({ server }) =>
      server.transact(
        () => applyDiskContentToDoc(server, AUTHORED_CALLOUT.replace('After.', 'After!')),
        FILE_WATCHER_ORIGIN,
      ),
  },
  {
    writer: 'an agent replace writing a non-canonical Callout',
    typed: ' shipped ',
    written: AGENT_REWRITTEN_CALLOUT,
    write: ({ server }) =>
      server.transact(
        () => applyAgentMarkdownWrite(asDocument(server), AGENT_REWRITTEN_CALLOUT, 'replace'),
        AGENT_WRITE_ORIGIN,
      ),
  },
];

describe('through the real observers a written Callout keeps its bytes while a typist space sits inside it', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-05T16:32:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test.each(WRITES_OF_AN_AUTHORED_CALLOUT.map((row) => [row.writer, row] as const))(
    '%s, then an unrelated keystroke after the Callout',
    (_writer, { typed, written, write }) => {
      const observed = observedServer(AUTHORED_CALLOUT);
      try {
        vi.setSystemTime(Date.now() + 30_000);
        observed.typeFromReplica(BOB, typed);
        expect(observed.source()).toBe(
          CANONICAL_CALLOUT.replace('Bob: started', `Bob: started${typed.trimEnd()}`),
        );
        expect(plainTextsContaining(observed.server.getXmlFragment('default'), BOB)).toEqual([
          `Bob: started${typed}`,
        ]);
        vi.setSystemTime(Date.now() + 30_000);

        write(observed);

        expect(observed.source()).toBe(written);
        expect(
          serialize(
            yXmlFragmentToProseMirrorRootNode(observed.server.getXmlFragment('default'), schema),
          ),
        ).toBe(written);

        vi.setSystemTime(Date.now() + 30_000);
        observed.typeFromReplica('After', 'x');

        expect(observed.source()).toBe(written.replace(/\n$/, 'x\n'));
      } finally {
        observed.dispose();
      }
    },
  );
});

describe('a re-derive keeps an empty last cell the page shows and the Markdown leaves out', () => {
  const PAGE = `Notes

| Day | Place | Cost |
| --- | --- | --- |
| Mon | Rome |  |
| Tue | Pisa | 20 |
| Wed |  |  |

| Who | Seat |
| --- | --- |
| Ann |  |
`;
  const SHORT = PAGE.replaceAll(/(?:\| {2})+\|$/gm, '|');
  const cells = (page: PMNode): string[][] => {
    const found: string[][] = [];
    page.descendants((node) => {
      if (node.type.name === 'tableRow') found.push(node.children.map((cell) => cell.textContent));
    });
    return found;
  };
  const DAYS = ['Day', 'Place', 'Cost'];
  const MON = ['Mon', 'Rome', ''];
  const TUE = ['Tue', 'Pisa', '20'];
  const WED = ['Wed', '', ''];
  const SEATS = [
    ['Who', 'Seat'],
    ['Ann', ''],
  ];
  const COPY = '| Who | Seat |\n| --- | --- |\n| Ann |\n';

  test.each([
    {
      change: 'another paragraph changes',
      next: SHORT.replace('Notes', 'Notes!'),
      expected: [DAYS, MON, TUE, WED, ...SEATS],
      row: 1,
    },
    {
      change: 'another cell of the row changes',
      next: SHORT.replace('Rome', 'Siena'),
      expected: [DAYS, ['Mon', 'Siena', ''], TUE, WED, ...SEATS],
      row: 1,
    },
    {
      change: 'a row that starts the same is added above, and gets no empty cell',
      next: SHORT.replace('| Mon |', '| Mon |\n| Mon |'),
      expected: [DAYS, ['Mon'], MON, TUE, WED, ...SEATS],
      row: 2,
    },
    {
      change: 'the row below is deleted',
      next: SHORT.replace('| Tue | Pisa | 20 |\n', ''),
      expected: [DAYS, MON, WED, ...SEATS],
      row: 1,
    },
    {
      change: 'the last row is deleted',
      next: SHORT.replace('| Wed |\n', ''),
      expected: [DAYS, MON, TUE, ...SEATS],
      row: 1,
    },
    {
      change: 'a table is added below',
      next: `${SHORT}\n| A | B |\n| --- | --- |\n| x |\n`,
      expected: [DAYS, MON, TUE, WED, ...SEATS, ['A', 'B'], ['x']],
      row: 1,
    },
  ])('when $change, with the same cell still in place', ({ next, expected, row }) => {
    const session = seeded(PAGE);
    const cell = tableCellAt(session.fragment, 1, 2);
    rederive(session, next);

    expect(cells(session.projected())).toEqual(expected);
    expect(tableCellAt(session.fragment, row, 2)).toBe(cell);
  });

  test.each([
    {
      change: 'a table is added above',
      page: PAGE,
      next: SHORT.replace('Notes\n', 'Notes\n\n| A | B |\n| --- | --- |\n| x |\n'),
      expected: [['A', 'B'], ['x'], DAYS, MON, TUE, WED, ...SEATS],
      table: { before: 1, after: 2 },
    },
    {
      change: 'the table above is deleted',
      page: PAGE,
      next: `Notes\n\n${SHORT.slice(SHORT.indexOf('| Who'))}`,
      expected: SEATS,
      table: { before: 1, after: 0 },
    },
    {
      change: 'another paragraph changes above a copy of the table and the table',
      page: `Notes\n\n${COPY}\nThen\n\n${COPY.replace('| Ann |', '| Ann |  |')}`,
      next: `Notes!\n\n${COPY}\nThen\n\n${COPY}`,
      expected: [['Who', 'Seat'], ['Ann'], ...SEATS],
      table: { before: 1, after: 1 },
    },
    {
      change: 'another paragraph changes above a table in a list',
      page: 'Notes\n\n- Seats\n\n  | Who | Seat |\n  | --- | --- |\n  | Ann |  |\n',
      next: 'Notes!\n\n- Seats\n\n  | Who | Seat |\n  | --- | --- |\n  | Ann |\n',
      expected: SEATS,
      table: { before: 0, after: 0 },
    },
  ])('when $change, with the same cell still in place', ({ page, next, expected, table }) => {
    const session = seeded(page);
    const cell = tableCellAt(session.fragment, 1, 1, table.before);
    expect(cell).toBeInstanceOf(Y.XmlElement);
    rederive(session, next);

    expect(cells(session.projected())).toEqual(expected);
    expect(tableCellAt(session.fragment, 1, 1, table.after)).toBe(cell);
  });

  test.each([
    { change: 'a short row is moved up past it', cost: '20', days: ['Mon', 'Wed', 'Tue'] },
    { change: 'the rows are sorted the other way round', cost: '20', days: ['Wed', 'Tue', 'Mon'] },
    {
      change: 'a short row is moved up past it, and its last cell is written as empty',
      cost: '',
      days: ['Mon', 'Wed', 'Tue'],
    },
  ])('a full row stays the same row when $change', ({ cost, days }) => {
    const rows = [
      ['Mon', '| Mon | Rome |\n'],
      ['Tue', `| Tue | Pisa | ${cost} |\n`],
      ['Wed', '| Wed |\n'],
    ] as const;
    const head = '| Day | Place | Cost |\n| --- | --- | --- |\n';
    const session = seeded(`${head}| Mon | Rome |  |\n${rows[1][1]}| Wed |  |  |\n`);
    const cell = tableCellAt(session.fragment, 2, 2);
    rederive(session, `${head}${days.map((day) => new Map(rows).get(day)).join('')}`);

    expect(cells(session.projected()).map(([day]) => day)).toEqual(['Day', ...days]);
    expect(tableCellAt(session.fragment, 1 + days.indexOf('Tue'), 2)).toBe(cell);
  });

  test('a full table stays the same table when a short one is moved up past it', () => {
    const full = '| Day | Cost |\n| --- | --- |\n| Tue | 20 |\n';
    const seats = (last: string) => `| Who | Seat |\n| --- | --- |\n| Ann |${last}\n`;
    const session = seeded(`${full}\n${seats('  |')}`);
    const cell = tableCellAt(session.fragment, 1, 1);
    rederive(session, `${seats('')}\n${full}`);

    expect(tableCellAt(session.fragment, 1, 1, 1)).toBe(cell);
  });

  test('in a table of forty short rows, when one of them changes', () => {
    const rows = (last: string) =>
      Array.from({ length: 40 }, (_, i) => `| row ${i} |${last}\n`).join('');
    const head = '| Day | Place |\n| --- | --- |\n';
    const session = seeded(`${head}${rows('  |')}`);
    rederive(session, `${head}${rows('')}`.replace('| row 7 |', '| row seven |'));

    expect(cells(session.projected()).filter((row) => row.length === 1)).toEqual([]);
  });

  test.each([
    {
      cell: 'a cell whose words the Markdown took out, nor the empty one behind it',
      page: PAGE.replace('| Tue | Pisa | 20 |', '| Tue | Pisa |  |'),
      next: SHORT.replace('| Tue | Pisa | 20 |', '| Tue |'),
      expected: [DAYS, MON, ['Tue'], WED, ...SEATS],
    },
    {
      cell: 'a column the Markdown took out',
      page: 'Notes\n\n| A | B | C |\n| --- | --- | --- |\n| x | y | z |\n| v |  |  |\n',
      next: 'Notes\n\n| A | B |\n| --- | --- |\n| x | y |\n| v |\n',
      expected: [
        ['A', 'B'],
        ['x', 'y'],
        ['v', ''],
      ],
    },
    {
      cell: 'a cell in a component, whose Markdown would be written anew',
      page: 'Notes\n\n<Callout type="note">\n\n| A | B |\n| --- | --- |\n| x |  |\n\n</Callout>\n',
      next: 'Notes!\n\n<Callout type="note">\n\n| A | B |\n| --- | --- |\n| x |\n\n</Callout>\n',
      expected: [['A', 'B'], ['x']],
    },
  ])('but not $cell', ({ page, next, expected }) => {
    const session = seeded(page);
    rederive(session, next);

    expect(cells(session.projected())).toEqual(expected);
  });
});
