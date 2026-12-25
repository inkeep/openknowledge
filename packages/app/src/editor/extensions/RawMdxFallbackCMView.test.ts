/**
 * Nested CodeMirror sync math: `computeChange`'s minimal diffs, the `shouldEscapeNestedCM`
 * boundary predicate, and `computeCMSelectionForwarding`, the PM-to-CM selection mirror decision
 * (precedent #selection-as-plugin-state, selection state as typed PM PluginState).
 */

import { EditorState as CMEditorState } from '@codemirror/state';
import type { EditorView as CMEditorView } from '@codemirror/view';
import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { describe, expect, test } from 'vitest';
import {
  blurOutcome,
  computeChange,
  computeCMSelectionForwarding,
  shouldEscapeNestedCM,
  tryParseUpgrade,
} from './RawMdxFallbackCMView';

function makeCMView(doc: string, selPos: number | { anchor: number; head: number }): CMEditorView {
  const selection =
    typeof selPos === 'number'
      ? { anchor: selPos, head: selPos }
      : { anchor: selPos.anchor, head: selPos.head };
  const state = CMEditorState.create({ doc, selection });
  return { state } as unknown as CMEditorView;
}

const pmSchema = getSchema(sharedExtensions);

function fallbackNode(source: string): PMNode {
  return pmSchema.node(
    'rawMdxFallback',
    { reason: 'test fixture' },
    source ? [pmSchema.text(source)] : [],
  );
}

function docWithFallback(source: string): PMNode {
  return pmSchema.node('doc', null, [fallbackNode(source)]);
}

describe('computeChange', () => {
  test.each([
    ['nothing', 'hello', 'hello', null],
    ['text added at the end', 'hello', 'hello world', { from: 5, to: 5, text: ' world' }],
    ['text added at the start', 'world', 'hello world', { from: 0, to: 0, text: 'hello ' }],
    ['a letter doubled', 'helo', 'hello', { from: 3, to: 3, text: 'l' }],
    ['a doubled letter removed', 'hello', 'helo', { from: 3, to: 4, text: '' }],
    [
      'a line between others',
      '<Callout>\nfirst\n</Callout>',
      '<Callout>\nsecond\n</Callout>',
      { from: 10, to: 15, text: 'second' },
    ],
    ['everything', 'abc', 'xyz', { from: 0, to: 3, text: 'xyz' }],
    ['all text removed', 'hello', '', { from: 0, to: 5, text: '' }],
  ])('changes only what differs: %s', (_what, before, after, change) => {
    expect(computeChange(before, after)).toEqual(change);
  });
});

describe('shouldEscapeNestedCM', () => {
  const LINES = 'hello\nworld\n!';
  test.each([
    ['Left at the start', 'hello', 0, 'char', -1, true],
    ['Left inside', 'hello', 3, 'char', -1, false],
    ['Left at the end', 'hello', 5, 'char', -1, false],
    ['Right at the end', 'hello', 5, 'char', 1, true],
    ['Right inside', 'hello', 3, 'char', 1, false],
    ['Right at the start', 'hello', 0, 'char', 1, false],
    ['Up on the first line', LINES, 3, 'line', -1, true],
    ['Up on the second line', LINES, 8, 'line', -1, false],
    ['Down on the last line', LINES, 13, 'line', 1, true],
    ['Down on the second line', LINES, 8, 'line', 1, false],
    ['Down in an empty box', '', 0, 'line', 1, true],
    ['Left with text selected from the start', 'hello', { anchor: 0, head: 3 }, 'char', -1, false],
    ['Right with text selected to the end', 'hello', { anchor: 3, head: 5 }, 'char', 1, false],
  ] as const)('%s leaves the box: %s', (_key, text, caret, unit, direction, leaves) => {
    expect(shouldEscapeNestedCM(makeCMView(text, caret), unit, direction)).toBe(leaves);
  });
});

describe('computeCMSelectionForwarding', () => {
  const doc = docWithFallback('hello');
  const NODE_POS = 0;
  const NODE_SIZE = 7;
  const CM_DOC_LEN = 5;

  describe('NodeSelection ON this exact node', () => {
    test('CM lacks focus → returns {kind: "focus"}', () => {
      const pmSel = NodeSelection.create(doc, NODE_POS);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: NODE_POS,
        nodeSize: NODE_SIZE,
        cmDocLen: CM_DOC_LEN,
        cmSel: { anchor: 0, head: 0 },
        cmHasFocus: false,
      });
      expect(action).toEqual({ kind: 'focus' });
    });

    test('CM already has focus → returns {kind: "noop"} (avoid re-dispatch)', () => {
      const pmSel = NodeSelection.create(doc, NODE_POS);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: NODE_POS,
        nodeSize: NODE_SIZE,
        cmDocLen: CM_DOC_LEN,
        cmSel: { anchor: 2, head: 2 },
        cmHasFocus: true,
      });
      expect(action).toEqual({ kind: 'noop' });
    });
  });

  describe('NodeSelection on a different node', () => {
    test('PM selects a different rawMdxFallback → returns noop for this one', () => {
      const d = pmSchema.node('doc', null, [fallbackNode('first'), fallbackNode('second')]);
      const pmSel = NodeSelection.create(d, 7);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: 0,
        nodeSize: 7,
        cmDocLen: 5,
        cmSel: { anchor: 0, head: 0 },
        cmHasFocus: false,
      });
      expect(action).toEqual({ kind: 'noop' });
    });
  });

  describe("TextSelection inside this node's content range", () => {
    test('cursor at content start → returns selection {anchor:0, head:0}', () => {
      const pmSel = TextSelection.create(doc, 1);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: NODE_POS,
        nodeSize: NODE_SIZE,
        cmDocLen: CM_DOC_LEN,
        cmSel: { anchor: 3, head: 3 },
        cmHasFocus: false,
      });
      expect(action).toEqual({ kind: 'selection', anchor: 0, head: 0 });
    });

    test('cursor at content end → returns selection at cmDocLen', () => {
      const pmSel = TextSelection.create(doc, 6);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: NODE_POS,
        nodeSize: NODE_SIZE,
        cmDocLen: CM_DOC_LEN,
        cmSel: { anchor: 0, head: 0 },
        cmHasFocus: false,
      });
      expect(action).toEqual({ kind: 'selection', anchor: 5, head: 5 });
    });

    test('range selection inside content → returns selection with both anchor/head offset', () => {
      const pmSel = TextSelection.create(doc, 2, 5);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: NODE_POS,
        nodeSize: NODE_SIZE,
        cmDocLen: CM_DOC_LEN,
        cmSel: { anchor: 0, head: 0 },
        cmHasFocus: false,
      });
      expect(action).toEqual({ kind: 'selection', anchor: 1, head: 4 });
    });

    test('CM selection already matches + has focus → returns noop', () => {
      const pmSel = TextSelection.create(doc, 3);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: NODE_POS,
        nodeSize: NODE_SIZE,
        cmDocLen: CM_DOC_LEN,
        cmSel: { anchor: 2, head: 2 },
        cmHasFocus: true,
      });
      expect(action).toEqual({ kind: 'noop' });
    });

    test('CM selection matches but lacks focus → returns selection (to trigger focus)', () => {
      const pmSel = TextSelection.create(doc, 3);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: NODE_POS,
        nodeSize: NODE_SIZE,
        cmDocLen: CM_DOC_LEN,
        cmSel: { anchor: 2, head: 2 },
        cmHasFocus: false,
      });
      expect(action).toEqual({ kind: 'selection', anchor: 2, head: 2 });
    });
  });

  describe("TextSelection outside this node's content range", () => {
    const d2 = pmSchema.node('doc', null, [
      pmSchema.node('paragraph', null, [pmSchema.text('outside')]),
      fallbackNode('inside'),
    ]);

    test('PM selection in preceding paragraph → returns noop for fallback', () => {
      const pmSel = TextSelection.create(d2, 3);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: 9,
        nodeSize: 8,
        cmDocLen: 6,
        cmSel: { anchor: 0, head: 0 },
        cmHasFocus: false,
      });
      expect(action).toEqual({ kind: 'noop' });
    });
  });

  describe('Offset clamping (defense against stale PM range under concurrent edit)', () => {
    test('PM offset > cmDocLen → clamped to cmDocLen', () => {
      const pmSel = TextSelection.create(doc, 6);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: NODE_POS,
        nodeSize: NODE_SIZE,
        cmDocLen: 3,
        cmSel: { anchor: 0, head: 0 },
        cmHasFocus: false,
      });
      expect(action).toEqual({ kind: 'selection', anchor: 3, head: 3 });
    });

    test('PM anchor negative (synthetic) → clamped to 0', () => {
      const pmSel = TextSelection.create(doc, 1);
      const action = computeCMSelectionForwarding({
        pmSel,
        nodePos: 5,
        nodeSize: 3,
        cmDocLen: 10,
        cmSel: { anchor: 5, head: 5 },
        cmHasFocus: false,
      });
      expect(action).toEqual({ kind: 'noop' });
    });
  });
});

describe('tryParseUpgrade', () => {
  const upgradeSchema = getSchema(sharedExtensions);

  test('valid MDX for registered component → returns one-element array with that jsxComponent', () => {
    const source = '<Callout type="info">\n\nhello\n\n</Callout>';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).not.toBeNull();
    expect(result).toHaveLength(1);
    expect(result?.[0].type.name).toBe('jsxComponent');
    expect(result?.[0].attrs.componentName).toBe('Callout');
  });

  test('valid MDX for unregistered component → returns its source block (the blur caller keeps or relabels it)', () => {
    const source = '<UnknownWidget foo="bar">\n\nbody\n\n</UnknownWidget>';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).toHaveLength(1);
    expect(result?.[0].type.name).toBe('rawMdxFallback');
    expect(result?.[0].attrs.reason).toBe('Unregistered component: UnknownWidget');
    expect(result?.[0].textContent).toBe(source);
  });

  test('plain paragraph text → returns [paragraph]', () => {
    const source = 'just a paragraph';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).not.toBeNull();
    expect(result?.[0].type.name).toBe('paragraph');
  });

  test('tag mismatch → parse yields rawMdxFallback → returns null (no-op)', () => {
    const source = '<Foo>text</Bar>';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).toBeNull();
  });

  test('empty source → returns [empty paragraph]', () => {
    const source = '';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).not.toBeNull();
    expect(result?.[0].type.name).toBe('paragraph');
  });

  test('multi-block source (headings + paragraphs) → returns all blocks', () => {
    const source = '# Heading\n\nFirst paragraph.\n\nSecond paragraph.';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).not.toBeNull();
    expect(result).toHaveLength(3);
    expect(result?.[0].type.name).toBe('heading');
    expect(result?.[1].type.name).toBe('paragraph');
    expect(result?.[2].type.name).toBe('paragraph');
  });

  test('multi-block with one jsxComponent and one paragraph → returns both', () => {
    const source = '<Callout type="info">\n\nhello\n\n</Callout>\n\nExtra paragraph.';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).not.toBeNull();
    expect(result).toHaveLength(2);
    expect(result?.[0].type.name).toBe('jsxComponent');
    expect(result?.[0].attrs.componentName).toBe('Callout');
    expect(result?.[1].type.name).toBe('paragraph');
  });

  test('multi-block with one fallback among valid blocks → returns null', () => {
    const source = '# Valid heading\n\n<Foo>still broken</Bar>\n\nTrailing para.';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).toBeNull();
  });

  test('nested unregistered compound with valid MDX → returns one source block for the outer component', () => {
    const source = '<Cards>\n\n<Card title="Foo" />\n\n</Cards>';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).toHaveLength(1);
    expect(result?.[0].type.name).toBe('rawMdxFallback');
    expect(result?.[0].attrs.reason).toBe('Unregistered component: Cards');
    expect(result?.[0].textContent).toBe(source);
  });

  test('heading source → returns [heading]', () => {
    const source = '## A heading';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).not.toBeNull();
    expect(result?.[0].type.name).toBe('heading');
  });

  test('fenced code block → returns [code-like node]', () => {
    const source = '```typescript\nconst x = 1;\n```';
    const result = tryParseUpgrade(source, upgradeSchema);
    expect(result).not.toBeNull();
    expect(result?.[0].type.name).toMatch(/code/i);
  });

  test('schema.nodeFromJSON throw → returns null and logs structured event', () => {
    const throwingSchema = {
      nodeFromJSON(_json: unknown): never {
        throw new RangeError("Invalid content for node 'paragraph'");
      },
    } as unknown as typeof upgradeSchema;

    const originalWarn = console.warn;
    const warnCalls: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args.map((a) => String(a)).join(' '));
    };
    try {
      const result = tryParseUpgrade('# Heading\n\nhello', throwingSchema);
      expect(result).toBeNull();
      expect(warnCalls.length).toBeGreaterThan(0);
      const event = warnCalls.find((c) => c.includes('raw-mdx-upgrade-failure'));
      expect(event).toBeDefined();
      expect(event).toContain('Invalid content for node');
    } finally {
      console.warn = originalWarn;
    }
  });
});

describe('blurOutcome', () => {
  const schema = getSchema(sharedExtensions);
  const parseError = 'Expected a closing tag for `<Foo>`';
  const renderError = 'Render error in <Callout>: boom';
  const callout = '<Callout type="info">\n\nhello\n\n</Callout>';

  test('a lone unregistered component whose box already says so is kept as is', () => {
    const source = '<UnknownWidget foo="bar">\n\nbody\n\n</UnknownWidget>';
    expect(
      blurOutcome({
        source,
        reason: 'Unregistered component: UnknownWidget',
        failedToRender: false,
        schema,
      }),
    ).toEqual({ kind: 'keep' });
  });

  test('a parse error fixed into a lone unregistered component is relabelled, not swapped', () => {
    expect(
      blurOutcome({
        source: '<Foo>\n\ntext\n\n</Foo>',
        reason: parseError,
        failedToRender: false,
        schema,
      }),
    ).toEqual({ kind: 'relabel', reason: 'Unregistered component: Foo' });
  });

  test('a registered component wrapping an unregistered one upgrades to the shape a load gives', () => {
    const outcome = blurOutcome({
      source: '<Callout type="info">\n\n<UnknownWidget />\n\n</Callout>',
      reason: parseError,
      failedToRender: false,
      schema,
    });
    expect(outcome.kind).toBe('upgrade');
    if (outcome.kind !== 'upgrade') return;
    expect(outcome.blocks.map((block) => block.attrs.componentName)).toEqual(['Callout']);
    const children: Array<{ type: string; text: string }> = [];
    outcome.blocks[0].forEach((child) => {
      children.push({ type: child.type.name, text: child.textContent });
    });
    expect(children).toEqual([{ type: 'rawMdxFallback', text: '<UnknownWidget />' }]);
  });

  test('an unregistered component beside other blocks upgrades all of them', () => {
    const outcome = blurOutcome({
      source: '# Heading\n\n<UnknownWidget />\n\nTrailing para.',
      reason: parseError,
      failedToRender: false,
      schema,
    });
    expect(outcome.kind).toBe('upgrade');
    if (outcome.kind !== 'upgrade') return;
    expect(outcome.blocks.map((block) => block.type.name)).toEqual([
      'heading',
      'rawMdxFallback',
      'paragraph',
    ]);
  });

  test('a render error box still holding the source that failed to render is kept', () => {
    expect(
      blurOutcome({ source: callout, reason: renderError, failedToRender: true, schema }),
    ).toEqual({ kind: 'keep' });
  });

  test('a render error box whose source has changed since it failed to render upgrades', () => {
    const outcome = blurOutcome({
      source: callout,
      reason: renderError,
      failedToRender: false,
      schema,
    });
    expect(outcome.kind).toBe('upgrade');
  });

  test('source that still does not parse is kept', () => {
    expect(
      blurOutcome({
        source: '<Foo>text</Bar>',
        reason: parseError,
        failedToRender: false,
        schema,
      }),
    ).toEqual({ kind: 'keep' });
  });
});
