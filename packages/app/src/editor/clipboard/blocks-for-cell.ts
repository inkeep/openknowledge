import { withoutMarkdownComments } from '@inkeep/openknowledge-core/markdown';
import {
  formulasInLines,
  mdastToMarkdown,
} from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { Fragment, type Node, type Schema, Slice } from '@tiptap/pm/model';
import { getEditorContentMarkdownManager } from '../utils/md-singleton.ts';
import { titleParagraphs } from './components-as-words.ts';

const NOTE_RE = /%%|<!--/;
const WORD_BEFORE = 'x ';
const COMPONENT_SOURCE_RE =
  /^\s*(<[A-Za-z](?:"[^"]*"|'[^']*'|\{[^{}]*\}|[^<>"'{}])*>)[ \t]*\n([\s\S]*)\n[ \t]*(<\/[A-Za-z][^<>]*>)\s*$/;

function formulaInLine(formula: string): string {
  const page: Parameters<typeof formulasInLines>[0] = {
    type: 'root',
    children: [{ type: 'math', value: formula }],
  };
  formulasInLines(page);
  return mdastToMarkdown(page);
}

function markdownOf(block: Node): string {
  const { formula } = block.attrs.props ?? {};
  if (typeof formula === 'string') return formulaInLine(formula);
  const page = { type: 'doc', content: [block.toJSON()] };
  return getEditorContentMarkdownManager().serialize(page);
}

function blocksIn(markdown: string, schema: Schema): readonly Node[] {
  const page = getEditorContentMarkdownManager().parseWithFallback(markdown);
  return schema.nodeFromJSON(page).children;
}

function asReadInLine(markdown: string, schema: Schema): Node {
  const line = markdown.trim().replace(/\s*\n\s*/g, ' ');
  const [read, ...more] = blocksIn(`${WORD_BEFORE}${line}`, schema);
  const isLine = read?.type.name === 'paragraph' && more.length === 0;
  if (isLine && read.textContent.startsWith(WORD_BEFORE))
    return read.copy(read.content.cut(WORD_BEFORE.length));
  const words = withoutMarkdownComments(line);
  return schema.nodes.paragraph.create(null, words ? schema.text(words) : null);
}

function codeLines(text: string, schema: Schema): Node {
  return schema.nodes.codeBlock.create(null, text ? schema.text(text) : null);
}

function blocksOfSource({ textContent, type }: Node): readonly Node[] {
  const [, opening, inner, closing] = COMPONENT_SOURCE_RE.exec(textContent) ?? [];
  if (inner !== undefined) {
    const shownTags = withoutMarkdownComments(`${opening}\n\n${closing}`);
    const shownOpening = shownTags.slice(0, -closing.length).trim();
    const words = blocksIn(inner, type.schema).flatMap((block) => forCell(block, 0));
    return [
      codeLines(shownOpening, type.schema),
      ...words.flatMap(cellsOneByOne),
      codeLines(closing, type.schema),
    ];
  }
  const blocks = blocksIn(textContent, type.schema);
  return blocks.every((block) => block.type !== type)
    ? blocks.flatMap((block) => forCell(block, 0))
    : [codeLines(withoutMarkdownComments(textContent).trim(), type.schema)];
}

function titleLines(component: Node): readonly Node[] {
  return titleParagraphs(component).map((line) =>
    NOTE_RE.test(line.textContent) ? asReadInLine(line.textContent, line.type.schema) : line,
  );
}

function withBoxInWords(item: Node): Node {
  const [line, ...blocks] = item.children;
  const box = item.type.schema.text(item.attrs.checked ? '[x] ' : '[ ] ');
  const words = line.copy(line.content.addToStart(box));
  return item.type.create({ ...item.attrs, checked: null }, [words, ...blocks], item.marks);
}

function cellsOneByOne(block: Node): readonly Node[] {
  if (block.type.name !== 'table') return [block];
  return block.children.flatMap((row) => row.children.flatMap((cell) => cell.children));
}

function partsInLine(block: Node, separator: RegExp): readonly Node[] {
  const parts = markdownOf(block).trim().split(separator);
  return parts.map((part) => asReadInLine(part, block.type.schema));
}

function forCell(block: Node, openStart: number): readonly Node[] {
  const { attrs, childCount, content, type } = block;
  switch (type.name) {
    case 'rawMdxFallback':
      return blocksOfSource(block);
    case 'jsxComponent':
      if (childCount > 0) {
        const title = openStart > 0 ? [] : titleLines(block);
        return [...title, ...blocksForCell(content, openStart - 1).content.flatMap(cellsOneByOne)];
      }
      if (typeof attrs.props?.chart === 'string')
        return [codeLines(attrs.props.chart, type.schema)];
      return [asReadInLine(markdownOf(block), type.schema)];
    case 'codeBlock':
      return content.size > 0 ? [block] : partsInLine(block, /\n+/);
    case 'footnoteDefinition':
    case 'linkRefDef':
      return partsInLine(block, /\n\s*\n/);
    case 'listItem': {
      const item = block.copy(blocksForCell(content, openStart - 1));
      return [openStart > 0 || typeof attrs.checked !== 'boolean' ? item : withBoxInWords(item)];
    }
    default:
      return [
        block.isTextblock || block.isLeaf
          ? block
          : block.copy(blocksForCell(content, openStart - 1)),
      ];
  }
}

function blocksForCell(blocks: Fragment, openStart: number): Fragment {
  return Fragment.fromArray(
    blocks.content.flatMap((block, index) => forCell(block, index === 0 ? openStart : 0)),
  );
}

export function sliceForCell(slice: Slice): Slice {
  const content = blocksForCell(slice.content, slice.openStart);
  if (content.eq(slice.content)) return slice;
  const most = Slice.maxOpen(content);
  return new Slice(
    content,
    Math.min(slice.openStart, most.openStart),
    Math.min(slice.openEnd, most.openEnd),
  );
}
