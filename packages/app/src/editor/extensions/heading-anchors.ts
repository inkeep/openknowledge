import { commentLeafText } from '@inkeep/openknowledge-core/comments/leaf-text';
import { type ShownHeading, shownHeadingIn } from '@inkeep/openknowledge-core/markdown';
import { appHeadingName } from '@inkeep/openknowledge-core/utils/heading-scan';
import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import { editsParagraphText } from './edits-paragraph-text';

const shownHeadings = new WeakMap<PmNode, ShownHeading | null>();

export function shownHeading(heading: PmNode): ShownHeading | null {
  const known = shownHeadings.get(heading);
  if (known !== undefined) return known;
  const shown = shownHeadingIn(heading, getSharedMarkdownManager());
  shownHeadings.set(heading, shown);
  return shown;
}

export function headingWords(heading: PmNode): string {
  return heading.textBetween(0, heading.content.size, null, (leaf) => commentLeafText(leaf));
}

export interface HeadingAnchorTarget {
  readonly pos: number;
  readonly node: PmNode;
  readonly id: string;
}

export function headingAnchorTargets(doc: PmNode): HeadingAnchorTarget[] {
  const targets: HeadingAnchorTarget[] = [];
  const slugCounts = new Map<string, number>();
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return;
    const id = appHeadingName(node, slugCounts);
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
