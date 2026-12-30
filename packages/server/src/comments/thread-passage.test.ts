import { Session } from 'node:inspector/promises';
import { COMMENT_THREAD_MARK_NAME, findCommentThreadRange } from '@inkeep/openknowledge-core';
import { captureSelectionContext } from '@inkeep/openknowledge-core/comments/anchor-search';
import type { CommentTarget } from '@inkeep/openknowledge-core/comments-api';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { initProseMirrorDoc, updateYFragment } from '@tiptap/y-tiptap';
import { describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { composeAndWriteRawBody } from '../bridge-intake.ts';
import { FILE_WATCHER_ORIGIN } from '../external-change.ts';
import { mdManager, schema } from '../md-manager.ts';
import { setupServerObservers } from '../server-observers.ts';
import { type CommentPassageThread, commentThreadPassagesInDocument } from './thread-passage.ts';

function passagesIn(document: Y.Doc, threads: readonly CommentPassageThread[]) {
  return commentThreadPassagesInDocument(document, threads).passages;
}

function parse(markdown: string): PmNode {
  return schema.nodeFromJSON(mdManager.parse(markdown));
}

function rangeOf(doc: PmNode, phrase: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null || !node.isText || node.text == null) return true;
    const at = node.text.indexOf(phrase);
    if (at !== -1) found = { from: pos + at, to: pos + at + phrase.length };
    return true;
  });
  if (found === null) throw new Error(`phrase not found: ${phrase}`);
  return found;
}

function withThread(doc: PmNode, phrase: string, threadId: string): PmNode {
  const { from, to } = rangeOf(doc, phrase);
  const transform = new Transform(doc);
  transform.addMark(from, to, schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId }));
  return transform.doc;
}

function savedDocument(
  editor: PmNode,
  source: string | null = mdManager.serialize(editor.toJSON()),
): Y.Doc {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  doc.transact(() => {
    updateYFragment(doc, fragment, editor, { mapping: new Map(), isOMark: new Map() });
    if (source !== null) doc.getText('source').insert(0, source);
  });
  return doc;
}

function agentWrittenDocument(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getText('source').insert(0, markdown);
  return doc;
}

const textThread = (threadId: string, target: Partial<CommentTarget> = {}) => ({
  threadId,
  target: { kind: 'text', ...target } as CommentTarget,
});

describe('a comment keeps its passage after a file rewrite', () => {
  const section = (heading: string, owner: string, state: string) =>
    `## ${heading}\n\n- Owner: ${owner}\n- State: ${state}\n`;

  const icons = section('Icons', 'Omar', 'starts in June');
  const login = section('Login page', 'Mei', 'needs a second look');
  const docs = section('Docs', 'Mei', 'on hold until May');
  const deck = section('Sales deck', 'Dana', 'waiting for legal');

  test.each([
    {
      when: 'a sentence that begins with the same word is added in front of it',
      quote: 'The team caches images.',
      before: 'The app is slow. The team caches images. Ana will check that on Monday.\n',
      after:
        'The app is slow. The site is down. The team caches images. Ana will check that on Monday.\n',
    },
    {
      when: 'a function that ends with the same line is added below it',
      quote: 'return true;',
      before:
        '```js\nfunction a() {\n  one();\n  return true;\n}\n\nfunction c() {\n  two();\n}\n```\n',
      after:
        '```js\nfunction a() {\n  one();\n  return true;\n}\n\nfunction b() {\n  mid();\n  return true;\n}\n\nfunction c() {\n  two();\n}\n```\n',
    },
    {
      when: 'the preceding sentence with the same first word is deleted',
      quote: 'The team caches images.',
      before:
        'Hello to all of you. The app is slow. The team caches images. Ana will check that on Monday.\n',
      after: 'Hello to all of you. The team caches images. Ana will check that on Monday.\n',
    },
    {
      when: 'the last sentence with the same ending is deleted',
      quote: 'The team caches images.',
      before: 'Ana will check that on Monday. The team caches images. Ben draws the maps.\n',
      after: 'Ana will check that on Monday. The team caches images.\n',
    },
    {
      when: 'another sentence moves to the front',
      quote: 'Ana also books the room.',
      before:
        'The team caches every image. We tell the partners first. Ana also books the room. Support answers within a day.\n',
      after:
        'Support answers within a day. The team caches every image. We tell the partners first. Ana also books the room.\n',
    },
    {
      when: 'its own sentence moves to the front',
      quote: 'Ana prints',
      before:
        'The team caches every image. Ana prints the badges. Lunch is at noon. Refunds need a receipt.\n',
      after:
        'Ana prints the badges. The team caches every image. Lunch is at noon. Refunds need a receipt.\n',
    },
    ...[
      {
        when: 'the first and the last section trade places',
        before: [icons, login, docs, deck],
        after: [deck, login, docs, icons],
      },
      {
        when: 'its section moves to the top',
        before: [icons, login, deck],
        after: [deck, icons, login],
      },
      {
        when: 'its section moves to the end',
        before: [deck, icons, login],
        after: [icons, login, deck],
      },
    ].map(({ when, before, after }) => ({
      when,
      quote: 'waiting for legal',
      before: before.join('\n'),
      after: after.join('\n'),
    })),
  ])('when $when', ({ before, after, quote }) => {
    const doc = new Y.Doc();
    const xmlFragment = doc.getXmlFragment('default');
    const ytext = doc.getText('source');
    const rewrite = (next: string) =>
      doc.transact(() => {
        composeAndWriteRawBody(doc, next, 'file-watcher');
      }, FILE_WATCHER_ORIGIN);
    rewrite(before);
    onTestFinished(
      setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema, documentPath: 'page.md' }),
    );
    const { doc: page, meta } = initProseMirrorDoc(xmlFragment, schema);
    expect(page.textContent.split(quote)).toHaveLength(2);
    const { from, to } = rangeOf(page, quote);
    const threadId = 'thread-1';
    const thread = textThread(threadId, { quote, ...captureSelectionContext(page, from, to) });
    doc.transact(() => {
      updateYFragment(doc, xmlFragment, withThread(page, quote, threadId), meta);
    }, 'person');
    const passage = () => passagesIn(doc, [thread]).get(threadId);
    expect(passage()).toEqual({ kind: 'current', text: quote });

    rewrite(after);

    expect(ytext.toString()).toBe(after);
    expect(passage()).toEqual({ kind: 'current', text: quote });
    const rebuilt = initProseMirrorDoc(xmlFragment, schema).doc;
    expect(findCommentThreadRange(rebuilt, threadId)).toEqual({
      threadId,
      ...rangeOf(rebuilt, quote),
    });
  });
});

describe('the current passage of a comment thread in a saved document', () => {
  test('a thread made in the app reads the text its marker covers', () => {
    const document = savedDocument(
      withThread(parse('Pricing starts at ten dollars a month.'), 'ten dollars', 'thread-1'),
    );

    expect(passagesIn(document, [textThread('thread-1')])).toEqual(
      new Map([['thread-1', { kind: 'current', text: 'ten dollars' }]]),
    );
  });

  test('a thread split across table cells reads every cell, not only the first', () => {
    const table = parse('| Step | Owner |\n| --- | --- |\n| Invite people | Admin |');
    const split = withThread(withThread(table, 'Invite people', 'thread-1'), 'Admin', 'thread-1');

    expect(passagesIn(savedDocument(split), [textThread('thread-1')]).get('thread-1')).toEqual({
      kind: 'current',
      text: 'Invite people\nAdmin',
    });
  });

  test('after the marked text is edited in the app the thread reads the new text', () => {
    const marked = withThread(
      parse('Pricing starts at ten dollars a month.'),
      'ten dollars',
      'thread-1',
    );
    const { from, to } = rangeOf(marked, 'ten');
    const typed = schema.text('twelve', marked.nodeAt(from)?.marks);
    const edited = new Transform(marked).replaceWith(from, to, typed).doc;

    expect(passagesIn(savedDocument(edited), [textThread('thread-1')]).get('thread-1')).toEqual({
      kind: 'current',
      text: 'twelve dollars',
    });
  });

  test('a thread whose marked text was deleted has lost its passage', () => {
    const marked = withThread(
      parse('Pricing starts at ten dollars a month.\n\nSee the billing policy.'),
      'ten dollars',
      'thread-1',
    );
    const deleted = new Transform(marked).delete(0, marked.child(0).nodeSize).doc;

    expect(passagesIn(savedDocument(deleted), [textThread('thread-1')])).toEqual(
      new Map([['thread-1', { kind: 'lost', reason: null }]]),
    );
  });

  test('an agent’s later rewrite of the source text wins over the marker the editor last saved', () => {
    const editor = withThread(
      parse('Pricing starts at ten dollars a month.\n\nSee the billing policy.'),
      'ten dollars',
      'thread-1',
    );
    const threads = [textThread('thread-1')];

    expect(
      passagesIn(
        savedDocument(editor, 'Pricing starts at ten dollars a month.\n\nSee the refund rules.\n'),
        threads,
      ).get('thread-1'),
    ).toEqual({ kind: 'current', text: 'ten dollars' });
    expect(
      passagesIn(savedDocument(editor, 'Nothing about money here.\n'), threads).get('thread-1'),
    ).toEqual({ kind: 'lost', reason: null });
  });

  test('a marker inside a run of identical words is read as saved when the source text only differs by line endings', () => {
    const markdown = Array.from({ length: 120 }, () => 'word').join(' ');
    const parsed = parse(markdown);
    const at = 1 + 'word '.length * 60;
    const editor = new Transform(parsed).addMark(
      at,
      at + 'word'.length,
      schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId: 'thread-1' }),
    ).doc;

    expect(
      passagesIn(savedDocument(editor, `${markdown}\r\n`), [textThread('thread-1')]).get(
        'thread-1',
      ),
    ).toEqual({ kind: 'current', text: 'word' });
  });

  test('a thread made through the comments tool reads its quoted passage until the quote is gone', () => {
    const thread = textThread('thread-2', {
      quote: 'billing policy',
      prefix: 'See the ',
      suffix: '.',
    });

    expect(
      passagesIn(
        agentWrittenDocument(
          '---\ntitle: Pricing\n---\nPricing starts at ten dollars.\n\nSee the billing policy.\n',
        ),
        [thread],
      ).get('thread-2'),
    ).toEqual({ kind: 'current', text: 'billing policy' });
    expect(
      passagesIn(agentWrittenDocument('Pricing starts at ten dollars.\n'), [thread]).get(
        'thread-2',
      ),
    ).toEqual({ kind: 'lost', reason: null });
    expect(passagesIn(new Y.Doc(), [thread]).get('thread-2')).toEqual({
      kind: 'lost',
      reason: null,
    });
  });

  test('a quote whose saved context cannot break a tie between copies is lost as ambiguous, unlike a removed passage or one its context places', () => {
    const document = agentWrittenDocument(
      [
        'Review the copper sample.',
        'Store the silver sample.',
        'Review the copper sample.',
        'Label the amber jar.',
        'Ship the amber jar.',
      ].join('\n\n'),
    );

    expect(
      passagesIn(document, [
        textThread('repeated', { quote: 'Review the copper sample.' }),
        textThread('removed', { quote: 'Remove the violet sample.' }),
        textThread('deleted', {
          quote: 'Review the copper sample.',
          prefix: 'Before lunch, ',
          suffix: ' Then wash the trays.',
        }),
        textThread('unique', { quote: 'Store the silver sample.' }),
        textThread('chosen', { quote: 'amber jar', prefix: 'Ship the ' }),
      ]),
    ).toEqual(
      new Map([
        ['repeated', { kind: 'lost', reason: 'ambiguous' }],
        ['removed', { kind: 'lost', reason: null }],
        ['deleted', { kind: 'lost', reason: null }],
        ['unique', { kind: 'current', text: 'Store the silver sample.' }],
        ['chosen', { kind: 'current', text: 'amber jar' }],
      ]),
    );
  });

  test('a saved document without source text reads its editor content', () => {
    const document = savedDocument(
      withThread(parse('Pricing starts at ten dollars a month.'), 'a month', 'thread-1'),
      null,
    );

    expect(passagesIn(document, [textThread('thread-1')])).toEqual(
      new Map([['thread-1', { kind: 'current', text: 'a month' }]]),
    );
  });

  test('a marker wins over a stale quote, and document and property threads have no passage', () => {
    const document = savedDocument(
      withThread(parse('Pricing starts at ten dollars a month.'), 'a month', 'thread-1'),
    );

    expect(
      passagesIn(document, [
        textThread('thread-1', { quote: 'ten dollars' }),
        { threadId: 'thread-3', target: { kind: 'document' } },
        { threadId: 'thread-4', target: { kind: 'property', key: 'owner', path: [] } },
      ]),
    ).toEqual(new Map([['thread-1', { kind: 'current', text: 'a month' }]]));
  });
});

describe('which body a saved document’s passages are read from', () => {
  const marked = () =>
    withThread(parse('Pricing starts at ten dollars a month.'), 'ten dollars', 'thread-1');

  test('a document saved without source text reads its editor content alone', () => {
    expect(
      commentThreadPassagesInDocument(savedDocument(marked(), null), [textThread('thread-1')]).body,
    ).toBe('fragment-only');
  });

  test('a document whose source text matches its editor content reads as settled', () => {
    expect(
      commentThreadPassagesInDocument(savedDocument(marked()), [textThread('thread-1')]).body,
    ).toBe('settled');
  });

  test('a document whose source text moved ahead of its editor content is read from the source, keeping its markers', () => {
    const reading = commentThreadPassagesInDocument(
      savedDocument(marked(), 'Pricing starts at ten dollars a year.\n'),
      [textThread('thread-1')],
    );
    expect(reading.body).toBe('source-ahead');
    expect(reading.passages.get('thread-1')).toEqual({ kind: 'current', text: 'ten dollars' });
    expect(
      commentThreadPassagesInDocument(agentWrittenDocument('Pricing starts.\n'), []).body,
    ).toBe('source-ahead');
  });
});

test('one pass over the same prose distinguishes placed, tied and missing quotes', async ({
  onTestFinished,
}) => {
  const document = savedDocument(parse('Silver. Copper. Copper.'), null);
  const threads = [
    textThread('unique', { quote: '*Silver' }),
    textThread('tied', { quote: '*Copper' }),
    textThread('removed', { quote: '*Amber' }),
  ];
  const profiler = new Session();
  profiler.connect();
  onTestFinished(() => profiler.disconnect());
  await profiler.post('Profiler.enable');
  await profiler.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
  const passages = passagesIn(document, threads);
  const { result } = await profiler.post('Profiler.takePreciseCoverage');
  await profiler.post('Profiler.stopPreciseCoverage');
  expect(passages).toEqual(
    new Map([
      ['unique', { kind: 'current', text: 'Silver' }],
      ['tied', { kind: 'lost', reason: 'ambiguous' }],
      ['removed', { kind: 'lost', reason: null }],
    ]),
  );
  const calls = (file: string, name: string) =>
    result
      .filter(({ url }) => url.endsWith(`/comments/${file}.ts`))
      .flatMap((module) => module.functions)
      .filter((fn) => fn.functionName === name)
      .reduce((total, fn) => total + fn.ranges[0].count, 0);
  const builds = calls('anchor-search', 'buildTextIndex');
  expect(builds).toBeGreaterThan(0);
  expect.soft(builds).toBeLessThanOrEqual(3);
  expect.soft(calls('passage-match', 'matchPassages')).toBe(threads.length);
  expect.soft(calls('passage-match', 'compact')).toBe(threads.length + 1);
});

test('a tie in prose yields to a unique passage when a block separates the other copy', () => {
  const doc = parse(['a', '```mermaid', 'graph TD;', '```', 'b', 'and ab here'].join('\n\n'));
  expect(
    passagesIn(savedDocument(doc, null), [
      textThread('placed', { quote: 'ab' }),
      textThread('brackets', { quote: 'missing', prefix: 'a', suffix: 'b' }),
    ]),
  ).toEqual(
    new Map([
      ['placed', { kind: 'current', text: 'ab' }],
      ['brackets', { kind: 'lost', reason: null }],
    ]),
  );
});

test('a tie in prose stays ambiguous when the views with blocks hold no copy', () => {
  const doc = parse(
    ['a', '```mermaid', 'graph TD;', '```', 'b', 'a', '```mermaid', 'graph TD;', '```', 'b'].join(
      '\n\n',
    ),
  );
  expect(passagesIn(savedDocument(doc, null), [textThread('tied', { quote: 'ab' })])).toEqual(
    new Map([['tied', { kind: 'lost', reason: 'ambiguous' }]]),
  );
});
