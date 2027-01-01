import {
  MarkdownManager,
  type SerializeCallOptions,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { getSchema, type JSONContent } from '@tiptap/core';
import { splitBlock } from '@tiptap/pm/commands';
import type { Node as PMNode } from '@tiptap/pm/model';
import { liftListItem, sinkListItem, splitListItem } from '@tiptap/pm/schema-list';
import { type Command, EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { FILE_WATCHER_ORIGIN } from './external-change.ts';
import { plainText, xmlTextContaining } from './fragment-text.test-helper.ts';
import { getLogger } from './logger.ts';
import type { LossCaptureEventInput } from './loss-capture-model.ts';
import { computeMapDrivenBodySplice } from './map-driven-splice.ts';
import { getMetrics } from './metrics.ts';
import { createOffsetlessLeadManager } from './offsetless-lead.test-helper.ts';
import { createCountingManager } from './parse-counting.test-helper.ts';
import {
  __resetMapDrivenParseErrorWarnForTests,
  __resetMemoComposeFailureWarnForTests,
  OBSERVER_SYNC_ORIGIN,
  setupServerObservers,
} from './server-observers.ts';
import { stageFileContent } from './staged-file-content.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

const offsetlessLeadManager = createOffsetlessLeadManager();

function createTestDoc() {
  const doc = new Y.Doc();
  const xmlFragment = doc.getXmlFragment('default');
  const ytext = doc.getText('source');
  return { doc, xmlFragment, ytext };
}

function populateFragment(doc: Y.Doc, xmlFragment: Y.XmlFragment, md: string): void {
  const json = mdManager.parse(md);
  const pmNode = schema.nodeFromJSON(json);
  const meta = { mapping: new Map(), isOMark: new Map() };
  updateYFragment(doc, xmlFragment, pmNode, meta);
}

function caretAtEndOf(page: PMNode, text: string): TextSelection {
  let end: number | undefined;
  page.child(1).descendants((node, pos) => {
    if (node.isTextblock && node.textContent === text) {
      end ??= page.child(0).nodeSize + 1 + pos + 1 + node.content.size;
    }
  });
  if (end === undefined) throw new Error(`No item reads "${text}"`);
  return TextSelection.create(page, end);
}

function endOfText(page: PMNode, start: string): TextSelection {
  let end = -1;
  page.descendants((node, pos) => {
    if (node.text?.startsWith(start)) end = pos + node.nodeSize;
  });
  return TextSelection.create(page, end);
}

function parsedOutline(node: JSONContent, depth = 0): string[] {
  const words = (node.content ?? []).flatMap((child) => child.text ?? []).join('');
  const inner = node.type === 'listItem' ? depth + 1 : depth;
  return [
    ...(node.type === 'paragraph' ? [`${depth} ${words}`] : []),
    ...(node.content ?? []).flatMap((child) => parsedOutline(child, inner)),
  ];
}

function enterAndType(text: string, itemAttrs?: Record<string, unknown>): Command {
  return (state, dispatch) =>
    splitListItem(schema.nodes.listItem, itemAttrs)(state, (tr) => dispatch?.(tr.insertText(text)));
}

const tickItsTask: Command = ({ selection: { $from }, tr }, dispatch) => {
  dispatch?.(tr.setNodeAttribute($from.before(-1), 'checked', true));
  return true;
};

const typingWith =
  (command: Command, text: string): Command =>
  (state, dispatch) =>
    command(state, (tr) => dispatch?.(tr.insertText(text)));

const boldItsLine: Command = ({ selection: { $from }, tr }, dispatch) => {
  dispatch?.(tr.addMark($from.start(), $from.end(), schema.marks.strong.create()));
  return true;
};

const deleteItsParagraph: Command = ({ selection: { $from }, tr }, dispatch) => {
  dispatch?.(tr.delete($from.before(), $from.after()));
  return true;
};

const deleteItsItem: Command = ({ selection: { $from }, tr }, dispatch) => {
  dispatch?.(tr.delete($from.before(-1), $from.after(-1)));
  return true;
};

const putCodeBelow: Command = ({ selection: { $from }, tr }, dispatch) => {
  const code = schema.nodes.codeBlock.create({ language: 'js' }, schema.text('x = 1'));
  dispatch?.(tr.insert($from.after(), code));
  return true;
};

const deleteItsWords: Command = ({ selection: { $from }, tr }, dispatch) => {
  dispatch?.(tr.delete($from.start(), $from.end()));
  return true;
};

const addParagraphAbove =
  (words: string): Command =>
  ({ selection: { $from }, tr }, dispatch) => {
    dispatch?.(tr.insert($from.before(), schema.nodes.paragraph.create(null, schema.text(words))));
    return true;
  };

const joinItemBackward: Command = ({ selection: { $from }, tr }, dispatch) => {
  dispatch?.(tr.join($from.before(-1), 2));
  return true;
};

const removeItemAbove: Command = ({ selection: { $from }, tr }, dispatch) => {
  const start = $from.before(-1);
  dispatch?.(tr.delete(start - ($from.doc.resolve(start).nodeBefore?.nodeSize ?? 0), start));
  return true;
};

const numberItsList: Command = ({ selection: { $from }, tr }, dispatch) => {
  dispatch?.(tr.setNodeAttribute($from.before(-2), 'ordered', true));
  return true;
};

const tickEveryTask: Command = (state, dispatch) => {
  const { tr } = state;
  state.doc.descendants((node, pos) => {
    if (node.attrs.checked === false) tr.setNodeAttribute(pos, 'checked', true);
  });
  dispatch?.(tr);
  return tr.docChanged;
};

const inItsCallout =
  (command: Command): Command =>
  (state, dispatch) =>
    command(state, (tr) => {
      dispatch?.(tr.setNodeAttribute(state.doc.child(0).nodeSize, 'sourceDirty', true));
    });

interface CapturedDelta {
  readonly origin: unknown;
  readonly ops: ReadonlyArray<{ retain?: number; insert?: string | unknown[]; delete?: number }>;
}

function captureYTextDeltas(ytext: Y.Text): CapturedDelta[] {
  const captured: CapturedDelta[] = [];
  const handler = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
    captured.push({ origin: transaction.origin, ops: event.changes.delta });
  };
  ytext.observe(handler);
  return captured;
}

describe('map-driven Observer A — default Path A behavior', () => {
  test('a one-block edit reports block memo reuse in the metrics', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    const raw = 'Alpha.\n\nBeta.\n\nGamma.\n\nDelta.\n';
    populateFragment(doc, xmlFragment, raw);
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
    populateFragment(doc, xmlFragment, raw.replace('Alpha.', 'Alpha edited.'));

    const before = getMetrics();
    populateFragment(
      doc,
      xmlFragment,
      raw.replace('Alpha.', 'Alpha edited.').replace('Gamma.', 'Gamma edited.'),
    );
    const after = getMetrics();

    expect(ytext.toString()).toContain('Gamma edited.');
    expect(
      (after.serializeBlockMemoOutcomes.reused ?? 0) -
        (before.serializeBlockMemoOutcomes.reused ?? 0),
    ).toBe(1);
    expect(after.serializeBlockMemoBlocksReused - before.serializeBlockMemoBlocksReused).toBe(3);
    expect(after.serializeBlockMemoBlocksConverted - before.serializeBlockMemoBlocksConverted).toBe(
      1,
    );

    cleanup();
  });

  test('(a) single-block edit writes only inside the edited block', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, '# Heading\n\nFirst paragraph.\n\nSecond paragraph.\n');
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });

    const before = ytext.toString();
    const deltas = captureYTextDeltas(ytext);

    populateFragment(
      doc,
      xmlFragment,
      '# Heading\n\nFirst paragraph EDITED.\n\nSecond paragraph.\n',
    );

    const observerWrites = deltas.filter((d) => d.origin === OBSERVER_SYNC_ORIGIN);
    expect(observerWrites.length).toBeGreaterThanOrEqual(1);
    const mapDrivenWrite = observerWrites[observerWrites.length - 1];

    expect(mapDrivenWrite.ops).toEqual([
      { retain: before.indexOf('First paragraph') + 'First paragraph'.length },
      { insert: ' EDITED' },
    ]);

    cleanup();
  });

  test('(b) untouched bytes outside the splice are byte-identical pre→post (AC1)', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, '# Heading\n\nFirst.\n\nUntouched bytes here.\n');
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });

    const before = ytext.toString();
    const untouchedSnippet = 'Untouched bytes here.';
    const untouchedStartBefore = before.indexOf(untouchedSnippet);
    expect(untouchedStartBefore).toBeGreaterThanOrEqual(0);
    const tailBefore = before.slice(untouchedStartBefore);

    populateFragment(doc, xmlFragment, '# Heading\n\nEDITED first.\n\nUntouched bytes here.\n');

    const after = ytext.toString();
    const untouchedStartAfter = after.indexOf(untouchedSnippet);
    expect(untouchedStartAfter).toBeGreaterThanOrEqual(0);
    expect(after.slice(untouchedStartAfter)).toBe(tailBefore);

    cleanup();
  });

  test('(c) contiguous multi-block edit produces splice union covering both edited blocks', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, 'first.\n\nsecond.\n\nthird.\n');
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });

    const before = ytext.toString();
    const deltas = captureYTextDeltas(ytext);

    populateFragment(doc, xmlFragment, 'first EDITED.\n\nsecond EDITED.\n\nthird.\n');

    const observerWrites = deltas.filter((d) => d.origin === OBSERVER_SYNC_ORIGIN);
    const mapDrivenWrite = observerWrites[observerWrites.length - 1];

    const leadingRetain = mapDrivenWrite.ops[0]?.retain ?? 0;
    let cursorAfterDeletes = leadingRetain;
    for (const op of mapDrivenWrite.ops.slice(1)) {
      if (op.delete !== undefined) cursorAfterDeletes += op.delete;
    }
    const thirdStart = before.indexOf('third.');
    expect(cursorAfterDeletes).toBeLessThanOrEqual(thirdStart);

    const after = ytext.toString();
    expect(after).toContain('first EDITED.');
    expect(after).toContain('second EDITED.');
    expect(after.slice(after.indexOf('third.'))).toBe(before.slice(thirdStart));

    cleanup();
  });

  test('(d) synthetic-doc name short-circuits to fallback path (no map-driven splice attempted)', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, 'A.\n\nB.\n');
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager,
      schema,
      documentPath: '__system__',
    });

    populateFragment(doc, xmlFragment, 'A EDITED.\n\nB.\n');

    expect(ytext.toString()).toContain('A EDITED.');
    expect(ytext.toString()).toContain('B.');

    cleanup();
  });

  test('(e) edit in paragraph containing ==highlight== degrades to block granularity (documented sub-block limitation)', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, 'Para with ==highlight== inside.\n\nUntouched after.\n');
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });

    const before = ytext.toString();
    const untouchedSnippet = 'Untouched after.';
    const tailBefore = before.slice(before.indexOf(untouchedSnippet));

    populateFragment(
      doc,
      xmlFragment,
      'Para with ==highlight== inside EDITED.\n\nUntouched after.\n',
    );

    const after = ytext.toString();
    const untouchedStartAfter = after.indexOf(untouchedSnippet);
    expect(untouchedStartAfter).toBeGreaterThanOrEqual(0);
    expect(after.slice(untouchedStartAfter)).toBe(tailBefore);

    cleanup();
  });

  test('(f) map-driven splice is the default — active with no env configuration', () => {
    expect(process.env.OK_MAP_DRIVEN_OBSERVER_A).toBeUndefined();

    const raw = '# Notes\n\n| a | b |\n| - | - |\n| 1 | 2\n';
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
    doc.transact(() => {
      composeAndWriteRawBody(doc, raw, 'agent');
    }, AGENT_WRITE_ORIGIN);
    expect(ytext.toString()).toBe(raw);

    populateFragment(doc, xmlFragment, raw.replace('# Notes', '# Notes EDITED'));

    expect(ytext.toString()).toContain('# Notes EDITED');
    expect(ytext.toString()).toContain('| 1 | 2\n');

    cleanup();
  });

  test('(g) fallback: an offset-less block falls back to applyIncrementalDiff and still converges', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, 'Note.\n\nOriginal.\n');
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: offsetlessLeadManager,
      schema,
    });

    const before = getMetrics();
    populateFragment(doc, xmlFragment, 'Note.\n\nOriginal.\n\nAdded.\n');
    const after = getMetrics();

    expect(
      (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
        (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
    ).toBe(1);
    expect(ytext.toString()).toContain('Original.');
    expect(ytext.toString()).toContain('Added.');

    cleanup();
  });

  describe('dash-count tripwire — concurrent source-form table edits are detected + spliced, never silently dropped', () => {
    const narrowDashBody = 'before\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nafter\n';
    const wideDashBody = 'before\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nafter\n';

    test('computeMapDrivenBodySplice detects a dash-count-only change and emits the splice', () => {
      const splice = computeMapDrivenBodySplice(
        narrowDashBody,
        mdManager.parse(wideDashBody),
        mdManager,
      );

      expect(splice).not.toBeNull();
      if (!splice) throw new Error('unreachable');
      const applied =
        narrowDashBody.slice(0, splice.spliceStart) +
        splice.newSlice +
        narrowDashBody.slice(splice.spliceEnd);
      expect(applied).toBe(wideDashBody);
    });

    test('Observer A applies a dash-count-only fragment change to Y.Text (detected + spliced, blocks outside untouched)', () => {
      const { doc, xmlFragment, ytext } = createTestDoc();
      populateFragment(doc, xmlFragment, narrowDashBody);
      const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
      expect(ytext.toString()).toBe(narrowDashBody);

      populateFragment(doc, xmlFragment, wideDashBody);

      expect(ytext.toString()).toBe(wideDashBody);

      cleanup();
    });
  });

  describe('splice-path observability — applied vs fallback(reason) counters', () => {
    function fallbackTotal(m: ReturnType<typeof getMetrics>): number {
      return Object.values(m.mapDrivenSpliceFallback).reduce((a, b) => a + (b ?? 0), 0);
    }

    test('a successful map-driven splice increments mapDrivenSpliceApplied (no fallback)', () => {
      const raw = '# Heading\n\nFirst.\n\nSecond.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);
      expect(ytext.toString()).toBe(raw);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED.'));
      const after = getMetrics();

      expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(1);
      expect(fallbackTotal(after) - fallbackTotal(before)).toBe(0);

      cleanup();
    });

    test('a synthetic-doc drain increments fallback reason synthetic-doc, not applied', () => {
      const raw = 'A.\n\nB.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const cleanup = setupServerObservers({
        doc,
        xmlFragment,
        ytext,
        mdManager,
        schema,
        documentPath: '__system__',
      });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, 'A EDITED.\n\nB.\n');
      const after = getMetrics();

      expect(
        (after.mapDrivenSpliceFallback['synthetic-doc'] ?? 0) -
          (before.mapDrivenSpliceFallback['synthetic-doc'] ?? 0),
      ).toBe(1);
      expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(0);

      cleanup();
    });

    test('an offset-less block drain increments fallback reason missing-position', () => {
      const raw = 'Note.\n\nOriginal.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const cleanup = setupServerObservers({
        doc,
        xmlFragment,
        ytext,
        mdManager: offsetlessLeadManager,
        schema,
      });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, 'Note.\n\nOriginal.\n\nAdded.\n');
      const after = getMetrics();

      expect(
        (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
          (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
      ).toBe(1);
      expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(0);

      cleanup();
    });

    test('a parse/serialize throw inside the splice reports parse-error instead of vanishing', () => {
      const throwingManager = {
        parseToEditorMdast: () => {
          throw new Error('synthetic parser regression');
        },
        serialize: () => '',
      } as unknown as MarkdownManager;
      const reasons: string[] = [];

      const splice = computeMapDrivenBodySplice('A.\n', mdManager.parse('A.\n'), throwingManager, {
        onFallback: (reason) => {
          reasons.push(reason);
        },
      });

      expect(splice).toBeNull();
      expect(reasons).toEqual(['parse-error']);
    });

    test('an added item goes in as the server prints it when the list with the margins of the file does not parse', () => {
      const raw = '- a\n\t- b\n';
      const unreadable = '- a\n\t- b\n\t- c\n';
      const manager = new Proxy(mdManager, {
        get(target, prop) {
          if (prop === 'parseToEditorMdast') {
            return (markdown: string) => {
              if (markdown === unreadable) throw new Error('synthetic parser regression');
              return target.parseToEditorMdast(markdown);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const reasons: string[] = [];

      const splice = computeMapDrivenBodySplice(
        raw,
        mdManager.parse('- a\n  - b\n  - c\n'),
        manager,
        {
          onFallback: (reason) => {
            reasons.push(reason);
          },
        },
      );

      expect(splice).not.toBeNull();
      if (!splice) return;
      expect(raw.slice(0, splice.spliceStart) + splice.newSlice + raw.slice(splice.spliceEnd)).toBe(
        '- a\n\t- b\n  - c\n',
      );
      expect(reasons).toEqual(['parse-error']);
    });

    test('a sustained parse-error fallback warns once with the error message, then stays counter-only', () => {
      const raw = '# Heading\n\nFirst.\n\nSecond.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const throwingManager = new Proxy(mdManager, {
        get(target, prop) {
          if (prop === 'parseToEditorMdast') {
            return () => {
              throw new Error('synthetic parser regression');
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      __resetMapDrivenParseErrorWarnForTests();
      const warnSpy = vi.spyOn(getLogger('server-observers'), 'warn');
      const cleanup = setupServerObservers({
        doc,
        xmlFragment,
        ytext,
        mdManager: throwingManager,
        schema,
      });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED.'));
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED TWICE.'));
      const after = getMetrics();

      expect(ytext.toString()).toContain('First EDITED TWICE.');
      expect(
        (after.mapDrivenSpliceFallback['parse-error'] ?? 0) -
          (before.mapDrivenSpliceFallback['parse-error'] ?? 0),
      ).toBeGreaterThanOrEqual(2);
      const spliceWarns = warnSpy.mock.calls.filter((args) =>
        String(args[1]).includes('Map-driven splice'),
      );
      expect(spliceWarns).toHaveLength(1);
      expect((spliceWarns[0]?.[0] as { err?: Error } | undefined)?.err?.message).toBe(
        'synthetic parser regression',
      );

      warnSpy.mockRestore();
      cleanup();
    });

    test('a memo composition failure warns once with the error, then stays counter-only', () => {
      const raw = '# Heading\n\npreserved   \n\nFirst.\n\nSecond.\n\nThird.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const uncloneableManager = new Proxy(mdManager, {
        get(target, prop) {
          if (prop === 'parseToEditorMdast') {
            return (markdown: string) => {
              const tree = target.parseToEditorMdast(markdown);
              for (const child of tree.children) {
                (child as { data?: Record<string, unknown> }).data = {
                  uncloneable: () => undefined,
                };
              }
              return tree;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      __resetMemoComposeFailureWarnForTests();
      const warnSpy = vi.spyOn(getLogger('server-observers'), 'warn');
      const cleanup = setupServerObservers({
        doc,
        xmlFragment,
        ytext,
        mdManager: uncloneableManager,
        schema,
      });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED.'));
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED TWICE.'));
      const after = getMetrics();

      expect(ytext.toString()).toContain('First EDITED TWICE.');
      expect(
        (after.mapDrivenSpliceMemoSkips['compose-failed'] ?? 0) -
          (before.mapDrivenSpliceMemoSkips['compose-failed'] ?? 0),
      ).toBeGreaterThanOrEqual(2);
      const memoWarns = warnSpy.mock.calls.filter((args) =>
        String(args[1]).includes('Spliced-body memo composition threw'),
      );
      expect(memoWarns).toHaveLength(1);
      const memoWarn = memoWarns[0]?.[0] as { err?: Error } | undefined;
      expect(memoWarn?.err?.name).toBe('DataCloneError');

      warnSpy.mockRestore();
      cleanup();
    });

    test('an offset-less block reports missing-position through the pure computer', () => {
      const reasons: string[] = [];
      const splice = computeMapDrivenBodySplice(
        'Note.\n',
        mdManager.parse('Note.\n\nX.\n'),
        offsetlessLeadManager,
        {
          onFallback: (reason) => {
            reasons.push(reason);
          },
        },
      );

      expect(splice).toBeNull();
      expect(reasons).toEqual(['missing-position']);
    });
  });
});

describe('typing-burst parse economy (PRD-8273)', () => {
  function typeChar(doc: Y.Doc, xmlFragment: Y.XmlFragment, ch: string): void {
    doc.transact(() => {
      let node: Y.XmlElement | Y.XmlText | Y.XmlHook | undefined = xmlFragment.get(
        xmlFragment.length - 1,
      );
      while (node instanceof Y.XmlElement && node.length > 0) {
        node = node.get(node.length - 1);
      }
      if (!(node instanceof Y.XmlText)) throw new Error('no text node to type into');
      node.insert(node.length, ch);
    });
  }

  test('consecutive keystroke drains parse each body once, not once per drain', () => {
    const { manager: counted, parses } = createCountingManager();
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: counted,
      schema,
    });

    doc.transact(() => {
      const pmNode = schema.nodeFromJSON(counted.parse('# H\n\nalpha\n'));
      updateYFragment(doc, xmlFragment, pmNode, { mapping: new Map(), isOMark: new Map() });
    });

    const before = parses();
    for (const ch of 'XYZ') typeChar(doc, xmlFragment, ch);
    const burstParses = parses() - before;

    expect(ytext.toString()).toContain('alphaXYZ');

    expect(burstParses).toBe(3);

    cleanup();
  });

  test('a keystroke drain serializes the fragment JSON once, not once per consumer', () => {
    const { manager: counted, serializes } = createCountingManager();
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: counted,
      schema,
    });

    doc.transact(() => {
      const pmNode = schema.nodeFromJSON(counted.parse('# H\n\nalpha\n'));
      updateYFragment(doc, xmlFragment, pmNode, { mapping: new Map(), isOMark: new Map() });
    });

    const before = serializes();
    for (const ch of 'XYZ') typeChar(doc, xmlFragment, ch);

    expect(ytext.toString()).toContain('alphaXYZ');
    expect(serializes() - before).toBe(3);

    cleanup();
  });

  test('a drain inside the freshness window serializes for itself instead of reusing the suppressed body', () => {
    const real = new MarkdownManager({
      extensions: sharedExtensions,
      deriveStructuralFreshness: true,
    });
    const serializeOpts: Array<SerializeCallOptions | undefined> = [];
    const recording = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'serialize') {
          return (json: JSONContent, opts?: SerializeCallOptions) => {
            serializeOpts.push(opts);
            return target.serialize(json, opts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: recording,
      schema,
      documentPath: 'freshness-window',
    });

    doc.transact(() => {
      const pmNode = schema.nodeFromJSON(real.parse('# H\n\nalpha\n\nbeta\n'));
      updateYFragment(doc, xmlFragment, pmNode, { mapping: new Map(), isOMark: new Map() });
    });

    doc.transact(() => {
      ytext.insert(ytext.length, 'Source tail.\n');
    });

    const before = serializeOpts.length;
    typeChar(doc, xmlFragment, 'X');
    const drainCalls = serializeOpts.slice(before);

    expect(drainCalls.some((o) => o?.skipFreshnessDerive === true)).toBe(true);
    expect(drainCalls.some((o) => o?.skipFreshnessDerive !== true)).toBe(true);
    expect(ytext.toString()).toContain('X');

    cleanup();
  });
});

interface ObserverWrite {
  inserted: string;
  deleted: number;
  updateBytes: number;
}

function recordObserverWrite(doc: Y.Doc, ytext: Y.Text, act: () => void): ObserverWrite {
  const write: ObserverWrite = { inserted: '', deleted: 0, updateBytes: 0 };
  const onText = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
    if (transaction.origin !== OBSERVER_SYNC_ORIGIN) return;
    for (const op of event.changes.delta) {
      if (typeof op.insert === 'string') write.inserted += op.insert;
      if (op.delete) write.deleted += op.delete;
    }
  };
  const onUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === OBSERVER_SYNC_ORIGIN) write.updateBytes += update.byteLength;
  };
  ytext.observe(onText);
  doc.on('update', onUpdate);
  try {
    act();
  } finally {
    ytext.unobserve(onText);
    doc.off('update', onUpdate);
  }
  return write;
}

describe('Observer A writes only the characters a WYSIWYG edit changed', () => {
  test.each<{ edit: string; list: string; at: string; command: Command; becomes: string }>([
    {
      edit: 'Enter between consecutive steps',
      list: '5) a\n6) b\n',
      at: 'a',
      command: enterAndType('new', { sourceOrdinal: null }),
      becomes: '5) a\n6) new\n7) b\n',
    },
    {
      edit: 'removing a step between consecutive steps',
      list: '1. a\n2. b\n3. c\n',
      at: 'c',
      command: removeItemAbove,
      becomes: '1. a\n2. c\n',
    },
    {
      edit: 'Enter and a word in a list numbered 1, 1',
      list: '1. a\n1. b\n',
      at: 'b',
      command: enterAndType('c'),
      becomes: '1. a\n1. b\n1. c\n',
    },
    {
      edit: 'Enter and a word after a ticked task',
      list: '* [X] a\n',
      at: 'a',
      command: enterAndType('b', { checked: false }),
      becomes: '* [X] a\n* [ ] b\n',
    },
    {
      edit: 'Enter between tab-indented items',
      list: '- a\n\t- b\n\t\t- c\n\t\t- d\n',
      at: 'c',
      command: enterAndType('new'),
      becomes: '- a\n\t- b\n\t\t- c\n\t\t- new\n\t\t- d\n',
    },
    {
      edit: 'Tab below a tab-indented item',
      list: '- a\n\t- b\n\t\t- c\n\t\t- d\n',
      at: 'd',
      command: sinkListItem(schema.nodes.listItem),
      becomes: '- a\n\t- b\n\t\t- c\n\t\t\t- d\n',
    },
    {
      edit: 'Tab under an empty tab-indented item',
      list: '- a\n\t- first\n\t-\n\t- b\n\t\t- c\n',
      at: 'b',
      command: sinkListItem(schema.nodes.listItem),
      becomes: '- a\n\t- first\n\t- - b\n\t    - c\n',
    },
    {
      edit: 'ticking a tab-indented task with a continuation and a subtask',
      list: '- [ ] a\n\t- [ ] b\n\t  details\n\t  go on\n\t\t- [ ] c\n',
      at: 'a',
      command: tickEveryTask,
      becomes: '- [x] a\n\t- [x] b\n\t  details\n\t  go on\n\t\t- [x] c\n',
    },
    {
      edit: 'Enter above the children of an item',
      list: '- a\n  - b\n  - c\n',
      at: 'a',
      command: splitListItem(schema.nodes.listItem),
      becomes: '- a\n- - b\n  - c\n',
    },
    {
      edit: 'Enter above the tab-indented children of an item',
      list: '- a\n\t- b\n\t- c\n',
      at: 'a',
      command: splitListItem(schema.nodes.listItem),
      becomes: '- a\n- - b\n  - c\n',
    },
    {
      edit: 'deleting the words of a tab-indented item above its children',
      list: '- a\n\t- b\n\t\t- c\n\t\t- d\n- e\n',
      at: 'b',
      command: deleteItsWords,
      becomes: '- a\n\t- - c\n\t  - d\n- e\n',
    },
    {
      edit: 'deleting the pictures of a tab-indented item above its children',
      list: '- a\n\t- ![b](b.png)![c](c.png)\n\t\t- d\n\t\t- e\n',
      at: '',
      command: deleteItsWords,
      becomes: '- a\n\t- - d\n\t  - e\n',
    },
    {
      edit: 'Enter above the tab-indented subtasks of a task',
      list: '- [ ] a\n\t- [ ] b\n\t- [ ] c\n',
      at: 'a',
      command: splitListItem(schema.nodes.listItem),
      becomes: '- [ ] a\n- [ ] \n\n  - [ ] b\n  - [ ] c\n',
    },
    {
      edit: 'deleting the words of a tab-indented task above its subtasks',
      list: '- [ ] a\n\t- [ ] b\n\t\t- [ ] c\n\t\t- [ ] d\n- [ ] e\n',
      at: 'b',
      command: deleteItsWords,
      becomes: '- [ ] a\n\t- [ ] \n\n\t  - [ ] c\n\t  - [ ] d\n- [ ] e\n',
    },
    {
      edit: 'a paragraph added above one with a list below it, both indented by four spaces',
      list: '- a\n- b\n\n    - c\n    - d\n',
      at: 'b',
      command: addParagraphAbove('new'),
      becomes: '- a\n- new\n\n    b\n\n    - c\n    - d\n',
    },
    {
      edit: 'Enter in a child behind an empty tab-indented item',
      list: '- a\n\t- b\n\t- - c\n',
      at: 'c',
      command: enterAndType('new'),
      becomes: '- a\n\t- b\n\t- - c\n\t  - new\n',
    },
    {
      edit: 'Enter in a child behind an empty numbered item',
      list: '- a\n\t1. - b\n',
      at: 'b',
      command: enterAndType('new'),
      becomes: '- a\n\t1. - b\n\t   - new\n',
    },
    {
      edit: 'numbering a child whose parent has a tab behind its marker',
      list: '-\ta\n\t  - b\n- c\n',
      at: 'b',
      command: numberItsList,
      becomes: '-\ta\n\t  1. b\n- c\n',
    },
    {
      edit: 'Enter in a tab-indented list with spaces at the next level',
      list: '- a\n\t- b\n\t  - c\n\t  - d\n',
      at: 'c',
      command: enterAndType('new'),
      becomes: '- a\n\t- b\n\t  - c\n\t  - new\n\t  - d\n',
    },
    {
      edit: 'numbering a tab-indented item with a tab-indented child',
      list: '- a\n\t- b\n\t\t- c\n- d\n',
      at: 'b',
      command: numberItsList,
      becomes: '- a\n\t1. b\n\t\t- c\n- d\n',
    },
    {
      edit: 'numbering a tab-indented item whose child then needs more room',
      list: '- a\n\t- b\n\t  - c\n- d\n',
      at: 'b',
      command: numberItsList,
      becomes: '- a\n\t1. b\n\t\t- c\n- d\n',
    },
    {
      edit: 'numbering a deeper tab-indented item whose child then needs more room',
      list: '- a\n\t- b\n\t\t- c\n\t\t  - d\n',
      at: 'c',
      command: numberItsList,
      becomes: '- a\n\t- b\n\t\t1. c\n\t\t\t- d\n',
    },
    {
      edit: 'numbering a tab-indented item above code that belongs to its parent',
      list: '- a\n\n\t- b\n\t  - c\n\n    ```js\n    d();\n    ```\n',
      at: 'b',
      command: numberItsList,
      becomes: '- a\n\n\t1. b\n\t\t- c\n\n    ```js\n    d();\n    ```\n',
    },
    {
      edit: 'Enter in a deeper item 99 with a tab-indented item below it',
      list: '- a\n\t- b\n\n\t\t99. c\n\t\t\t- d\n',
      at: 'c',
      command: enterAndType('new', { sourceOrdinal: null }),
      becomes: '- a\n\t- b\n\n\t\t99. c\n\t\t100. new\n\t\t     - d\n',
    },
    {
      edit: 'Shift+Tab on an item whose child would then stand too deep for other programs',
      list: '- a\n\t  - b\n\t\t  - c\n- d\n',
      at: 'b',
      command: liftListItem(schema.nodes.listItem),
      becomes: '- a\n- b\n  - c\n- d\n',
    },
    {
      edit: 'Tab on a tab-indented item whose new siblings are indented by a tab and two spaces',
      list: '- a\n\t- b\n\t  - c\n\t- d\n\t\t- e\n',
      at: 'd',
      command: sinkListItem(schema.nodes.listItem),
      becomes: '- a\n\t- b\n\t  - c\n\t  - d\n\t    - e\n',
    },
    {
      edit: 'Enter in item 99 with a tab-indented item below it',
      list: '99. a\n\t- c\n',
      at: 'a',
      command: enterAndType('b', { sourceOrdinal: null }),
      becomes: '99. a\n100. b\n     - c\n',
    },
    {
      edit: 'ticking a task whose subtask is indented by a tab and the one below by spaces',
      list: '- [ ] a\n\t- [ ] b\n        - [ ] c\n',
      at: 'a',
      command: tickItsTask,
      becomes: '- [x] a\n\t- [ ] b\n        - [ ] c\n',
    },
    {
      edit: 'ticking a task below one whose subtasks are indented otherwise',
      list: '- first\n\t- tabbed\n- [ ] second\n  - kept\n',
      at: 'second',
      command: tickItsTask,
      becomes: '- first\n\t- tabbed\n- [x] second\n  - kept\n',
    },
    {
      edit: 'deleting the paragraph between a list and a paragraph indented as deep as its text',
      list: '- a\n  - b\n\n  c\n\n    d\n',
      at: 'c',
      command: deleteItsParagraph,
      becomes: '- a\n  - b\n\n  d\n',
    },
    {
      edit: 'bold in an item with tab-indented code below its words',
      list: '- a\n\t```js\n\tif (b) {\n\t\tc();\n\t}\n\t```\n- d\n',
      at: 'a',
      command: boldItsLine,
      becomes: '- **a**\n\t```js\n\tif (b) {\n\t\tc();\n\t}\n\t```\n- d\n',
    },
    {
      edit: 'Tab',
      list: '- a\n- b\n',
      at: 'b',
      command: sinkListItem(schema.nodes.listItem),
      becomes: '- a\n  - b\n',
    },
    {
      edit: 'Shift+Tab',
      list: '- a\n    - b\n',
      at: 'b',
      command: liftListItem(schema.nodes.listItem),
      becomes: '- a\n- b\n',
    },
    {
      edit: 'ticking a task and the one nested in it',
      list: '- [ ] a\n    - [ ] b\n',
      at: 'a',
      command: tickEveryTask,
      becomes: '- [x] a\n    - [x] b\n',
    },
    {
      edit: 'taking an empty item from above a link',
      list: '    -\n\n            - [a](b)\n',
      at: '',
      command: liftListItem(schema.nodes.listItem),
      becomes: '\n- [a](b)\n',
    },
  ])('$edit respells nothing else on the page', ({ list, at, command, becomes }) => {
    const pageWith = (written: string) =>
      `x\n\n${written}\nWrapped\n   continuation line\n\n01. a\n02. b\n`;
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
    doc.transact(() => {
      composeAndWriteRawBody(doc, pageWith(list), 'agent');
    }, AGENT_WRITE_ORIGIN);
    expect(ytext.toString()).toBe(pageWith(list));

    const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
    const ran = command(
      EditorState.create({ doc: page, selection: caretAtEndOf(page, at) }),
      ({ doc: edited }) =>
        doc.transact(() => {
          updateYFragment(doc, xmlFragment, edited, { mapping: new Map(), isOMark: new Map() });
        }, 'alice'),
    );

    expect(ran).toBe(true);
    expect(ytext.toString()).toBe(pageWith(becomes));
    cleanup();
  });

  const words = Array.from({ length: 3000 }, (_, i) => `word${i}`).join(' ');
  const typed = words.replace('word1500', 'Zword1500');

  function observed(seed: string, manager: MarkdownManager = mdManager) {
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: manager,
      schema,
    });
    doc.transact(() => {
      composeAndWriteRawBody(doc, seed, 'agent');
    }, AGENT_WRITE_ORIGIN);
    expect(ytext.toString()).toBe(seed);
    return { doc, xmlFragment, ytext, cleanup };
  }

  const TYPING = { source: 'connection' };

  test.each([
    ['', '  Water\n\n  Feed', 'page', 0],
    [' in a pause and the page also indents the text', 'Water\n\nFeed', 'page', 3_000],
    [' by an agent', '  Water\n\n  Feed', 'agent', 0],
    [' by a program that saves the file', '  Water\n\n  Feed', 'file', 0],
  ])(
    'a callout keeps its closing tag when the paragraph a peer types in goes%s',
    (_how, paragraphs, taker, pause) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const seed = `Care\n\n<Callout type="info">\n${paragraphs}\n</Callout>\n\nDone\n`;
      const kept = 'Care\n\n<Callout type="info">\n  Water\n</Callout>\n\nDone\n';
      const { doc, xmlFragment, ytext, cleanup } = observed(seed);
      onTestFinished(cleanup);
      const peer = createTestDoc();
      Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(doc));
      const end = seed.indexOf('\n</Callout>');
      peer.ytext.insert(end, ' soon');
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer.doc), TYPING);
      vi.advanceTimersByTime(pause);
      peer.ytext.insert(end + ' soon'.length, '!');

      if (taker === 'agent') {
        doc.transact(() => composeAndWriteRawBody(doc, kept, 'agent'), AGENT_WRITE_ORIGIN);
      } else if (taker === 'file') {
        Y.applyUpdate(doc, stageFileContent(Y.encodeStateAsUpdate(doc), kept), FILE_WATCHER_ORIGIN);
      } else {
        const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
        const state = EditorState.create({ doc: page, selection: endOfText(page, 'Feed') });
        inItsCallout(deleteItsParagraph)(state, (tr) =>
          doc.transact(() => {
            updateYFragment(doc, xmlFragment, tr.doc, { mapping: new Map(), isOMark: new Map() });
          }, 'page'),
        );
      }
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer.doc), TYPING);

      const block = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).child(1);
      expect({ source: ytext.toString(), type: block.type.name, text: block.textContent }).toEqual({
        source: kept.replace('Water', 'Water!'),
        type: 'jsxComponent',
        text: 'Water!',
      });
    },
  );

  test('an item opened above one that is emptied and deleted keeps the words typed in it', () => {
    const { doc, xmlFragment, ytext, cleanup } = observed('- Care\n- Feed\n');
    onTestFinished(cleanup);
    const editLastItem = (command: Command) => {
      const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
      command(EditorState.create({ doc: page, selection: TextSelection.atEnd(page) }), (tr) =>
        doc.transact(() => {
          updateYFragment(doc, xmlFragment, tr.doc, { mapping: new Map(), isOMark: new Map() });
        }, 'page'),
      );
    };
    editLastItem(deleteItsWords);
    const peer = createTestDoc();
    Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(doc));
    peer.ytext.insert('- Care'.length, '\n- ');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer.doc), TYPING);
    peer.ytext.insert('- Care\n- '.length, 'Water');

    editLastItem(deleteItsItem);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer.doc), TYPING);

    expect(ytext.toString()).toBe('- Care\n- Water\n');
  });

  test('a line that two delete at once goes whole ten seconds after somebody typed there', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { doc, ytext, cleanup } = observed('Care\nFeed\n## Water\n');
    onTestFinished(cleanup);
    const [writer, peer] = [createTestDoc(), createTestDoc()];
    Y.applyUpdate(writer.doc, Y.encodeStateAsUpdate(doc));
    writer.ytext.insert('Care\nFeed'.length, ' soon');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(writer.doc), TYPING);
    Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(doc));
    vi.advanceTimersByTime(10_000);

    peer.ytext.delete('Care\n'.length, 'Feed soon\n'.length);
    const kept = 'Care\n## Water\n';
    doc.transact(() => composeAndWriteRawBody(doc, kept, 'agent'), AGENT_WRITE_ORIGIN);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer.doc), TYPING);

    expect(ytext.toString()).toBe(kept);
  });

  function afterPageEdits(
    seed: string,
    peerTypes: {
      behind: string;
      words: string;
      later?: string;
      takesOut?: string;
      pause?: number;
      undoes?: true;
    },
    ...edits: ((tr: Transaction, placeBehind: (words: string) => number) => Transaction)[]
  ): string {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    onTestFinished(cleanup);
    const peer = createTestDoc();
    Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(doc));
    const { behind, words, later = '', takesOut = '', pause = 0, undoes } = peerTypes;
    const history = new Y.UndoManager(peer.ytext);
    onTestFinished(() => history.destroy());
    const end = seed.indexOf(behind) + behind.length;
    peer.ytext.insert(end, words);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer.doc), TYPING);
    vi.advanceTimersByTime(pause);
    peer.ytext.insert(end + words.length, later);
    peer.ytext.delete(peer.ytext.toString().indexOf(takesOut), takesOut.length);

    for (const edit of edits) {
      const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
      const placeBehind = (text: string): number => {
        let place = -1;
        page.descendants((node, pos) => {
          if (place < 0 && node.text?.includes(text))
            place = pos + node.text.indexOf(text) + text.length;
        });
        if (place < 0) throw new Error(`The page lacks "${text}"`);
        return place;
      };
      inItsCallout((state, dispatch) => {
        dispatch?.(edit(state.tr, placeBehind));
        return true;
      })(EditorState.create({ doc: page }), (tr) =>
        doc.transact(() => {
          updateYFragment(doc, xmlFragment, tr.doc, { mapping: new Map(), isOMark: new Map() });
        }, 'page'),
      );
    }
    if (undoes) {
      Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(doc), TYPING);
      history.undo();
    }
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer.doc), TYPING);
    return ytext.toString();
  }

  const CALLOUT = 'Care\n\n<Callout type="info">\n  Water\n\n  Feed\n</Callout>\n\nDone\n';
  const CODE = 'Care\n\n```js\nfeed()\n```\n';

  test.each([
    ['a callout', CALLOUT, 0],
    ['a callout after a pause', CALLOUT, 30_000],
    ['a callout of a file with Windows line ends', CALLOUT.replaceAll('\n', '\r\n'), 0],
    ['a note', 'Care\n\n> [!NOTE]\n> Water\n>\n> Feed\n', 0],
  ])(
    'the space a peer has typed last stays between their words when somebody types above it in %s',
    (_where, seed, pause) => {
      const peerTypes = { behind: 'Feed', words: ' the ', later: 'hens', pause };

      const source = afterPageEdits(seed, peerTypes, (tr, placeBehind) =>
        tr.insertText('!', placeBehind('Water')),
      );

      expect(source).toBe(seed.replace('Water', 'Water!').replace('Feed', 'Feed the hens'));
    },
  );

  const openALine = (tr: Transaction, placeBehind: (words: string) => number) =>
    tr.insert(placeBehind('Water') + 1, schema.nodes.paragraph.create(null, schema.text('S')));
  const typeOnThere = (tr: Transaction, placeBehind: (words: string) => number) =>
    tr.insertText('eed', placeBehind('S'));

  test.each([
    ['their words go on behind the space', { later: 'hens' }, 'Feed the hens'],
    ['their Undo takes their words back', { undoes: true as const }, 'Feed'],
  ])(
    'when somebody opens a line above the one a peer has paused in and types there, %s',
    (_what, goesOn, line) => {
      const peerTypes = { behind: 'Feed', words: ' the ', pause: 3_000, ...goesOn };

      const source = afterPageEdits(CALLOUT, peerTypes, openALine, typeOnThere);

      expect(source).toBe(
        CALLOUT.replace('Water', 'Water\n\n  Seed').replace('Feed\n<', `${line}\n<`),
      );
    },
  );

  test('a digit a peer takes out goes from the number they meant when somebody pastes that number again behind it', () => {
    const seed = CALLOUT.replace('Water', 'Pack 12');
    const peerTypes = { behind: 'Feed', words: ' the ', takesOut: '1', pause: 3_000 };

    const source = afterPageEdits(seed, peerTypes, (tr, placeBehind) =>
      tr.insertText('mm screws and 12 nuts', placeBehind('Pack 12')),
    );

    expect(source).toBe(
      seed.replace('Pack 12', 'Pack 2mm screws and 12 nuts').replace('Feed', 'Feed the '),
    );
  });

  test('the space a peer has typed last never moves to another line with the same words', () => {
    const seed = CALLOUT.replace('Water', 'Feed').replace('\n</', '\n\n  Feed now\n</');
    const peerTypes = { behind: 'Feed', words: ' now ' };

    const source = afterPageEdits(seed, peerTypes, (tr, placeBehind) =>
      tr.insertText('!', placeBehind('Feed now')),
    );

    expect(source).toBe(seed.replace('Feed', 'Feed now!'));
  });

  test.each([
    [
      'between two words of a callout',
      CALLOUT.replace('\n  Water\n\n  Feed', '\nWater\n\nFeedhens'),
      'Feed',
      ' ',
      CALLOUT.replace('Feed', 'Feedhens'),
    ],
    ['at the end of a line of code', 'Care\n\n```js\nfeed()\n```\n', 'feed()', ' ', CODE],
    [
      'at the end of a line of code, together with the next line,',
      'Care\n\n```js\nfeed()\nwash()\n```\n',
      'feed()',
      ' \nwash()',
      CODE,
    ],
  ])(
    'the space a peer has typed last %s goes when somebody deletes it on the page',
    (_where, seed, behind, deleted, written) => {
      const source = afterPageEdits(seed, { behind, words: ' ' }, (tr, placeBehind) => {
        const place = placeBehind(behind);
        return tr.delete(place, place + deleted.length);
      });

      expect(source).toBe(written);
    },
  );

  test.each([
    [
      'indented code',
      'Care\n\n    feed()\n    wash()\n',
      (tr: Transaction, place: number) => tr.delete(place, place + ' \nwash()'.length),
      'Care\n\n    feed() now\n',
    ],
    [
      'a line that somebody makes code',
      'Care\n\nfeed()\n',
      (tr: Transaction, place: number) => tr.setBlockType(place, place, schema.nodes.codeBlock),
      'Care\n\n```\nfeed() now\n```\n',
    ],
  ])(
    'the space a peer has typed last stays out of %s when the page shows none there',
    (_where, seed, edit, written) => {
      const source = afterPageEdits(seed, { behind: 'feed()', words: ' now ' }, (tr, placeBehind) =>
        edit(tr, placeBehind('feed() now')),
      );

      expect(source).toBe(written);
    },
  );

  test('the space a peer has typed last stays when somebody types a letter and takes it back at once', () => {
    const source = afterPageEdits(
      CALLOUT,
      { behind: 'Feed', words: ' the ', later: 'hens' },
      (tr, placeBehind) => {
        const place = placeBehind('Water');
        return tr.insertText('!', place).delete(place, place + 1);
      },
    );

    expect(source).toBe(CALLOUT.replace('Feed', 'Feed the hens'));
  });

  test('a space a peer types behind the sign of a line break goes, and the line break stays', () => {
    const { doc, xmlFragment, ytext, cleanup } = observed('Water\\\nFeed\n');
    onTestFinished(cleanup);
    const peer = createTestDoc();
    Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(doc));
    peer.ytext.insert('Water\\'.length, ' ');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer.doc), TYPING);

    const text = xmlTextContaining(xmlFragment, 'Feed');
    for (const letter of ' it') doc.transact(() => text.insert(text.length, letter), 'page');

    expect(ytext.toString()).toBe('Water\\\nFeed it\n');
  });

  test.each([
    ['bold', ' **b** c', ' \\*\\*b\\*\\* c'],
    ['a link', ' [b](https://example.org)', ' [b](https\\://example.org)'],
  ])(
    'the signs of %s, typed below a highlight, stay as typed, and the highlight keeps its tags',
    (_what, typed, written) => {
      const { doc, xmlFragment, ytext, cleanup } = observed('<mark>early</mark>\n\n- Tent\n');
      const text = xmlTextContaining(xmlFragment, 'Tent');

      for (const letter of typed) doc.transact(() => text.insert(text.length, letter), 'alice');

      expect(text.toString()).toBe(`Tent${typed}`);
      expect(ytext.toString()).toBe(`<mark>early</mark>\n\n- Tent${written}\n`);
      cleanup();
    },
  );

  test('every letter of a tag typed by hand stays above a highlight in the same list', () => {
    const { doc, xmlFragment, ytext, cleanup } = observed('- Tent\n- Buy <mark>now</mark>\n');
    const text = xmlTextContaining(xmlFragment, 'Tent');

    for (const letter of ' <mark>new</mark>')
      doc.transact(() => text.insert(text.length, letter), 'alice');

    expect(text.toString()).toBe('Tent <mark>new</mark>');
    expect(ytext.toString()).toContain('- Tent \\<mark>new\\</mark>\n');
    cleanup();
  });

  test('a colored highlight keeps its color when somebody types elsewhere and then beside it', () => {
    vi.stubEnv('NODE_ENV', 'production');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const colored = '<mark style="background: #FFF3A3A6;">early</mark>';
    const { doc, xmlFragment, ytext, cleanup } = observed(`Leave ${colored}\n\n- Tent\n`);
    const type = (words: string, below: string) => {
      const text = xmlTextContaining(xmlFragment, below);
      for (const letter of words)
        doc.transact(() => text.insert(text.length, letter, { highlight: null }), 'alice');
    };

    type('s, map', 'Tent');
    type(' please', 'Leave');

    expect(ytext.toString()).toBe(`Leave ${colored} please\n\n- Tents, map\n`);
    cleanup();
  });

  test.each([
    {
      edit: 'letters typed into a highlight stay',
      changes: [...'ier or earl'].map(
        (letter, typed) => (line: Y.XmlText) => line.insert('Leave earl'.length + typed, letter),
      ),
      shows: 'Leave <highlight>earlier or early</highlight>',
      writes: 'Leave ==earlier or early==',
    },
    {
      edit: 'a highlighted word that somebody deletes stays away',
      changes: [(line: Y.XmlText) => line.delete('Leave'.length, ' early'.length)],
      shows: 'Leave',
      writes: 'Leave',
    },
  ])('$edit after a link was typed by hand in the same list', ({ changes, shows, writes }) => {
    vi.stubEnv('NODE_ENV', 'production');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const { doc, xmlFragment, ytext, cleanup } = observed('- Leave <mark>early</mark>\n- Map\n');
    const below = xmlTextContaining(xmlFragment, 'Map');
    for (const letter of ' [b](https://example.org)')
      doc.transact(() => below.insert(below.length, letter), 'alice');

    for (const change of changes)
      doc.transact(() => change(xmlTextContaining(xmlFragment, 'Leave')), 'alice');

    expect(xmlTextContaining(xmlFragment, 'Leave').toString()).toBe(shows);
    expect(ytext.toString()).toBe(`- ${writes}\n- Map [b](https\\://example.org)\n`);
    cleanup();
  });

  const highlight = 'Leave <mark style="background: #FFF3A3A6;">early</mark>\n\n';

  test.each([
    [
      'a quote below a colored highlight',
      `${highlight}> Trailhead`,
      `${highlight}> Trailhead\n>\n> Maps`,
    ],
    ['a note right between its marks', '%%\nTrailhead\n%%', '%%\nTrailhead\n\nMaps\n%%'],
    [
      'a note with empty lines at its marks',
      '%%\n\nTrailhead\n\n%%',
      '%%\n\nTrailhead\n\nMaps\n\n%%',
    ],
    [
      'a note with an empty line only below its first mark',
      '%%\n\nTrailhead\n%%',
      '%%\n\nTrailhead\n\nMaps\n\n%%',
    ],
    [
      'a note with an empty line only above its last mark',
      '%%\nTrailhead\n\n%%',
      '%%\nTrailhead\n\nMaps\n%%',
    ],
    ['an HTML comment on lines of its own', '<!--\nTrailhead\n-->', '<!--\nTrailhead\n\nMaps\n-->'],
    ['an HTML comment on one line', '<!-- Trailhead -->', '<!--\nTrailhead\n\nMaps\n-->'],
    ['a note in bold on one line', '%% **Trailhead** %%', '%%\n**Trailhead**\n\nMaps\n%%'],
  ])(
    'a new line in %s stays there until words come, also when an agent writes elsewhere',
    (_where, opened, written) => {
      vi.stubEnv('NODE_ENV', 'production');
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const { doc, xmlFragment, ytext, cleanup } = observed(`${opened}\n\nReturn home.\n`);
      const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);

      splitBlock(EditorState.create({ doc: page, selection: endOfText(page, 'Trailhead') }), (tr) =>
        doc.transact(() => {
          updateYFragment(doc, xmlFragment, tr.doc, { mapping: new Map(), isOMark: new Map() });
        }, 'alice'),
      );
      expect(ytext.toString()).toBe(`${opened}\n\nReturn home.\n`);
      doc.transact(
        () => composeAndWriteRawBody(doc, ytext.toString().replace('home', 'soon'), 'agent'),
        AGENT_WRITE_ORIGIN,
      );
      const line = xmlTextContaining(xmlFragment, 'Trailhead').parent;
      const added = line instanceof Y.XmlElement ? line.nextSibling : null;
      if (!(added instanceof Y.XmlElement)) throw new Error('the new line is gone');
      doc.transact(() => added.insert(0, [new Y.XmlText('Maps')]), 'alice');

      expect(ytext.toString()).toBe(`${written}\n\nReturn soon.\n`);
      cleanup();
    },
  );

  const colored = '<mark style="background: #FFF3A3A6;">early</mark>';

  function atWrappedLineEnd(seed: string) {
    vi.stubEnv('NODE_ENV', 'production');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const page = observed(seed);
    const text = xmlTextContaining(page.xmlFragment, 'the tent');
    return { ...page, text, at: plainText(text).indexOf('the tent') + 'the tent'.length };
  }

  test.each([
    ['above a colored highlight', `Pack the tent\nand the map.\n\nLeave ${colored}\n`],
    ['with a colored highlight', `Leave ${colored} with the tent\nand the map.\n`],
    ['with a plain highlight', `Leave <mark>early</mark> with the tent\nand the map.\n`],
    ['of a list item', `- Leave ${colored} with the tent\n  and the map.\n- Rope\n`],
    ['of a quote', `> Leave ${colored} with the tent\n> and the map.\n`],
    ['in a file from Windows', `Leave ${colored} with the tent\r\nand the map.\r\n`],
    ['right below a heading', `## Packing\n- Leave ${colored} with the tent\n  and the map.\n`],
    ['below a tight list', `Bags:\n- Rope\n\nLeave ${colored} with the tent\nand the map.\n`],
  ])('a space typed first at the end of a wrapped line stays: %s', (_where, seed) => {
    const { doc, ytext, text, at, cleanup } = atWrappedLineEnd(seed);

    for (const [typed, letter] of [...' first'].entries())
      doc.transact(() => text.insert(at + typed, letter), 'alice');

    expect(ytext.toString()).toBe(seed.replace('the tent', 'the tent first'));
    cleanup();
  });

  test('a space at the end of a wrapped line stays when a paragraph comes in above with the next letter', () => {
    const seed = `Leave ${colored} with the tent\nand the map.\n`;
    const { doc, xmlFragment, ytext, text, at, cleanup } = atWrappedLineEnd(seed);
    const above = new Y.XmlElement('paragraph');
    above.insert(0, [new Y.XmlText('Rope')]);

    doc.transact(() => text.insert(at, ' '), 'alice');
    doc.transact(() => {
      text.insert(at + 1, 'f');
      xmlFragment.insert(0, [above]);
    }, 'peers');

    expect(ytext.toString()).toBe(`Rope\n\n${seed.replace('the tent', 'the tent f')}`);
    cleanup();
  });

  test('a space at the end of a wrapped line stays out of the file while somebody types elsewhere', () => {
    const seed = `Leave ${colored} with the tent\nand the map.\n\nRope\n`;
    const { doc, xmlFragment, ytext, text, at, cleanup } = atWrappedLineEnd(seed);
    const below = xmlTextContaining(xmlFragment, 'Rope');

    doc.transact(() => text.insert(at, ' '), 'alice');
    doc.transact(() => below.insert(below.length, 's'), 'bob');

    expect(plainText(text)).toContain('the tent \n');
    expect(ytext.toString()).toBe(seed.replace('Rope', 'Ropes'));
    cleanup();
  });

  test('a space that the file holds at the end of a wrapped line stays one space', () => {
    const seed = `Leave ${colored} with the tent\nand the map.\n`;
    const { doc, ytext, text, at, cleanup } = atWrappedLineEnd(seed);

    for (const [typed, letter] of [...' f'].entries())
      doc.transact(() => text.insert(at + typed, letter), 'alice');
    doc.transact(() => text.delete(at + 1, 1), 'alice');
    expect(ytext.toString()).toBe(seed.replace('the tent', 'the tent '));
    doc.transact(() => text.insert(at + 1, 'n'), 'alice');

    expect(ytext.toString()).toBe(seed.replace('the tent', 'the tent n'));
    cleanup();
  });

  test.each([
    ['a page', ''],
    ['a page that opens with a byte order mark', '\uFEFF'],
  ])('typing in the first list item of %s keeps its tab-indented branches', (_page, mark) => {
    const seed = `${mark}- Garden\n\t- Herbs\n\t\t- Thyme\n\t\t- Sage\n\t- Trees\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const text = xmlTextContaining(xmlFragment, 'Garden');

    for (const typed of ' beds') doc.transact(() => text.insert(text.length, typed), 'alice');

    expect(ytext.toString()).toBe(seed.replace('Garden', 'Garden beds'));
    cleanup();
  });

  const enter: Command = splitListItem(schema.nodes.listItem);
  const tab: Command = sinkListItem(schema.nodes.listItem);
  const shiftTab: Command = liftListItem(schema.nodes.listItem);
  const typing = (text: string): Command[] =>
    [...text].map((typed) => (state, dispatch) => {
      dispatch?.(state.tr.insertText(typed));
      return true;
    });

  test.each(['', '  '])(
    'a tick on a sibling or child leaves the empty task alone: %j',
    (indent) => {
      const pageWith = (box: string, first = '[ ]  ') =>
        `x\n\n- ${first}\n${indent}- ${box} Sow\n- [X] \n`;
      const { doc, xmlFragment, ytext, cleanup } = observed(pageWith('[ ]'));
      const page = () => yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
      const tick = (at: string) => {
        const current = page();
        tickItsTask(
          EditorState.create({ doc: current, selection: caretAtEndOf(current, at) }),
          ({ doc: edited }) =>
            doc.transact(() => {
              updateYFragment(doc, xmlFragment, edited, { mapping: new Map(), isOMark: new Map() });
            }, 'alice'),
        );
      };
      expect(page().child(1).child(0).attrs.checked).toBe(false);
      tick('Sow');
      expect(ytext.toString()).toBe(pageWith('[x]'));
      tick('');
      expect(ytext.toString()).toBe(pageWith('[x]', '[x]  '));
      cleanup();
    },
  );

  test.each<{ steps: string; list: string; at: string; commands: Command[]; becomes: string }>([
    {
      steps: 'typing in an empty task between other empty tasks',
      list: '- [ ]\n- [X]  \n- [ ] \n',
      at: '',
      commands: typing('Dig'),
      becomes: '- [ ] Dig\n- [X]  \n- [ ] \n',
    },
    {
      steps: 'typing above an empty child task',
      list: '- [ ]\n  - [X]  \n',
      at: '',
      commands: typing('Dig'),
      becomes: '- [ ] Dig\n  - [X]  \n',
    },
    {
      steps: 'ticking above an empty child task',
      list: '- [ ] Sow\n  - [ ] \n',
      at: 'Sow',
      commands: [tickItsTask],
      becomes: '- [x] Sow\n  - [ ] \n',
    },
    {
      steps: 'ticking an empty first line above code beside an empty task',
      list: '- [ ] &#x20;\n  ```js\n  x = 1\n  ```\n- [ ]  \n',
      at: '',
      commands: [tickItsTask],
      becomes: '- [x] &#x20;\n  ```js\n  x = 1\n  ```\n- [ ]  \n',
    },
    {
      steps: 'code put below an empty task',
      list: '- [ ] Sow\n- [ ] \n',
      at: '',
      commands: [putCodeBelow, tickItsTask],
      becomes: '- [ ] Sow\n- [x] &#x20;\n  ```js\n  x = 1\n  ```\n',
    },
    {
      steps: 'deleting the words of a task above code indented by a tab',
      list: '- [ ] Sow\n\t```js\n\tx = 1\n\t```\n',
      at: 'Sow',
      commands: [deleteItsWords],
      becomes: '- [ ] &#x20;\n\t```js\n\tx = 1\n\t```\n',
    },
    {
      steps: 'ticking empty tasks together above a list and above code',
      list: '- [ ] &#x20;\n  - [ ] &#x20;\n    ```js\n    x = 1\n    ```\n  - [X] &#x20;\n',
      at: '',
      commands: [tickEveryTask],
      becomes: '- [x] \n  - [x] &#x20;\n    ```js\n    x = 1\n    ```\n  - [X] &#x20;\n',
    },
    {
      steps: 'ticking an older task and a child together',
      list: '- [ ] &#x20;\n  - [ ] Sow\n',
      at: 'Sow',
      commands: [tickEveryTask],
      becomes: '- [x] \n  - [x] Sow\n',
    },
    {
      steps: 'ticking a parent with a checked task from an older editor',
      list: '- [ ] Sow\n  - [X] &#x20;\n',
      at: 'Sow',
      commands: [tickEveryTask],
      becomes: '- [x] Sow\n  - [X] &#x20;\n',
    },
    {
      steps: 'ticking an empty task with a child indented by a tab',
      list: '- [ ]  \n\t- [ ]   \n',
      at: '',
      commands: [tickEveryTask],
      becomes: '- [x]  \n\t- [x]   \n',
    },
    {
      steps: 'filling and emptying a task with a list below',
      list: '- [ ]\n  - [ ] Sow\n',
      at: '',
      commands: [...typing('Plant'), deleteItsWords],
      becomes: '- [ ] \n  - [ ] Sow\n',
    },
    {
      steps: 'ticking a task and its children together',
      list: '- [ ]  \n  - [ ] Sow\n  - [ ]   \n',
      at: 'Sow',
      commands: [tickEveryTask],
      becomes: '- [x]  \n  - [x] Sow\n  - [x]   \n',
    },
    {
      steps: 'typing the next letter in a task directly below a callout title',
      list: '> [!NOTE]\n> - [ ] S\n',
      at: 'S',
      commands: typing('ow').map(inItsCallout),
      becomes: '> [!NOTE]\n> - [ ] Sow\n',
    },
    ...['', '>\n'].map((gap) => ({
      steps: `ticking a task below a callout title with gap ${JSON.stringify(gap)}`,
      list: `> [!NOTE]\n${gap}> - [ ]   \n`,
      at: '',
      commands: [inItsCallout(tickEveryTask)],
      becomes: `> [!NOTE]\n${gap}> - [x]   \n`,
    })),
    {
      steps: 'typing in a callout above two subtasks indented by four spaces',
      list: '> [!NOTE]\n> - [ ] Beds\n>     - [ ] Sow\n>     - [ ] Dig\n',
      at: 'Beds',
      commands: typing('QR').map(inItsCallout),
      becomes: '> [!NOTE]\n>\n> - [ ] BedsQR\n>   - [ ] Sow\n>   - [ ] Dig\n',
    },
    {
      steps: 'typing in a callout in a subtask whose own subtask is indented by four spaces',
      list: '> [!NOTE]\n> - [ ] Garden\n>     - [ ] Beds\n>         - [ ] Sow\n',
      at: 'Beds',
      commands: typing('QR').map(inItsCallout),
      becomes: '> [!NOTE]\n>\n> - [ ] Garden\n>   - [ ] BedsQR\n>     - [ ] Sow\n',
    },
    {
      steps: 'ticking an empty task above a filled one indented by a tab',
      list: '- [ ]  \n\t- [ ] Sow\n',
      at: '',
      commands: [tickItsTask],
      becomes: '- [x]  \n\t- [ ] Sow\n',
    },
    {
      steps: 'ticking an empty task above filled ones with spaces and tabs of their own',
      list: '- [ ] \n  - [ ] Sow \n  -\t[ ] Dig\n  -\tWater  \n    often\n',
      at: '',
      commands: [tickItsTask],
      becomes: '- [x] \n  - [ ] Sow \n  -\t[ ] Dig\n  -\tWater  \n    often\n',
    },
    ...['\t', '\n    '].map((gap) => ({
      steps: `ticking an empty task above one whose capital X stands before ${JSON.stringify(gap)}`,
      list: `- [ ] \n  - [X]${gap}Dig\n`,
      at: '',
      commands: [tickItsTask],
      becomes: `- [x] \n  - [X]${gap}Dig\n`,
    })),
    {
      steps: 'ticking and filling a task at once above a checked one from an older editor',
      list: '- [ ]\n  - [X] &#x20;\n',
      at: '',
      commands: [typingWith(tickItsTask, 'Dig')],
      becomes: '- [x] Dig\n  - [X] &#x20;\n',
    },
    {
      steps: 'ticking a task with its children and typing in it at once',
      list: '- [ ] Beds\n  -\t[ ] Sow \n  - [X] &#x20;\n',
      at: 'Beds',
      commands: [typingWith(tickEveryTask, 'QR')],
      becomes: '- [x] BedsQR\n  -\t[x] Sow \n  - [X] &#x20;\n',
    },
    {
      steps: 'ticking a tab-indented task above an empty and a filled one',
      list: '- [ ] Garden\n\t- [ ] Beds\n\t\t- [ ] \n\t\t- [ ] Sow\n',
      at: 'Beds',
      commands: [tickItsTask],
      becomes: '- [ ] Garden\n\t- [x] Beds\n\t\t- [ ] \n\t\t- [ ] Sow\n',
    },
    {
      steps: 'ticking a tab-indented task and indenting its last subtask at once',
      list: '- [ ] Garden\n\t- [ ] Beds\n\t\t- [ ] \n\t\t- [ ] Sow\n',
      at: 'Sow',
      commands: [
        (state, dispatch) =>
          tab(state, (tr) => {
            const { $from } = tr.selection;
            dispatch?.(tr.setNodeAttribute($from.before(-5), 'checked', true));
          }),
      ],
      becomes: '- [ ] Garden\n\t- [x] Beds\n\t\t- [ ] \n\n\t\t  - [ ] Sow\n',
    },
    ...['-', '2)'].map((marker) => ({
      steps: `ticking above an older checked task with subtasks behind ${marker}`,
      list: `${marker.replace('2', '1')} [ ] Beds\n${marker} [X] &#x20;\n\t- [ ] Sow\n`,
      at: 'Beds',
      commands: [tickItsTask],
      becomes: `${marker.replace('2', '1')} [x] Beds\n${marker} [X] &#x20;\n\t- [ ] Sow\n`,
    })),
    {
      steps: 'ticking an empty task',
      list: '- [ ]  \n- [ ] \n',
      at: '',
      commands: [tickItsTask],
      becomes: '- [x]  \n- [ ] \n',
    },
    {
      steps: 'ticking an empty numbered task with no trailing space',
      list: '2) [ ]\n3) [ ]   \n',
      at: '',
      commands: [tickItsTask],
      becomes: '2) [x]\n3) [ ]   \n',
    },
    {
      steps: 'ticking beside a task from an older editor',
      list: '- [ ] &#x20;\n- [ ] Sow\n',
      at: 'Sow',
      commands: [tickItsTask],
      becomes: '- [ ] &#x20;\n- [x] Sow\n',
    },
    {
      steps: 'ticking a task from an older editor',
      list: '- [ ] &#x20;\n- [ ] &#x20;\n',
      at: '',
      commands: [tickItsTask],
      becomes: '- [x] \n- [ ] &#x20;\n',
    },
    {
      steps: 'typing above a task from an older editor',
      list: '- [ ]\n  - [X] &#x20;\n',
      at: '',
      commands: typing('Dig'),
      becomes: '- [ ] Dig\n  - [X] &#x20;\n',
    },
    {
      steps: 'emptying a task above another task',
      list: '- [ ] Sow\n  - [X]   \n',
      at: 'Sow',
      commands: [deleteItsWords],
      becomes: '- [ ] \n  - [X]   \n',
    },
    {
      steps: 'deleting the text on a task',
      list: '- [ ] Sow\n- [ ]  \n',
      at: 'Sow',
      commands: [deleteItsWords],
      becomes: '- [ ] \n- [ ]  \n',
    },
    {
      steps: 'Enter above children, words',
      list: '- a\n  - b\n  - c\n',
      at: 'a',
      commands: [enter, ...typing('new')],
      becomes: '- a\n- new\n  - b\n  - c\n',
    },
    {
      steps: 'Enter in a list that is indented by two spaces as a whole, the item above removed',
      list: '  - a\n  - b\n    - c\n',
      at: 'a',
      commands: [enter, removeItemAbove, ...typing('new')],
      becomes: '  - new\n- b\n  - c\n',
    },
    {
      steps: 'the words of an indented item deleted, its children joined to the item above',
      list: '  - a\n  - b\n  \t- c\n  \t- d\n  - e\n',
      at: 'b',
      commands: [deleteItsWords, joinItemBackward],
      becomes: '  - a\n    - c\n  \t- d\n  - e\n',
    },
    {
      steps: 'Enter above tab-indented children, words',
      list: '- a\n\t- b\n\t\t- c\n\t\t- d\n',
      at: 'b',
      commands: [enter, ...typing('new')],
      becomes: '- a\n\t- b\n\t- new\n\t  - c\n\t  - d\n',
    },
    {
      steps: 'Enter above a tab-indented child, Shift+Tab, words',
      list: '- a\n\t- b\n\t\t- c\n- d\n',
      at: 'b',
      commands: [enter, shiftTab, ...typing('new')],
      becomes: '- a\n\t- b\n- new\n  - c\n- d\n',
    },
    {
      steps: 'Tab on an item with tab-indented children, its words deleted',
      list: '- a\n- b\n\t- c\n\t- d\n- e\n',
      at: 'b',
      commands: [tab, deleteItsWords],
      becomes: '- a\n\t- - c\n\t  - d\n- e\n',
    },
  ])('$steps: the list keeps its order at every step', ({ list, at, commands, becomes }) => {
    const { doc, xmlFragment, ytext, cleanup } = observed(`x\n\n${list}`);
    const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
    let state = EditorState.create({ doc: page, selection: caretAtEndOf(page, at) });
    const outline = (body: string) => parsedOutline(mdManager.parse(body));

    for (const command of commands) {
      command(state, (tr) => {
        state = state.apply(tr);
        doc.transact(() => {
          updateYFragment(doc, xmlFragment, state.doc, { mapping: new Map(), isOMark: new Map() });
        }, 'alice');
      });
      expect(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).textContent).toBe(
        state.doc.textContent,
      );
      expect(outline(ytext.toString())).toEqual(parsedOutline(state.doc.toJSON()));
    }

    expect(ytext.toString()).toBe(`x\n\n${becomes}`);
    cleanup();
  });

  test.each([
    ['above a subtask indented by four spaces', '> [!NOTE]\n> - [ ] Beds\n>     - [ ] Sow\n'],
    ['above an older empty subtask', '> [!NOTE]\n> - [ ] Beds\n>\t- [x] &#x20;\n'],
    ['inside a list item', '- a\n  > [!NOTE]\n  > - [ ] Beds\n'],
  ])('a space typed in a callout task %s stays on the page', (_place, list) => {
    const { doc, xmlFragment, ytext, cleanup } = observed(`x\n\n${list}`);
    const page = () => yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
    let callout = -1;
    page().descendants((node, pos) => {
      if (node.type.name === 'jsxComponent') callout = pos;
    });
    expect(callout).toBeGreaterThan(-1);

    for (const typed of [' ', 'now']) {
      const before = page();
      const state = EditorState.create({ doc: before, selection: endOfText(before, 'Beds') });
      const { doc: edited } = state.tr
        .setNodeAttribute(callout, 'sourceDirty', true)
        .insertText(typed);
      doc.transact(() => {
        updateYFragment(doc, xmlFragment, edited, { mapping: new Map(), isOMark: new Map() });
      }, 'alice');
      expect(page().textContent).toBe(edited.textContent);
    }

    expect(ytext.toString()).toContain('- [ ] Beds now\n');
    cleanup();
  });

  test.each([
    ['in a component', '<Planner>\n- [ ] &#x20;\n</Planner>\n', '<Planner>\n- [ ] \n</Planner>\n'],
    [
      'in code below a spaced divider',
      '- - -\n\n    sample\n    2) [ ] &#x20;\n',
      '- - -\n\n    sample\n    2) [ ] \n',
    ],
    ['in the words of a paragraph', 'Notes\n2. [ ] &#x20;\n', 'Notes\n2\\. [ ]\n'],
    ...['[![CI](ci.svg)](ci)', '> [!NOTE]\n> Words'].map((above) => [
      `in code below ${JSON.stringify(above)} and a spaced divider`,
      `${above}\n\n- - -\n\n    sample\n    2) [ ] &#x20;\n`,
      `${above}\n\n- - -\n\n    sample\n    2) [ ] \n`,
    ]),
  ])(
    'removing an encoded space from a task example %s reaches the file',
    (_place, was, becomes) => {
      const { doc, xmlFragment, ytext, cleanup } = observed(`x\n\n${was}`);

      populateFragment(doc, xmlFragment, `x\n\n${was.replace('&#x20;', '')}`);

      expect(ytext.toString()).toBe(`x\n\n${becomes}`);
      cleanup();
    },
  );

  test('a one-character insertion in a long paragraph writes only that character', () => {
    const seed = `# Title\n\n${words}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const before = getMetrics();

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(words, typed)),
    );

    expect(getMetrics().mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(1);
    expect(write).toMatchObject({ inserted: 'Z', deleted: 0 });
    expect(write.updateBytes).toBeLessThan(64);
    expect(ytext.toString()).toBe(seed.replace(words, typed));
    cleanup();
  });

  test.each([
    ['behind the first amount', '10$', '10\\$/day, %%ask Bo%% children 5\\$.\n', 0],
    ['in the note', 'Bo', '10\\$, %%ask Bo/day%% children 5\\$.\n', 0],
    ['in the note, half of them there', 'Bo', '10\\$, %%ask Bo/day%% children 5\\$.\n', 2],
  ])(
    'letters a peer types %s stay in place while the last sign of a line gives both amounts a backslash',
    (_place, behind, becomes, arrived) => {
      const seed = '10$, %%ask Bo%% children 5.\n';
      const { doc, xmlFragment, ytext, cleanup } = observed(seed);
      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
      const type = (from: number, to?: number) =>
        peer
          .getText('source')
          .insert(seed.indexOf(behind) + behind.length + from, '/day'.slice(from, to));
      type(0, arrived);
      const first = Y.encodeStateAsUpdate(peer);
      type(arrived);
      const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
      const end = page.content.size - '.'.length - 1;
      const { doc: edited } = EditorState.create({ doc: page }).tr.insertText('$', end);

      doc.transact(() => {
        Y.applyUpdate(doc, first);
        updateYFragment(doc, xmlFragment, edited, { mapping: new Map(), isOMark: new Map() });
      }, 'alice');
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));

      expect(ytext.toString()).toBe(becomes);
      cleanup();
    },
  );

  test('a keystroke in a document with comment blocks lands through the map-driven splice', () => {
    const seed = `%%\n\nhidden\n\n%%\n\n# Title\n\n${words}\n\n<!-- note -->\n\n%% aside %%\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const before = getMetrics();

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(words, typed)),
    );

    const after = getMetrics();
    expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(1);
    expect(
      (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
        (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
    ).toBe(0);
    expect(write).toMatchObject({ inserted: 'Z', deleted: 0 });
    expect(ytext.toString()).toBe(seed.replace(words, typed));
    cleanup();
  });

  test('a keystroke keeps the extra blank lines around comment blocks', () => {
    const seed =
      'Intro.\n\n\n\n%%\n\nhidden\n\n%%\n\n\n\nBody.\n\n\n\n<!-- note -->\n\n\n\nTail.\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);

    populateFragment(doc, xmlFragment, seed.replace('Tail.', 'Tail edited.'));

    expect(ytext.toString()).toBe(seed.replace('Tail.', 'Tail edited.'));
    cleanup();
  });

  test('a one-character deletion in a long paragraph deletes only that character', () => {
    const seed = `# Title\n\n${typed}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(typed, words)),
    );

    expect(write).toMatchObject({ inserted: '', deleted: 1 });
    expect(write.updateBytes).toBeLessThan(64);
    expect(ytext.toString()).toBe(seed.replace(typed, words));
    cleanup();
  });

  test('the incremental-diff fallback writes only the typed character too', () => {
    const seed = `Note.\n\n# Title\n\n${words}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed, offsetlessLeadManager);
    const before = getMetrics();

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(words, typed)),
    );

    const after = getMetrics();
    expect(
      (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
        (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
    ).toBe(1);
    expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(0);
    expect(write).toMatchObject({ inserted: 'Z', deleted: 0 });
    expect(write.updateBytes).toBeLessThan(64);
    expect(ytext.toString()).toBe(seed.replace(words, typed));
    cleanup();
  });

  test.each([
    ['a shared high surrogate', '\u{1F603}'],
    ['a shared low surrogate', '\u{1F200}'],
  ])('replacing an emoji that keeps %s never splits its surrogate pair', (_shared, replacement) => {
    const withEmoji = words.replace('word1500', '\u{1F600}word1500');
    const seed = `# Title\n\n${withEmoji}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const next = seed.replace('\u{1F600}', replacement);

    const write = recordObserverWrite(doc, ytext, () => populateFragment(doc, xmlFragment, next));

    expect(write).toMatchObject({ inserted: replacement, deleted: 2 });
    expect(ytext.toString()).toBe(next);
    cleanup();
  });

  test('typing at the start of a paragraph rewrites the paragraph block', () => {
    const seed = `# Title\n\n${words}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(words, `X${words}`)),
    );

    expect(write).toMatchObject({
      inserted: `\n\nX${words}\n\n`,
      deleted: words.length + 4,
    });
    expect(ytext.toString()).toBe(seed.replace(words, `X${words}`));
    cleanup();
  });

  test('typing at the very start of the document rewrites the first block', () => {
    const seed = `${words}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, `X${seed}`),
    );

    expect(write.inserted).toContain(`X${words}`);
    expect(ytext.toString()).toBe(`X${seed}`);
    cleanup();
  });

  test('deleting across a paragraph break rewrites the joined blocks', () => {
    const seed = '# Title\n\nFirst half.\n\nXSecond half.\n\nTail paragraph.\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const next = '# Title\n\nFirst half.Second half.\n\nTail paragraph.\n';

    const write = recordObserverWrite(doc, ytext, () => populateFragment(doc, xmlFragment, next));

    expect(write.inserted).toContain('First half.Second half.');
    expect(ytext.toString()).toBe(next);
    cleanup();
  });

  test('joining two paragraphs rewrites the joined blocks', () => {
    const seed = '# Title\n\nFirst half.\n\nSecond half.\n\nTail paragraph.\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const next = '# Title\n\nFirst half.Second half.\n\nTail paragraph.\n';

    const write = recordObserverWrite(doc, ytext, () => populateFragment(doc, xmlFragment, next));

    expect(write.inserted).toContain('First half.Second half.');
    expect(ytext.toString()).toBe(next);
    cleanup();
  });
});

describe('the incremental-diff fallback writes the edited fragment when lines repeat', () => {
  function observed(seed: string, manager: MarkdownManager = mdManager) {
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: manager,
      schema,
    });
    doc.transact(() => {
      composeAndWriteRawBody(doc, seed, 'agent');
    }, AGENT_WRITE_ORIGIN);
    expect(ytext.toString()).toBe(seed);
    return { doc, xmlFragment, ytext, cleanup };
  }

  function fragmentMarkdown(xmlFragment: Y.XmlFragment): string {
    return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON());
  }

  test('a block moved below two blocks that end with its text lands once, in a document with an offset-less block', () => {
    const seed = 'Note.\n\ndone\n\nundone\n\nundone\n';
    const next = 'Note.\n\nundone\n\nundone\n\ndone\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed, offsetlessLeadManager);
    const before = getMetrics();

    populateFragment(doc, xmlFragment, next);

    const after = getMetrics();
    expect(
      (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
        (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
    ).toBe(1);
    expect(ytext.toString()).toBe(next);
    expect(fragmentMarkdown(xmlFragment)).toBe(next);
    cleanup();
  });

  test('one drain that deletes the trailing line break along with other edits reaches Y.Text', () => {
    const seed = 'Draft\n\nFinal\n\nDraft\n\n';
    const next = 'Final\n\nFinal\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const before = getMetrics();

    const write = recordObserverWrite(doc, ytext, () => populateFragment(doc, xmlFragment, next));

    expect(getMetrics().mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(0);
    expect(write).toMatchObject({ inserted: 'Final\n', deleted: 14 });
    expect(ytext.toString()).toBe(next);
    expect(fragmentMarkdown(xmlFragment)).toBe(next);
    cleanup();
  });
});

describe('the in-sync residual merge lands the map-driven splice', () => {
  test('deleting an empty item from an indented list keeps the untouched item bytes', () => {
    const seed = 'x\n\n  -\n  - [a](b)\n\nWrapped\n';
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
    doc.transact(() => {
      composeAndWriteRawBody(doc, seed, 'agent');
    }, AGENT_WRITE_ORIGIN);
    expect(ytext.toString()).toBe(seed);
    const blocks = xmlFragment.toArray() as Y.XmlElement[];
    const tail = blocks[blocks.length - 1]?.get(0);
    if (!(tail instanceof Y.XmlText)) throw new Error('Expected the tail paragraph text');
    doc.transact(() => tail.insert(tail.length, '!'), 'alice');
    expect(ytext.toString()).toBe('x\n\n  -\n  - [a](b)\n\nWrapped!\n');
    const list = blocks.find((block) => block.nodeName === 'list');
    if (!list) throw new Error('Expected the indented list');
    expect(list.length).toBe(2);
    const before = getMetrics();

    doc.transact(() => list.delete(0, 1), 'alice');

    const after = getMetrics();
    expect(ytext.toString()).toBe('x\n\n  - [a](b)\n\nWrapped!\n');
    expect(after.observerAResidualMergeRuns - before.observerAResidualMergeRuns).toBe(1);
    expect(
      after.observerAResidualMergeSpliceLanded - before.observerAResidualMergeSpliceLanded,
    ).toBe(1);
    expect(after.observerAResidualMergeSpliceUnavailable).toEqual(
      before.observerAResidualMergeSpliceUnavailable,
    );
    cleanup();
  });
});

const TASKS = `| Task | Owner | Status |
| --- | --- | --- |
| Prep | Ada |
| Draft |
| Plan | Dima | First |
| Total |
`;
const TASKS_WITH_TASK_LAST = `| Owner | Status | Task |
| --- | --- | --- |
| Ada |  | Prep |
|  |  | Draft |
| Dima | First | Plan |
|  |  | Total |
`;
const COMPACT = '|a|b|c|\n|-|:-:|-|\n|1|2|\n|3|\n|1|1|1|\n';
const TABS =
  '<Tabs>\n  <Tab label="One">\n\n  - one\n\n  </Tab>\n  <Tab label="Two">\n\n  - two\n\n  </Tab>\n</Tabs>';
const UNUSUAL_SPELLING = '# Tight\nText *star* __under__\n\n* a\n* b\n\n~~~js\nlet a;\n~~~\n';

test.for([
  {
    edit: 'a column moves in a table with short rows',
    page: TASKS,
    edited: TASKS_WITH_TASK_LAST,
    saved: TASKS_WITH_TASK_LAST,
  },
  {
    edit: 'a column moves on a page with its own spelling around the table',
    page: `${UNUSUAL_SPELLING}\n${TASKS}\n1) one\n2) two\n`,
    edited: `${UNUSUAL_SPELLING}\n${TASKS_WITH_TASK_LAST}\n1) one\n2) two\n`,
    saved: `${UNUSUAL_SPELLING}\n${TASKS_WITH_TASK_LAST}\n1) one\n2) two\n`,
  },
  {
    edit: 'a column moves on a page with Windows line endings',
    page: `Before\n\n${TASKS}\nAfter\n`.replaceAll('\n', '\r\n'),
    edited: `Before\n\n${TASKS_WITH_TASK_LAST}\nAfter\n`,
    saved: `Before\n\n${TASKS_WITH_TASK_LAST}\nAfter\n`.replaceAll('\n', '\r\n'),
  },
  {
    edit: 'a column moves and a word is typed after other blocks',
    page: `${TASKS}\n${UNUSUAL_SPELLING}\nLast words\n`,
    edited: `${TASKS_WITH_TASK_LAST}\n${UNUSUAL_SPELLING}\nLast new words\n`,
    saved: `${TASKS_WITH_TASK_LAST}\n${UNUSUAL_SPELLING}\nLast new words\n`,
  },
  {
    edit: 'a column moves and an empty line is added at the end',
    page: `${TASKS}\n${COMPACT}`,
    edited: `${TASKS_WITH_TASK_LAST}\n${COMPACT}\n\n`,
    saved: `${TASKS_WITH_TASK_LAST}\n${COMPACT.replace('|1|2|', '|1|2|  |').replace('|3|', '|3|  |  |')}\n\n`,
  },
  {
    edit: 'a compact table with short rows is deleted',
    page: `Before\n\n${COMPACT}\nAfter\n`,
    edited: 'Before\n\nAfter\n',
    saved: 'Before\n\nAfter\n',
  },
  {
    edit: 'a compact table with short rows is deleted below a link with its own spelling',
    page: `[*Guide*](guide.md) stays.\n\n${COMPACT}\nAfter\n`,
    edited: '[*Guide*](guide.md) stays.\n\nAfter\n',
    saved: '*[Guide](guide.md)* stays.\n\nAfter\n',
  },
  {
    edit: 'a word is typed right below tabs with indented closing tags',
    page: `---\ntitle: Tips\n---\n\n${TABS}\n\nMiddle words.\n\nLast words.\n`,
    edited: `${TABS}\n\nMiddle new words.\n\nLast words.\n`,
    saved: `---\ntitle: Tips\n---\n\n${TABS}\n\nMiddle new words.\n\nLast words.\n`,
  },
  {
    edit: 'a word is typed after empty lines below tabs with indented closing tags',
    page: `${TABS}\n\n\n\nMiddle words.\n\nLast words.\n`,
    edited: `${TABS}\n\n\n\nMiddle new words.\n\nLast words.\n`,
    saved: `${TABS}\n\n\n\nMiddle new words.\n\nLast words.\n`,
  },
  {
    edit: 'a line with a bold link is deleted',
    page: 'Before\n\n[**Guide**](guide.md) stays.\n\nAfter\n',
    edited: 'Before\n\nAfter\n',
    saved: 'Before\n\nAfter\n',
  },
  {
    edit: 'the words of the last line, which has a bold link, are deleted',
    page: 'Before\n\n[**Guide**](guide.md) stays.\n',
    edited: 'Before\n\n',
    saved: 'Before\n\n',
  },
])(
  'the page and its Markdown keep what one person did when $edit',
  ({ page, edited, saved }, { onTestFinished }) => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    onTestFinished(() => doc.destroy());
    doc.transact(() => {
      composeAndWriteRawBody(doc, page, 'file-watcher');
    }, FILE_WATCHER_ORIGIN);
    onTestFinished(setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema }));
    const before = getMetrics();

    doc.transact(() => populateFragment(doc, xmlFragment, edited), 'alice');

    expect(ytext.toString()).toBe(saved);
    expect(
      mdManager.serialize(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON()),
    ).toBe(mdManager.serialize(schema.nodeFromJSON(mdManager.parse(edited)).toJSON()));
    const after = getMetrics();
    expect(after.bridgeMergeContentLoss).toBe(before.bridgeMergeContentLoss);
    expect(after.observerAResidualMergeSpliceUnavailable).toEqual(
      before.observerAResidualMergeSpliceUnavailable,
    );
  },
);

test.for([
  {
    name: 'a bold link between letters',
    typedIn: 'First.',
    block: '请参考[**文档**](https://example.com/doc)了解更多。',
  },
  {
    name: 'an escaped quote in a code block title',
    typedIn: 'First.',
    block: '```js title="a\\\\"\nx\n```',
  },
  { name: 'tabs with indented closing tags', typedIn: 'Last.', block: TABS },
  {
    name: 'words below a callout with an indented closing tag',
    typedIn: 'Last.',
    block: '<Callout type="tip">\n\n- one\n- two\n\n  </Callout>\n\n\n\nMiddle words.',
  },
])('typing in "$typedIn" leaves $name as written', ({ block, typedIn }, { onTestFinished }) => {
  const seed = `First.\n\nabout ~50 <a href="x" target="_blank">a</a>\n\n${block}\n\nLast.\n`;
  const { doc, xmlFragment, ytext } = createTestDoc();
  onTestFinished(() => doc.destroy());
  onTestFinished(setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema }));
  doc.transact(() => {
    composeAndWriteRawBody(doc, seed, 'agent');
  }, AGENT_WRITE_ORIGIN);
  const text = xmlTextContaining(xmlFragment, typedIn);

  for (const typed of ' ok') doc.transact(() => text.insert(text.length, typed), 'alice');

  expect(ytext.toString()).toBe(seed.replace(typedIn, `${typedIn} ok`));
});

test.for([
  { name: 'lands without a page limit', refused: false },
  { name: 'is not counted as applied when refused', refused: true },
])('a residual splice $name', ({ refused }, { onTestFinished }) => {
  const seed = 'x\n\n  -\n  - [a](b)\n\nWrapped\n';
  const { doc, xmlFragment, ytext } = createTestDoc();
  onTestFinished(() => doc.destroy());
  const losses: LossCaptureEventInput[] = [];
  const cleanup = setupServerObservers({
    doc,
    xmlFragment,
    ytext,
    mdManager,
    schema,
    ...(refused && { maxMergedSourceBytes: seed.length + 1 }),
    lossRing: {
      record: async (event) => {
        losses.push(event);
      },
    },
  });
  onTestFinished(cleanup);
  doc.transact(() => {
    composeAndWriteRawBody(doc, seed, 'agent');
  }, AGENT_WRITE_ORIGIN);
  const tail = xmlFragment.get(xmlFragment.length - 1);
  if (!(tail instanceof Y.XmlElement)) throw new Error('missing paragraph');
  const text = tail.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('missing text');
  doc.transact(() => text.insert(text.length, '!'), 'alice');
  const current = seed.replace('Wrapped', 'Wrapped!');
  expect(ytext.toString()).toBe(current);
  const list = xmlFragment.get(1);
  if (!(list instanceof Y.XmlElement)) throw new Error('missing list');
  const before = getMetrics();
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('OK_RETHROW_BRIDGE_LOSS', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  doc.transact(() => {
    list.delete(0, 1);
    text.insert(text.length, ' An extra sentence.');
  }, 'alice');
  const after = getMetrics();
  const landed =
    after.observerAResidualMergeSpliceLanded - before.observerAResidualMergeSpliceLanded;
  const pageRefusals = losses.filter((loss) => loss.which === 'page-limit');
  if (refused) {
    expect(pageRefusals).toHaveLength(1);
    expect(ytext.toString()).toBe(current);
    expect(after.mapDrivenSpliceApplied).toBe(before.mapDrivenSpliceApplied);
    expect(landed).toBe(0);
  } else {
    expect(pageRefusals).toHaveLength(0);
    expect(ytext.toString()).not.toBe(current);
    expect(landed).toBe(1);
  }
});

test('repeated page refusals leave source edits live in the editor', ({ onTestFinished }) => {
  const seed = 'x\n\n  -\n  - [a](b)\n\nWrapped\n';
  const { doc, xmlFragment, ytext } = createTestDoc();
  onTestFinished(() => doc.destroy());
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('OK_RETHROW_BRIDGE_LOSS', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const losses: LossCaptureEventInput[] = [];
  const cleanup = setupServerObservers({
    doc,
    xmlFragment,
    ytext,
    mdManager,
    schema,
    maxMergedSourceBytes: seed.length + 1,
    lossRing: {
      record: async (event) => {
        losses.push(event);
      },
    },
  });
  onTestFinished(cleanup);
  doc.transact(() => {
    composeAndWriteRawBody(doc, seed, 'agent');
  }, AGENT_WRITE_ORIGIN);
  const current = seed.replace('Wrapped', 'Wrapped!');
  populateFragment(doc, xmlFragment, current);
  expect(ytext.toString()).toBe(current);
  for (let i = 0; i < 10; i++) {
    populateFragment(doc, xmlFragment, current.replace('Wrapped!', 'Wrapped! More text.'));
    expect(ytext.toString()).toBe(current);
  }
  expect(losses.filter((loss) => loss.which === 'page-limit')).toHaveLength(10);
  expect.soft(losses.filter((loss) => loss.event === 'backstop-trip')).toHaveLength(0);
  ytext.delete(current.indexOf('!'), 1);
  expect(ytext.toString()).toBe(seed);
  expect(
    yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).eq(
      schema.nodeFromJSON(mdManager.parse(seed)),
    ),
  ).toBe(true);
});
