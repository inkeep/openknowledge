import { commentLeafText } from '@inkeep/openknowledge-core/comments/leaf-text';
import {
  getWikiLinkText,
  type WikiLinkAttrs,
} from '@inkeep/openknowledge-core/extensions/wiki-link';
import { getHeadingSlug } from '@inkeep/openknowledge-core/utils/slug';
import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { editsParagraphText } from './edits-paragraph-text';

interface HeadingAnchorTarget {
  readonly pos: number;
  readonly node: PmNode;
  readonly id: string;
}

function embedText({ type, attrs }: PmNode): string {
  return type.name === 'wikiLinkEmbed' ? getWikiLinkText(attrs as WikiLinkAttrs) : '';
}

function objectText(leaf: PmNode): string {
  switch (leaf.type.name) {
    case 'wikiLink':
      return getWikiLinkText(leaf.attrs as WikiLinkAttrs);
    case 'userMention':
      return leaf.attrs.userId;
    default:
      return commentLeafText(leaf);
  }
}

function headingSlug(heading: PmNode, slugCounts: Map<string, number>): string {
  const textWith = (leafText: (leaf: PmNode) => string) =>
    heading.textBetween(0, heading.content.size, null, leafText);
  return (
    getHeadingSlug(textWith(embedText), slugCounts) ||
    getHeadingSlug(textWith(objectText), slugCounts)
  );
}

export function headingAnchorTargets(doc: PmNode): HeadingAnchorTarget[] {
  const targets: HeadingAnchorTarget[] = [];
  const slugCounts = new Map<string, number>();
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return;
    const id = headingSlug(node, slugCounts);
    if (id) targets.push({ pos, node, id });
  });
  return targets;
}

function anchorDecorations(doc: PmNode): DecorationSet {
  return DecorationSet.create(
    doc,
    headingAnchorTargets(doc).map(({ pos, node, id }) =>
      Decoration.node(pos, pos + node.nodeSize, { id }),
    ),
  );
}

export const HeadingAnchors = Extension.create({
  name: 'headingAnchors',

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        state: {
          init: (_, state) => anchorDecorations(state.doc),
          apply(tr, decorations) {
            if (!tr.docChanged) return decorations;
            if (editsParagraphText(tr)) return decorations.map(tr.mapping, tr.doc);
            return anchorDecorations(tr.doc);
          },
        },
        props: {
          decorations(state) {
            return this.getState(state);
          },
        },
      }),
    ];
  },
});
