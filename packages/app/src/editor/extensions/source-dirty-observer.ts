import { Extension } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Mapping } from '@tiptap/pm/transform';
import { isUserIntentOrigin } from './autonomous-fragment-edit.ts';
import { editsParagraphText } from './edits-paragraph-text';

export const sourceDirtyPluginKey = new PluginKey('sourceDirty');

export const SourceDirtyObserver = Extension.create({
  name: 'sourceDirtyObserver',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: sourceDirtyPluginKey,
        appendTransaction(transactions, oldState, newState) {
          if (!transactions.some((tr) => tr.docChanged && isUserIntentOrigin(tr))) return null;
          if (transactions.length === 1 && editsParagraphText(transactions[0])) return null;

          const combinedMapping = new Mapping();
          for (const tr of transactions) {
            combinedMapping.appendMapping(tr.mapping);
          }
          const invertedMapping = combinedMapping.invert();

          const updates: Array<{ pos: number }> = [];
          let unchangedBefore: Map<string, PMNode[]> | undefined;

          newState.doc.descendants((node, pos) => {
            if (node.type.name !== 'jsxComponent') return;
            if (node.attrs.sourceDirty) return;

            const oldPos = invertedMapping.map(pos);
            const oldNode = oldState.doc.nodeAt(oldPos);

            const isFreshInsert =
              oldNode?.type.name !== 'jsxComponent' ||
              oldNode.attrs.sourceRaw !== node.attrs.sourceRaw;
            const hasAuthoritativeSource =
              typeof node.attrs.sourceRaw === 'string' && node.attrs.sourceRaw.length > 0;
            if (isFreshInsert && hasAuthoritativeSource) {
              unchangedBefore ??= unchangedComponentsBySource(oldState.doc);
              const sameSource = unchangedBefore.get(node.attrs.sourceRaw);
              if (sameSource && !sameSource.some((old) => holdsTheSameText(old, node))) {
                updates.push({ pos });
              }
              return;
            }

            if (!oldNode) {
              if (node.content.size > 0 || Object.keys(node.attrs.props ?? {}).length > 0) {
                updates.push({ pos });
              }
              return;
            }

            if (oldNode.type.name !== 'jsxComponent') {
              updates.push({ pos });
              return;
            }

            const propsChanged = !deepEqual(oldNode.attrs.props, node.attrs.props);
            const contentChanged =
              !oldNode.content.eq(node.content) &&
              !withoutColumnWidths(oldNode).content.eq(withoutColumnWidths(node).content);

            if (propsChanged || contentChanged) {
              updates.push({ pos });
            }
          });

          if (updates.length === 0) return null;

          const tr = newState.tr;
          for (const { pos } of updates) {
            tr.setNodeAttribute(pos, 'sourceDirty', true);
          }
          return tr.setStoredMarks(newState.storedMarks);
        },
      }),
    ];
  },
});

function unchangedComponentsBySource(doc: PMNode): Map<string, PMNode[]> {
  const bySource = new Map<string, PMNode[]>();
  doc.descendants((node) => {
    if (node.type.name !== 'jsxComponent' || node.attrs.sourceDirty) return;
    const sameSource = bySource.get(node.attrs.sourceRaw);
    if (sameSource) sameSource.push(node);
    else bySource.set(node.attrs.sourceRaw, [node]);
  });
  return bySource;
}

function holdsTheSameText(a: PMNode, b: PMNode): boolean {
  return a.content.size === b.content.size && a.textContent === b.textContent;
}

function withoutColumnWidths(node: PMNode): PMNode {
  if (node.isTextblock || node.isLeaf) return node;
  const attrs = 'colwidth' in node.attrs ? { ...node.attrs, colwidth: null } : node.attrs;
  return node.type.create(attrs, node.children.map(withoutColumnWidths), node.marks);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a)) {
    if (!Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;

  for (const key of keysA) {
    if (!deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
      return false;
  }
  return true;
}
