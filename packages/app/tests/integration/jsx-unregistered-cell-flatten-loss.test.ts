import type { JSONContent } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { describe, expect, test } from 'vitest';
import { mdManager, schema } from './test-harness';

const DROP_EVENT = 'table-cell-flatten-dropped-block';

const TABLE_MD = '| a | b |\n| - | - |\n| c | d |\n';

const SELF_CLOSING_COMPONENT_MD = '<CustomWidget foo="bar" />';
const INTERIOR_COMPONENT_MD = '<CustomWidget>\n\ninside\n\n</CustomWidget>\n';

function parseComponentJson(md: string): JSONContent {
  const parsed = mdManager.parse(md) as JSONContent;
  let found: JSONContent | null = null;
  const walk = (node: JSONContent): void => {
    if (found) return;
    if (node.type === 'jsxComponent') {
      found = node;
      return;
    }
    node.content?.forEach(walk);
  };
  walk(parsed);
  if (!found) throw new Error(`no jsxComponent parsed from markdown: ${md}`);
  return found;
}

function tableDocWithComponentInFirstCell(componentMd: string): PmNode {
  const json = mdManager.parse(TABLE_MD) as JSONContent;
  const component = parseComponentJson(componentMd);
  let injected = false;
  const walk = (node: JSONContent): void => {
    if (injected) return;
    if (node.type === 'tableCell') {
      node.content = [...(node.content ?? []), component];
      injected = true;
      return;
    }
    node.content?.forEach(walk);
  };
  walk(json);
  if (!injected) throw new Error('parsed table had no tableCell to inject into');
  return schema.nodeFromJSON(json);
}

function componentInCell(doc: PmNode): PmNode | null {
  let found: PmNode | null = null;
  doc.descendants((node, _pos, parent) => {
    if (found) return false;
    if (node.type.name === 'jsxComponent' && parent?.type.name === 'tableCell') {
      found = node;
      return false;
    }
    return true;
  });
  return found;
}

function serializeCapturingWarns(doc: PmNode): { md: string; warns: string[] } {
  const warns: string[] = [];
  const orig = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(' '));
  };
  try {
    return { md: mdManager.serialize(doc.toJSON()), warns };
  } finally {
    console.warn = orig;
  }
}

describe('a component in a table cell drops on serialize', () => {
  const baselineMd = mdManager.serialize(schema.nodeFromJSON(mdManager.parse(TABLE_MD)).toJSON());

  test('a self-closing component in a cell serializes to nothing plus a drop warn', () => {
    const doc = tableDocWithComponentInFirstCell(SELF_CLOSING_COMPONENT_MD);

    const comp = componentInCell(doc);
    expect(comp?.attrs.componentName).toBe('CustomWidget');
    expect(comp?.childCount).toBe(0);

    const { md, warns } = serializeCapturingWarns(doc);

    expect(md).not.toContain('CustomWidget');
    expect(md).not.toContain('foo');
    expect(md).toBe(baselineMd);
    expect(md).toContain('| c | d |');

    const drops = warns.map((w) => tryParseDrop(w)).filter((d): d is DropWarn => d !== null);
    expect(drops).toContainEqual({ event: DROP_EVENT, nodeType: 'mdxJsxFlowElement' });
  });

  test('a component with interior content in a cell drops the interior too', () => {
    const doc = tableDocWithComponentInFirstCell(INTERIOR_COMPONENT_MD);

    const comp = componentInCell(doc);
    expect(comp?.attrs.componentName).toBe('CustomWidget');
    expect(comp?.textContent).toBe('inside');

    const { md, warns } = serializeCapturingWarns(doc);

    expect(md).not.toContain('CustomWidget');
    expect(md).not.toContain('inside');
    expect(md).toBe(baselineMd);

    const drops = warns.map((w) => tryParseDrop(w)).filter((d): d is DropWarn => d !== null);
    expect(drops).toContainEqual({ event: DROP_EVENT, nodeType: 'mdxJsxFlowElement' });
  });
});

interface DropWarn {
  event: string;
  nodeType: string;
}

function tryParseDrop(line: string): DropWarn | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'event' in parsed &&
      'nodeType' in parsed &&
      typeof (parsed as Record<string, unknown>).event === 'string' &&
      typeof (parsed as Record<string, unknown>).nodeType === 'string'
    ) {
      const { event, nodeType } = parsed as { event: string; nodeType: string };
      return { event, nodeType };
    }
  } catch {}
  return null;
}
