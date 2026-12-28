import type { Definition, ImageReference, LinkReference } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { unified } from 'unified';
import { detailsLineSyntax } from './details-line-micromark.ts';
import { visitMdastNodes } from './mdast-visit.ts';
import { LINK_PARTS_READ_WITHOUT_A_LINK, noteMarksIn } from './non-rendering-contexts.ts';
import { noteLineSyntax } from './note-line-micromark.ts';
import { singlePassSyntax } from './single-pass-text-syntax.ts';
import { remarkWikiLink } from './wiki-link-micromark.ts';

const referenceSyntax = unified()
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: false })
  .use(remarkWikiLink)
  .freeze()
  .data();

export function parseMarkdownReferences(source: string) {
  const definitions: {
    node: Definition;
    start: number;
    end: number;
    row: number;
    column: number;
  }[] = [];
  const uses: (LinkReference | ImageReference)[] = [];
  const marks = noteMarksIn(source);
  const tree = fromMarkdown(source, {
    extensions: [
      ...(referenceSyntax.micromarkExtensions ?? []),
      noteLineSyntax(marks),
      detailsLineSyntax(marks),
      { disable: { null: ['htmlFlow'] } },
    ],
    mdastExtensions: [
      ...(referenceSyntax.fromMarkdownExtensions ?? []),
      {
        exit: {
          definitionDestination(token) {
            const node = this.stack.at(-1);
            if (node?.type === 'definition')
              definitions.push({
                node,
                start: token.start.offset,
                end: token.end.offset,
                row: token.start.line - 1,
                column: token.start.column - 1,
              });
          },
        },
      },
    ],
  });
  visitMdastNodes(tree, (node) => {
    if (node.type === 'linkReference' || node.type === 'imageReference') uses.push(node);
  });
  return { definitions, uses };
}

export function codeBlockRows(source: string): ReadonlySet<number> {
  const { children } = fromMarkdown(source, {
    extensions: singlePassSyntax((referenceSyntax.micromarkExtensions ?? []).flat()),
    mdastExtensions: [
      ...(referenceSyntax.fromMarkdownExtensions ?? []),
      { enter: LINK_PARTS_READ_WITHOUT_A_LINK, exit: LINK_PARTS_READ_WITHOUT_A_LINK },
    ],
  });
  const rows = new Set<number>();
  for (const { type, position } of children) {
    if (type !== 'code' || !position) continue;
    for (let row = position.start.line - 1; row < position.end.line; row++) rows.add(row);
  }
  return rows;
}
