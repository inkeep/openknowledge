import {
  COMMENT_THREAD_MARK_NAME,
  MarkdownManager,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { withDerivedFragment } from './bash/commit-staged.ts';
import { type BridgeRaceRig, createBridgeRaceRig } from './bridge-race-rig.test-helper.ts';
import { fragmentHasCommentThreadMark } from './comments/mark-bridge.ts';
import { applyCommittedPublication, pairedStagedWritePublisher } from './committed-publication.ts';
import { plainText, plainTextsContaining, xmlTextContaining } from './fragment-text.test-helper.ts';
import { mdManager, schema } from './md-manager.ts';
import { getMetrics } from './metrics.ts';
import {
  getPreDrainController,
  type PairedWriteOrigin,
  settlePendingFragmentForPublication,
  setupServerObservers,
} from './server-observers.ts';
import { stageFileContentInto } from './staged-file-content.ts';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function stagedDoc(content: string): Y.Doc {
  const doc = new Y.Doc();
  cleanups.push(() => doc.destroy());
  stageFileContentInto(doc, content);
  return doc;
}

type ObserverOptions = Parameters<typeof setupServerObservers>[0];

function residentOf(
  source: Y.Doc,
  documentPath: string,
  observerOptions: Partial<ObserverOptions> = {},
): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
  const stop = setupServerObservers({
    doc,
    xmlFragment: doc.getXmlFragment('default'),
    ytext: doc.getText('source'),
    mdManager,
    schema,
    documentPath,
    ...observerOptions,
  });
  cleanups.push(() => doc.destroy(), stop);
  return doc;
}

function fragmentMarkdown(doc: Y.Doc): string {
  return mdManager.serialize(
    yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema).toJSON(),
  );
}

function typeInFragment(doc: Y.Doc, markdown: string): Uint8Array {
  const keystroke = 'wysiwyg-keystroke';
  let frame: Uint8Array | undefined;
  const capture = (update: Uint8Array, origin: unknown) => {
    if (origin === keystroke) frame = update;
  };
  doc.on('update', capture);
  try {
    doc.transact(() => {
      updateYFragment(
        doc,
        doc.getXmlFragment('default'),
        schema.nodeFromJSON(mdManager.parse(markdown)),
        { mapping: new Map(), isOMark: new Map() },
      );
    }, keystroke);
  } finally {
    doc.off('update', capture);
  }
  if (frame === undefined) throw new Error('the keystroke changed nothing');
  return frame;
}

test('a committed revision keeps a keystroke the resident derived before the log held it', () => {
  const base = stagedDoc('# Notes\n\nalpha\n');
  const resident = residentOf(base, 'notes');
  const frame = typeInFragment(resident, '# Notes\n\nalpha\n\nbravo typed\n');
  expect(resident.getText('source').toString()).toContain('bravo typed');

  const log = new Y.Doc();
  cleanups.push(() => log.destroy());
  Y.applyUpdate(log, Y.encodeStateAsUpdate(base));
  Y.applyUpdate(log, frame);
  expect(log.getText('source').toString()).not.toContain('bravo typed');
  stageFileContentInto(log, '# Notes\n\nalpha edited outside\n');
  const residentDrains = Y.diffUpdate(Y.encodeStateAsUpdate(resident), Y.encodeStateVector(log));

  const appended = applyCommittedPublication(
    resident,
    'notes',
    Y.encodeStateAsUpdate(log),
    undefined,
  );

  const text = resident.getText('source').toString();
  expect(text).toContain('alpha edited outside');
  expect(text).toContain('bravo typed');
  expect(fragmentMarkdown(resident)).toBe(text);
  expect(appended).not.toBeNull();

  const stored = new Y.Doc();
  cleanups.push(() => stored.destroy());
  Y.applyUpdate(stored, Y.encodeStateAsUpdate(log));
  Y.applyUpdate(stored, residentDrains);
  if (appended !== null) Y.applyUpdate(stored, appended);
  expect(stored.getText('source').toString()).toBe(text);
  expect(fragmentMarkdown(stored)).toBe(fragmentMarkdown(resident));
});

test('a committed revision the resident already holds appends nothing', () => {
  const committed = stagedDoc('# Notes\n\nalpha\n');
  const resident = residentOf(committed, 'notes');

  expect(
    applyCommittedPublication(resident, 'notes', Y.encodeStateAsUpdate(committed), undefined),
  ).toBeNull();
  expect(resident.getText('source').toString()).toBe('# Notes\n\nalpha\n');
});

test('a committed revision of a text file builds no fragment', () => {
  const committed = new Y.Doc();
  cleanups.push(() => committed.destroy());
  committed.getText('source').insert(0, 'plain\u0000text\n');
  const resident = new Y.Doc();
  cleanups.push(() => resident.destroy());

  expect(
    applyCommittedPublication(resident, 'notes.txt', Y.encodeStateAsUpdate(committed), undefined),
  ).toBeNull();
  expect(resident.getText('source').toString()).toBe('plain\u0000text\n');
  expect(resident.getXmlFragment('default').length).toBe(0);
});

function stagedOver(resident: Y.Doc, content: string): Uint8Array {
  const fork = new Y.Doc();
  cleanups.push(() => fork.destroy());
  Y.applyUpdate(fork, Y.encodeStateAsUpdate(resident));
  const before = Y.encodeStateVector(fork);
  stageFileContentInto(fork, content);
  return Y.encodeStateAsUpdate(fork, before);
}

function stageSourceEdit(resident: Y.Doc, edit: (source: Y.Text) => void): Uint8Array {
  const draft = new Y.Doc();
  try {
    Y.applyUpdate(draft, Y.encodeStateAsUpdate(resident));
    const before = Y.encodeStateVector(draft);
    edit(draft.getText('source'));
    return Y.encodeStateAsUpdate(draft, before);
  } finally {
    draft.destroy();
  }
}

const UNPAIRED_STAGED_APPLY = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'staged-apply' },
} as const;

const WRITER_ORIGIN = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'agent-write', paired: true },
} as const satisfies PairedWriteOrigin;

test('an exec commit publishes its bytes into an open page byte for byte', () => {
  const resident = residentOf(
    stagedDoc('# Doc\n\nword\tafter a hard tab\n\n leading and trailing spaces   \n'),
    'doc',
  );
  const written = '# Doc\n\nword after a hard tab\n\n leading and trailing spaces   \n';
  const commit = withDerivedFragment(resident, stagedOver(resident, written), undefined);
  const publish = pairedStagedWritePublisher(undefined)(resident, 'doc');
  if (publish === undefined) throw new Error('expected an open bridged page to publish paired');

  publish(commit);

  expect(resident.getText('source').toString()).toBe(written);
  expect(fragmentMarkdown(resident)).toBe(mdManager.serialize(mdManager.parse(written)));
});

describe('Visual editing after an agent replacement', () => {
  test.each([
    { form: 'italic links and table tildes', canonicalLinks: false, canonicalTildes: false },
    { form: 'italic links', canonicalLinks: false, canonicalTildes: true },
    { form: 'table tildes', canonicalLinks: true, canonicalTildes: false },
    { form: 'canonical markup', canonicalLinks: true, canonicalTildes: true },
  ])('keeps untouched Markdown with $form', ({ canonicalLinks, canonicalTildes }) => {
    const firstLink = canonicalLinks
      ? '*[First title](https://example.test/first)*'
      : '[*First title*](https://example.test/first)';
    const lastLink = canonicalLinks
      ? '*[Last title](https://example.test/last)*'
      : '[*Last title*](https://example.test/last)';
    const tilde = canonicalTildes ? '\\~' : '~';
    const seed =
      `# Synthetic report\n\n${firstLink}\n\n` +
      `| Metric | Value |\n| --- | --- |\n| Ratio | ${tilde}4:1 |\n` +
      `| Load | ${tilde}4% CPU, ${tilde}5% RSP |\n\nPlain paragraph.\n\n${lastLink}\n`;
    const documentPath = 'report';
    const agentParagraph = 'Agent revised paragraph.';
    const written = seed.replace('Plain paragraph.', agentParagraph);
    const resident = residentOf(stagedDoc(seed), documentPath);
    const editor = new Y.Doc();
    cleanups.push(() => editor.destroy());
    Y.applyUpdate(editor, Y.encodeStateAsUpdate(resident));

    const commit = withDerivedFragment(resident, stagedOver(resident, written), undefined);
    const publish = pairedStagedWritePublisher(undefined)(resident, documentPath);
    if (publish === undefined) throw new Error('expected an open bridged page to publish paired');
    publish(commit);
    Y.applyUpdate(editor, Y.encodeStateAsUpdate(resident, Y.encodeStateVector(editor)));
    expect(editor.getText('source').toString()).toBe(written);

    const paragraph = xmlTextContaining(editor.getXmlFragment('default'), agentParagraph);
    expect(plainText(paragraph)).toBe(agentParagraph);
    const suffix = ' Viewer edit.';
    paragraph.insert(paragraph.length, suffix);
    Y.applyUpdate(resident, Y.encodeStateAsUpdate(editor, Y.encodeStateVector(resident)), {
      source: 'connection',
      context: { origin: 'peer-update' },
    });

    const source = resident.getText('source').toString();
    const editedParagraph = agentParagraph + suffix;
    expect(source).toContain(editedParagraph);
    expect(source, 'only the edited paragraph should change').toBe(
      written.replace(agentParagraph, editedParagraph),
    );
  });
});

function agentPublishedPage(
  written: string,
  seed = 'Draft.\n',
  prepare?: (seeded: Y.Doc) => void,
  observerOptions: Partial<ObserverOptions> = {},
) {
  const documentPath = 'report';
  const seeded = stagedDoc(seed);
  prepare?.(seeded);
  const resident = residentOf(seeded, documentPath, observerOptions);
  const editor = new Y.Doc();
  cleanups.push(() => editor.destroy());
  Y.applyUpdate(editor, Y.encodeStateAsUpdate(resident));
  const publish = pairedStagedWritePublisher(undefined)(resident, documentPath);
  if (publish === undefined) throw new Error('expected an open bridged page to publish paired');
  publish(withDerivedFragment(resident, stagedOver(resident, written), undefined));
  const settle = (): string => {
    Y.applyUpdate(resident, Y.encodeStateAsUpdate(editor, Y.encodeStateVector(resident)), {
      source: 'connection',
      context: { origin: 'peer-update' },
    });
    Y.applyUpdate(editor, Y.encodeStateAsUpdate(resident, Y.encodeStateVector(editor)));
    return resident.getText('source').toString();
  };
  settle();
  expect(resident.getText('source').toString()).toBe(written);
  return { editor, resident, settle, fragment: editor.getXmlFragment('default') };
}

function appendToParagraph(fragment: Y.XmlFragment, paragraph: string, typed: string): void {
  const text = xmlTextContaining(fragment, paragraph);
  text.insert(text.length, typed);
}

function commentOn(editor: Y.Doc, phrase: string, threadId: string): void {
  const fragment = editor.getXmlFragment('default');
  const current = yXmlFragmentToProseMirrorRootNode(fragment, schema);
  let range: { from: number; to: number } | undefined;
  current.descendants((node, pos) => {
    const at = node.isText ? (node.text ?? '').indexOf(phrase) : -1;
    if (range === undefined && at !== -1) range = { from: pos + at, to: pos + at + phrase.length };
    return range === undefined;
  });
  if (range === undefined) throw new Error(`no text holds ${JSON.stringify(phrase)}`);
  const marked = new Transform(current).addMark(
    range.from,
    range.to,
    schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId }),
  ).doc;
  editor.transact(() => {
    updateYFragment(editor, fragment, marked, { mapping: new Map(), isOMark: new Map() });
  }, 'wysiwyg-keystroke');
}

function pressEnterAfter(editor: Y.Doc, phrase: string): void {
  const fragment = editor.getXmlFragment('default');
  const current = yXmlFragmentToProseMirrorRootNode(fragment, schema);
  let at: number | undefined;
  current.descendants((node, pos) => {
    const found = node.isText ? (node.text ?? '').indexOf(phrase) : -1;
    if (at === undefined && found !== -1) at = pos + found + phrase.length;
    return at === undefined;
  });
  if (at === undefined) throw new Error(`no text holds ${JSON.stringify(phrase)}`);
  const split = new Transform(current).split(at).doc;
  editor.transact(() => {
    updateYFragment(editor, fragment, split, { mapping: new Map(), isOMark: new Map() });
  }, 'wysiwyg-keystroke');
}

describe('later Visual edits after an agent replacement', () => {
  const report =
    '# Synthetic report\n\n[*First title*](https://example.test/first)\n\n' +
    '| Metric | Value |\n| --- | --- |\n| Ratio | ~4:1 |\n| Load | ~4% CPU, ~5% RSP |\n\n' +
    'Agent revised paragraph.\n\n[*Last title*](https://example.test/last)\n';

  test('a deleted paragraph stays deleted after an earlier paragraph edit', () => {
    const page = agentPublishedPage('[*Guide*](guide.md)\n\nPlain paragraph.\n');

    appendToParagraph(page.fragment, 'Plain paragraph.', ' Edited.');
    expect(page.settle()).toBe('[*Guide*](guide.md)\n\nPlain paragraph. Edited.\n');

    page.fragment.delete(0, 1);
    expect(page.settle()).toBe('Plain paragraph. Edited.\n');
    expect(plainTextsContaining(page.resident.getXmlFragment('default'), 'Guide')).toEqual([]);
  });

  test('a second keystroke at the end keeps an untouched CRLF separator', () => {
    const written = 'One\r\n\r\nTwo\n\n[*Guide*](guide.md)\n\nReady.\n';
    const page = agentPublishedPage(written);

    appendToParagraph(page.fragment, 'Ready.', 'x');
    expect(page.settle()).toBe(written.replace('Ready.', 'Ready.x'));

    appendToParagraph(page.fragment, 'Ready.x', 'y');
    expect(page.settle()).toBe(written.replace('Ready.', 'Ready.xy'));
  });

  test('a space typed on its own and a later word keep untouched blocks', () => {
    const page = agentPublishedPage(report);
    const paragraph = 'Agent revised paragraph.';
    const untouched = (source: string) => source.replace(/Agent revised paragraph\.[^\n]*/, '');

    appendToParagraph(page.fragment, paragraph, ' ');
    expect(untouched(page.settle())).toBe(untouched(report));

    appendToParagraph(page.fragment, paragraph, 'Viewer');
    expect(page.settle()).toBe(report.replace(paragraph, `${paragraph} Viewer`));
  });

  test('a comment carried through the agent replacement keeps untouched blocks on a later edit', () => {
    const page = agentPublishedPage(
      report,
      report.replace('Agent revised paragraph.', 'Plain paragraph.'),
      (seeded) => commentOn(seeded, 'First title', 'thread-1'),
    );
    expect(fragmentHasCommentThreadMark(page.resident.getXmlFragment('default'))).toBe(true);

    appendToParagraph(page.fragment, 'Agent revised paragraph.', ' Viewer edit.');
    expect(page.settle()).toBe(
      report.replace('Agent revised paragraph.', 'Agent revised paragraph. Viewer edit.'),
    );
  });

  test('a later edit beside a one-letter emphasized link saves without recording content loss', () => {
    const written = '[*A*](https://example.test/a)\n\nPlain paragraph.\n';
    const page = agentPublishedPage(written);
    const lossesBefore = getMetrics().observerAApplyLoss;

    appendToParagraph(page.fragment, 'Plain paragraph.', ' Edited.');

    expect(page.settle()).toBe(written.replace('Plain paragraph.', 'Plain paragraph. Edited.'));
    expect(getMetrics().observerAApplyLoss).toBe(lossesBefore);
  });

  test('a comment added after a saved paragraph edit changes no saved bytes', () => {
    const page = agentPublishedPage('[*Guide*](guide.md)\n\nPlain paragraph.\n');

    appendToParagraph(page.fragment, 'Plain paragraph.', ' Edited.');
    const saved = page.settle();
    expect(saved).toBe('[*Guide*](guide.md)\n\nPlain paragraph. Edited.\n');

    commentOn(page.editor, 'Edited', 'thread-1');
    expect(page.settle()).toBe(saved);
    expect(fragmentHasCommentThreadMark(page.resident.getXmlFragment('default'))).toBe(true);
  });

  test.each([
    {
      change: 'pressing Enter in the edited paragraph',
      apply: (page: ReturnType<typeof agentPublishedPage>) =>
        pressEnterAfter(page.editor, 'Ready.'),
      expected: '[*Guide*](guide.md)\n\nRemove me.\n\nReady.\n\nx\n',
    },
    {
      change: 'deleting another paragraph',
      apply: (page: ReturnType<typeof agentPublishedPage>) => page.fragment.delete(1, 1),
      expected: '[*Guide*](guide.md)\n\nReady.x\n',
    },
  ])('$change after a saved paragraph edit keeps an untouched link', ({ apply, expected }) => {
    const written = '[*Guide*](guide.md)\n\nRemove me.\n\nReady.\n';
    const page = agentPublishedPage(written);

    appendToParagraph(page.fragment, 'Ready.', 'x');
    expect(page.settle()).toBe(written.replace('Ready.', 'Ready.x'));

    apply(page);
    expect(page.settle()).toBe(expected);
  });

  test('a comment added to an untouched paragraph changes no saved bytes', () => {
    const page = agentPublishedPage(report);

    commentOn(page.editor, 'First title', 'thread-1');
    expect(page.settle()).toBe(report);
  });
});

test.each([
  {
    edit: 'an authored table escape',
    before: '| Metric | Value |\n| --- | --- |\n| Ratio | ~4:1 |',
    after: '| Metric | Value |\n| --- | --- |\n| Ratio | \\~4:1 |',
  },
  {
    edit: 'a retargeted italic link',
    before: '*[Guide](https://example.test/old)*',
    after: '*[Guide](https://example.test/new)*',
  },
])('a Visual replacement saves $edit together with a paragraph edit', ({ before, after }) => {
  const source = `${before}\n\nReady.\n`;
  const resident = residentOf(stagedDoc('Draft.\n'), 'report');
  const publish = pairedStagedWritePublisher(undefined)(resident, 'report');
  if (!publish) throw new Error('expected a paired publisher');
  publish(withDerivedFragment(resident, stagedOver(resident, source), undefined));
  expect(resident.getText('source').toString()).toBe(source);

  const replacement = `${after}\n\nDone.\n`;
  const editor = new Y.Doc();
  cleanups.push(() => editor.destroy());
  Y.applyUpdate(editor, Y.encodeStateAsUpdate(resident));
  Y.applyUpdate(resident, typeInFragment(editor, replacement), {
    source: 'connection',
    context: { origin: 'peer-update' },
  });
  expect(resident.getText('source').toString()).toBe(replacement);
});

test('a staged write to a page with no observers or to a text file is left to the plain apply', () => {
  const unobserved = new Y.Doc();
  cleanups.push(() => unobserved.destroy());
  Y.applyUpdate(unobserved, Y.encodeStateAsUpdate(stagedDoc('# Doc\n')));
  const publisher = pairedStagedWritePublisher(undefined);

  expect(publisher(unobserved, 'doc')).toBeUndefined();
  expect(publisher(residentOf(stagedDoc('plain\n'), 'notes.txt'), 'notes.txt')).toBeUndefined();
});

function writeInShell(resident: Y.Doc, from: string, to: string): void {
  if (!settlePendingFragmentForPublication(resident)) throw new Error('the page is not ready');
  const publish = pairedStagedWritePublisher(undefined)(resident, 'notes', {
    origin: WRITER_ORIGIN,
  });
  if (publish === undefined) throw new Error('expected the settled page to publish paired');
  publish(
    stageSourceEdit(resident, (source) => {
      const at = source.toString().indexOf(from);
      source.delete(at, from.length);
      source.insert(at, to);
    }),
  );
}

test('an agent in the shell can write to an open page with a coloured highlight, again and again', () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('OK_BRIDGE_THROW_ON_VIOLATION', undefined);
  cleanups.push(() => vi.unstubAllEnvs());
  const line = 'Go to the <mark style="background: #fc0">red</mark> door.';
  const page = residentOf(stagedDoc(`${line}\n\nOpen\n`), 'notes');
  const source = page.getText('source');

  writeInShell(page, 'Open', 'Closed');
  writeInShell(page, 'Closed', 'Painted');
  source.insert(source.length, '\nAna was here.\n');
  writeInShell(page, 'Painted', 'Done');

  expect(source.toString()).toBe(`${line}\n\nDone\n\nAna was here.\n`);
  expect(fragmentMarkdown(page)).toBe('Go to the ==red== door.\n\nDone\n\nAna was here.\n');
});

describe('a staged write over a pending keystroke', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('is left to the merge, which keeps the keystroke and the staged bytes', () => {
    const rig = createBridgeRaceRig({ documentPath: 'pending' });
    try {
      rig.editFragment(
        '## Guide\n\n<Tabs>\n\n<Tab>\n\nStep one bod\n\n</Tab>\n\n</Tabs>\n\nTail paragraph.\n',
      );
      rig.settle(1);
      rig.externalYtextEdit('poke', (yt) => yt.insert(yt.length, '\nTrailing note.\n'));
      rig.typeWhileSerializerFails('Step one bod', 'Step one body.');
      expect(rig.ytext.toString()).not.toContain('Step one body.');

      expect(pairedStagedWritePublisher(undefined)(rig.doc, 'pending')).toBeUndefined();

      const fork = new Y.Doc();
      cleanups.push(() => fork.destroy());
      Y.applyUpdate(fork, Y.encodeStateAsUpdate(rig.doc));
      const before = Y.encodeStateVector(fork);
      fork.getText('source').insert(fork.getText('source').length, '\nStaged by exec.\n');
      const staged = Y.encodeStateAsUpdate(fork, before);
      rig.stimulus('staged apply', () => Y.applyUpdate(rig.doc, staged, UNPAIRED_STAGED_APPLY));
      for (let round = 0; round < 20 && rig.ytext.toString() !== rig.serializeFragment(); round++)
        rig.forceARound();

      expect(rig.serializeFragment()).toBe(rig.ytext.toString());
      expect(rig.ytext.toString()).toContain('Step one body.');
      expect(rig.ytext.toString()).toContain('Staged by exec.');
    } finally {
      rig.cleanup();
    }
  });

  test('a shell replacement stays between two pending editor marks through undo', ({
    onTestFinished,
  }) => {
    const rig = createBridgeRaceRig({ documentPath: 'pending' });
    onTestFinished(rig.cleanup);
    const line = 'First draft. Old target. Last draft.';
    const base = `## Guide\n\n<Tabs>\n\n<Tab>\n\n${line}\n\n</Tab>\n\n</Tabs>\n`;
    rig.seedSource(base);
    rig.externalYtextEdit('peer source', (source) => source.insert(source.length, '\nTail.\n'));
    const before = `${base}\nTail.\n`;
    const update = stageSourceEdit(rig.doc, (source) => {
      const offset = before.indexOf('Old target');
      source.delete(offset, 3);
      source.insert(offset, 'New');
    });
    const leaf = Array.from(rig.xmlFragment.createTreeWalker(() => true)).find(
      (node): node is Y.XmlText => node instanceof Y.XmlText && node.toString() === line,
    );
    if (!leaf) throw new Error('missing text inside the step');
    rig.whileSerializerFails('format both ends', () =>
      rig.doc.transact(() => {
        leaf.format(0, 'First draft.'.length, { strong: { marker: '**' } });
        leaf.format(line.indexOf('Last draft.'), 'Last draft.'.length, {
          strong: { marker: '**' },
        });
      }),
    );
    const marked = '**First draft.** Old target. **Last draft.**';
    expect(rig.serializeFragment()).toContain(marked);
    expect(rig.ytext.toString()).toBe(before);
    const undo = new Y.UndoManager(rig.ytext, { trackedOrigins: new Set([WRITER_ORIGIN]) });
    onTestFinished(() => undo.destroy());
    expect(settlePendingFragmentForPublication(rig.doc)).toBe(true);
    const publish = pairedStagedWritePublisher(undefined)(rig.doc, 'pending', {
      origin: WRITER_ORIGIN,
    });
    if (!publish) throw new Error('expected the settled page to publish paired');
    publish(update);
    expect(rig.ytext.toString()).toContain('**First draft.** New target. **Last draft.**');
    expect(rig.ytext.toString()).toBe(before.replace(line, marked.replace('Old', 'New')));
    expect(undo.undo()).not.toBeNull();
    expect(rig.ytext.toString()).toBe(before.replace(line, marked));
  });

  test('a word typed before a shell write leaves the rest of a file with Windows line ends as it was written', ({
    onTestFinished,
  }) => {
    const rig = createBridgeRaceRig({ documentPath: 'pending' });
    onTestFinished(rig.cleanup);
    const inWindows = (text: string) => text.replaceAll('\n', '\r\n');
    const base = inWindows(
      'Sail out\nthen back.\n\nCosts ~5 a day.\n\n<Tabs>\n\n<Tab>\n\nSay this\n\n</Tab>\n\n</Tabs>\n',
    );
    rig.seedSource(base);
    const tail = inWindows('\nTail.\n');
    rig.externalYtextEdit('recent source write', (source) => source.insert(source.length, tail));
    const before = base + tail;
    rig.typeWhileSerializerFails('Say this', 'Say that');
    expect(rig.ytext.toString()).toBe(before);

    expect(settlePendingFragmentForPublication(rig.doc)).toBe(true);

    expect(rig.ytext.toString()).toBe(before.replace('Say this', 'Say that'));
  });

  test.each([
    ['and the page is edited once more', true],
    ['and that is the last edit', false],
  ])(
    'words that Markdown adds to a line just changed on the page stay when an agent writes in the shell, %s',
    (_, editsPageAgain) => {
      const rig = createBridgeRaceRig({ documentPath: 'pending' });
      cleanups.push(rig.cleanup);
      const soon = { advanceFreshness: false };
      const typeAtEndOf = (index: number, words: string) =>
        rig.stimulus(
          'page',
          () => {
            const text = (rig.xmlFragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
            text.insert(text.length, words);
          },
          soon,
        );
      rig.seedSource('Shared line\n\nLast\n');
      rig.externalYtextEdit('markdown', (source) => source.insert(source.length, '\nTail.\n'));
      typeAtEndOf(0, ' page');
      rig.externalYtextEdit(
        'same line',
        (source) => source.insert('Shared'.length, ' Markdown'),
        soon,
      );
      if (editsPageAgain) typeAtEndOf(1, ' words');
      const staged = stageSourceEdit(rig.doc, (source) =>
        source.insert(source.length, '\nShell.\n'),
      );

      expect(settlePendingFragmentForPublication(rig.doc)).toBe(true);
      const publish = pairedStagedWritePublisher(undefined)(rig.doc, 'pending', {
        origin: WRITER_ORIGIN,
      });
      if (!publish) throw new Error('expected the settled page to publish paired');
      publish(staged);

      const last = editsPageAgain ? 'Last words' : 'Last';
      const both = `Shared Markdown line page\n\n${last}\n\nTail.\n\nShell.\n`;
      expect(rig.ytext.toString()).toBe(both);
      expect(rig.serializeFragment()).toBe(both);
    },
  );

  test.each([
    ['with Windows line ends', 'Shared line\r\n\r\nLast\r\n'],
    ['that begins with empty lines', '\n\nShared line\n\nLast\n'],
  ])(
    'words that Markdown adds to a line stay when an agent writes in the shell to a page %s that gained a paragraph',
    (_, written) => {
      const rig = createBridgeRaceRig({ documentPath: 'pending' });
      cleanups.push(rig.cleanup);
      const soon = { advanceFreshness: false };
      rig.seedSource(written);
      const shared = rig.xmlFragment.length - 2;
      rig.externalYtextEdit('markdown', (source) => source.insert(source.length, '\nTail.\n'));
      rig.stimulus(
        'page',
        () => {
          const text = (rig.xmlFragment.get(shared) as Y.XmlElement).get(0) as Y.XmlText;
          text.insert(text.length, ' page');
        },
        soon,
      );
      rig.externalYtextEdit(
        'same line',
        (source) => source.insert(source.toString().indexOf(' line'), ' Markdown'),
        soon,
      );
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText('New.')]);
      rig.stimulus('page', () => rig.xmlFragment.insert(0, [paragraph]), soon);

      expect(settlePendingFragmentForPublication(rig.doc)).toBe(true);

      for (const words of ['New.', 'Shared Markdown line page']) {
        expect(rig.serializeFragment()).toContain(words);
        expect(rig.ytext.toString()).toContain(words);
      }
    },
  );

  test.each<[string, (doc: Y.Doc) => boolean | undefined, (boolean | undefined)[]]>([
    ['a write in the shell', settlePendingFragmentForPublication, [false, true]],
    [
      "an agent's append",
      (doc) => {
        getPreDrainController(doc)?.preDrain({ kind: 'agent-write', writeKind: 'append' });
        return undefined;
      },
      [undefined, undefined],
    ],
  ])(
    'a page that fails to follow its Markdown before %s takes no word from it, and follows before the next one',
    (_way, isReadyFor, [whileFailing, afterwards]) => {
      const rig = createBridgeRaceRig({ documentPath: 'pending' });
      cleanups.push(rig.cleanup);
      rig.seedSource('$$\nx^2\n$$\n\nShared line\n');
      const changeBoth = () => {
        rig.ytext.insert(rig.ytext.toString().indexOf(' line'), ' Markdown');
        const text = (rig.xmlFragment.get(1) as Y.XmlElement).get(0) as Y.XmlText;
        text.insert(text.length, ' page');
      };
      rig.stimulus('one update', () => rig.doc.transact(changeBoth), { advanceFreshness: false });
      const both = '$$\nx^2\n$$\n\nShared Markdown line page\n';
      expect(rig.ytext.toString()).toBe(both);
      expect(rig.serializeFragment()).not.toBe(both);

      const failing = vi.spyOn(rig.mdManager, 'parseWithFallback').mockImplementation(() => {
        throw new Error('The reader failed.');
      });
      expect(isReadyFor(rig.doc)).toBe(whileFailing);
      failing.mockRestore();
      expect(rig.ytext.toString()).toBe(both);
      expect(rig.serializeFragment()).not.toBe(both);

      expect(isReadyFor(rig.doc)).toBe(afterwards);
      expect(rig.serializeFragment()).toBe(both);
      expect(rig.ytext.toString()).toBe(both);
    },
  );

  test.each([
    ['a callout', '<Callout>\n\nNote.\n\n</Callout>'],
    ['a formula', '$$\nx^2\n$$'],
    ['a picture', '![Map](map.png)'],
  ])(
    'all that Markdown gained since one update changed it and the page stays when an agent writes in the shell, beside %s',
    (_, component) => {
      const rig = createBridgeRaceRig({ documentPath: 'pending' });
      cleanups.push(rig.cleanup);
      const soon = { advanceFreshness: false };
      const addInMarkdown = (words: string) =>
        rig.ytext.insert(rig.ytext.toString().indexOf(' line'), words);
      rig.seedSource(`${component}\n\nShared line\n`);
      const changeBoth = () => {
        addInMarkdown(' Markdown');
        const text = (rig.xmlFragment.get(1) as Y.XmlElement).get(0) as Y.XmlText;
        text.insert(text.length, ' page');
      };
      rig.stimulus('one update', () => rig.doc.transact(changeBoth), soon);
      rig.externalYtextEdit('markdown', () => addInMarkdown(' later'), soon);
      const staged = stageSourceEdit(rig.doc, (source) =>
        source.insert(source.length, '\nShell.\n'),
      );

      expect(settlePendingFragmentForPublication(rig.doc)).toBe(true);
      pairedStagedWritePublisher(undefined)(rig.doc, 'pending', { origin: WRITER_ORIGIN })?.(
        staged,
      );

      const both = `${component}\n\nShared Markdown later line page\n\nShell.\n`;
      expect(rig.ytext.toString()).toBe(both);
      expect(rig.serializeFragment()).toBe(both);
    },
  );

  describe('words that stand only on the page stay there when an agent writes in the shell', () => {
    const soon = { advanceFreshness: false };
    const typeAfter = (rig: BridgeRaceRig, index: number, line: string, words: string) => {
      const text = (rig.xmlFragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(text.toString().indexOf(line) + line.length, words);
    };
    const failOnce = (rig: BridgeRaceRig, edit: () => void) => {
      const failing = vi.spyOn(rig.mdManager, 'serialize').mockImplementationOnce(() => {
        throw new Error('The serializer failed once.');
      });
      rig.stimulus('page', edit, soon);
      failing.mockRestore();
    };

    test('because Markdown replaced their line and a later page edit was saved', () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('OK_RETHROW_BRIDGE_LOSS', undefined);
      const rig = createBridgeRaceRig({ documentPath: 'pending' });
      cleanups.push(rig.cleanup, () => vi.unstubAllEnvs());
      rig.seedSource('Old\n\nLast\n');
      rig.externalYtextEdit('markdown', (source) => source.insert('Old'.length, ' line'));
      rig.stimulus('page', () => typeAfter(rig, 0, 'Old line', ' here'), soon);
      rig.externalYtextEdit(
        'replace the line',
        (source) => {
          source.delete(0, 'Old line here'.length);
          source.insert(0, 'Changed');
        },
        soon,
      );
      rig.stimulus('page', () => typeAfter(rig, 0, 'Old line', ' moss'), soon);
      rig.stimulus('page', () => typeAfter(rig, 1, 'Last', ' words'), soon);
      expect(rig.ytext.toString()).toBe('Changed\n\nLast words\n');

      settlePendingFragmentForPublication(rig.doc);

      expect(rig.serializeFragment()).toBe('Old line moss here\n\nLast words\n');

      rig.externalYtextEdit('markdown', (source) => source.insert('Old line'.length, ' green'));
      rig.stimulus('page', () => typeAfter(rig, 0, 'here', ' too'), soon);
      rig.externalYtextEdit('markdown', (source) => source.insert('Old'.length, ' long'), soon);
      settlePendingFragmentForPublication(rig.doc);

      const both = 'Old long line green moss here too\n\nLast words\n';
      expect(rig.ytext.toString()).toBe(both);
      expect(rig.serializeFragment()).toBe(both);
    });

    test.each([
      ['a word', 'We ship the plan', [' ship', ''], 'We send the plan yes'],
      ['a new heading', 'We ship the plan', ['We ship', 'So We ship'], '## We ship the plan yes'],
      ['new bold', 'Call the bank now', ['bank', 'bank right'], 'Call the **bank** now yes'],
    ] as const)(
      'because a merge damaged %s beside words that Markdown changed',
      (_what, line, [from, to], page) => {
        const rig = createBridgeRaceRig({ documentPath: 'pending' });
        cleanups.push(rig.cleanup);
        rig.seedSource(`${line}\n`);
        rig.externalYtextEdit('markdown', (source) => source.insert(source.length, '\nTail\n'));
        rig.editFragment(`${line} yes\n\nTail\n`, soon);
        rig.externalYtextEdit(
          'markdown',
          (source) => {
            const at = source.toString().indexOf(from);
            source.delete(at, from.length);
            source.insert(at, to);
          },
          soon,
        );
        const doubtsBefore = getMetrics().observerAMergesInDoubt;
        rig.editFragment(`${page}\n\nTail\n`, soon);
        expect(getMetrics().observerAMergesInDoubt).toBe(doubtsBefore + 1);

        settlePendingFragmentForPublication(rig.doc);

        expect(rig.serializeFragment()).toBe(`${page}\n\nTail\n`);
      },
    );

    test.each([
      ['once', failOnce],
      ['twice', (rig: BridgeRaceRig, edit: () => void) => rig.whileSerializerFails('page', edit)],
    ])('because saving them failed %s', (_, fail) => {
      const rig = createBridgeRaceRig({ documentPath: 'pending' });
      cleanups.push(rig.cleanup);
      rig.seedSource('Shared line\n\nLast\n');
      rig.externalYtextEdit('markdown', (source) => source.insert(source.length, '\nTail.\n'));
      fail(rig, () => typeAfter(rig, 0, 'Shared line', ' moss'));
      rig.externalYtextEdit(
        'markdown',
        (source) => source.insert(source.length, '\nMore.\n'),
        soon,
      );
      expect(rig.ytext.toString()).toBe('Shared line\n\nLast\n\nTail.\n\nMore.\n');

      settlePendingFragmentForPublication(rig.doc);

      expect(rig.serializeFragment()).toContain('Shared line moss');
    });
  });

  test('letters in a coloured highlight that could not be saved are saved before an agent writes in the shell', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('OK_BRIDGE_THROW_ON_VIOLATION', undefined);
    const rig = createBridgeRaceRig({ documentPath: 'pending' });
    cleanups.push(rig.cleanup, () => vi.unstubAllEnvs());
    const line = 'Go to the <mark style="background: #fc0">red</mark> door.';
    rig.seedSource(`${line}\n\nOpen\n`);
    rig.whileSerializerFails('page', () => {
      const text = xmlTextContaining(rig.xmlFragment, 'red');
      text.insert(plainText(text).indexOf('red') + 'red'.length, 'dish');
    });
    expect(rig.ytext.toString()).toBe(`${line}\n\nOpen\n`);

    writeInShell(rig.doc, 'Open', 'Closed');

    expect(rig.ytext.toString()).toBe(`${line.replace('red<', 'reddish<')}\n\nClosed\n`);
    expect(rig.serializeFragment()).toBe('Go to the ==reddish== door.\n\nClosed\n');
  });

  test('a saved trailing space on a paragraph leaves the page ready for a shell write', ({
    onTestFinished,
  }) => {
    const rig = createBridgeRaceRig({ documentPath: 'pending' });
    onTestFinished(rig.cleanup);
    rig.seedSource('First paragraph.\n\nSecond paragraph.\n');
    rig.externalYtextEdit('trailing space', (source) =>
      source.insert('First paragraph.'.length, ' '),
    );
    const spaced = 'First paragraph. \n\nSecond paragraph.\n';
    expect(rig.ytext.toString()).toBe(spaced);
    expect(settlePendingFragmentForPublication(rig.doc)).toBe(true);
    expect(rig.ytext.toString()).toBe(spaced);
  });

  test('two serialization failures refuse paired publication and leave the editor input available to retry', ({
    onTestFinished,
  }) => {
    const manager = new MarkdownManager({
      extensions: sharedExtensions,
      deriveStructuralFreshness: true,
    });
    const rig = createBridgeRaceRig({
      documentPath: 'pending',
      setupOverrides: { mdManager: manager },
    });
    onTestFinished(rig.cleanup);
    const base = '# Notes\n\n<Tabs>\n\n<Tab>\n\nDraft\n\n</Tab>\n\n</Tabs>\n';
    rig.seedSource(base);
    rig.externalYtextEdit('recent source write', (source) =>
      source.insert(source.length, '\nTail.\n'),
    );
    const before = `${base}\nTail.\n`;
    rig.typeWhileSerializerFails('Draft', 'Draft typed.');
    expect(rig.ytext.toString()).toBe(before);
    expect(rig.xmlFragment.toString()).toContain('Draft typed.');
    expect(rig.serializeFragment()).toContain('Draft typed.');
    const staged = stageSourceEdit(rig.doc, (source) => source.insert(source.length, '\nShell.\n'));
    const publisher = pairedStagedWritePublisher(undefined);

    const failures = [
      new Error('initial serializer failure'),
      new Error('recovery serializer failure'),
    ];
    const observed: Error[] = [];
    const original = manager.serialize.bind(manager);
    const serialize = vi.spyOn(manager, 'serialize').mockImplementation((...args) => {
      const next = failures[observed.length];
      if (next === undefined) return original(...args);
      observed.push(next);
      throw next;
    });
    onTestFinished(() => serialize.mockRestore());

    const settled = settlePendingFragmentForPublication(rig.doc);
    expect(observed).toEqual(failures);
    expect(publisher(rig.doc, 'pending', { origin: WRITER_ORIGIN })).toBeUndefined();
    expect(settled).toBe(false);
    expect(rig.ytext.toString()).toBe(before);
    expect(rig.xmlFragment.toString()).toContain('Draft typed.');
    serialize.mockRestore();

    expect(settlePendingFragmentForPublication(rig.doc)).toBe(true);
    expect(rig.ytext.toString()).toBe(before.replace('Draft', 'Draft typed.'));
    const publish = publisher(rig.doc, 'pending', { origin: WRITER_ORIGIN });
    if (publish === undefined) throw new Error('expected the settled document to publish paired');
    publish(staged);
    expect(rig.ytext.toString()).toBe(`${before.replace('Draft', 'Draft typed.')}\nShell.\n`);
    expect(rig.xmlFragment.toString()).toContain('Draft typed.');
  });

  test('a pending reorder with the same lines prevents paired replay until it reaches source', ({
    onTestFinished,
  }) => {
    const rig = createBridgeRaceRig({ documentPath: 'pending' });
    onTestFinished(rig.cleanup);
    const base = '# Notes\n\n<Tabs>\n\n<Tab>\n\nFirst.\n\nSecond.\n\n</Tab>\n\n</Tabs>\n';
    rig.seedSource(base);
    rig.externalYtextEdit('recent source write', (source) =>
      source.insert(source.length, '\nTail.\n'),
    );
    const before = `${base}\nTail.\n`;
    const staged = stageSourceEdit(rig.doc, (source) => {
      const offset = before.indexOf('Tail.');
      source.delete(offset, 'Tail.'.length);
      source.insert(offset, 'Shell.');
    });
    const leaves = Array.from(
      rig.xmlFragment.createTreeWalker((node) => node instanceof Y.XmlText),
    );
    rig.whileSerializerFails('editor reorder', () =>
      rig.doc.transact(() => {
        for (const [from, to] of [
          ['First.', 'Second.'],
          ['Second.', 'First.'],
        ] as const) {
          const leaf = leaves.find((node) => node.toString() === from);
          if (!(leaf instanceof Y.XmlText)) throw new Error(`missing editor text: ${from}`);
          leaf.delete(0, leaf.length);
          leaf.insert(0, to);
          leaves.splice(leaves.indexOf(leaf), 1);
        }
      }),
    );
    expect(rig.ytext.toString()).toBe(before);
    expect(rig.xmlFragment.toString()).toMatch(/Second\.[\s\S]*First\./);
    const publisher = pairedStagedWritePublisher(undefined);
    expect(publisher(rig.doc, 'pending', { origin: WRITER_ORIGIN })).toBeUndefined();

    expect(settlePendingFragmentForPublication(rig.doc)).toBe(true);
    const publish = publisher(rig.doc, 'pending', { origin: WRITER_ORIGIN });
    if (publish === undefined) throw new Error('expected the settled document to publish paired');
    publish(staged);
    expect(rig.ytext.toString()).toBe(
      before.replace('First.\n\nSecond.', 'Second.\n\nFirst.').replace('Tail.', 'Shell.'),
    );
  });
});
