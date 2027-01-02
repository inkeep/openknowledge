import { markdownLanguage } from '@codemirror/lang-markdown';
import { Language } from '@codemirror/language';
import { componentTagsOf } from '@inkeep/openknowledge-core/markdown';
import { createRegistry } from '@inkeep/openknowledge-core/registry';
import type { BlockContext, MarkdownConfig, MarkdownParser } from '@lezer/markdown';

type ParseWrapper = NonNullable<MarkdownConfig['wrap']>;

const COLUMNS_OF_CODE = 4;
const registry = createRegistry();
const insideComponents = new WeakMap<object, (at: number) => boolean>();

function componentsOf(page: Parameters<ParseWrapper>[1]): (at: number) => boolean {
  let tags: ReturnType<typeof componentTagsOf> | undefined;
  let next = 0;
  const open: string[] = [];
  return (at) => {
    tags ??= componentTagsOf(page.read(0, page.length));
    for (; next < tags.length && tags[next].end <= at; next++) {
      const { kind, name } = tags[next];
      if (kind === 'self-close' || !registry.get(name)?.hasChildren) continue;
      const opening = open.lastIndexOf(name);
      if (kind === 'open') open.push(name);
      else if (opening >= 0) open.length = opening;
    }
    return open.length > 0;
  };
}

function isInComponentText(cx: BlockContext): boolean {
  for (let depth = cx.depth - 1; depth > 0; depth--)
    if (cx.parentType(depth).name === 'ComponentText') return true;
  return false;
}

const componentText: MarkdownConfig = {
  defineNodes: [
    {
      name: 'ComponentText',
      block: true,
      composite(_cx, line, columns) {
        if (line.next >= 0 && line.indent < line.baseIndent + columns) return false;
        line.baseIndent += columns;
        return true;
      },
    },
  ],
  wrap(parse, page) {
    insideComponents.set(parse, componentsOf(page));
    return parse;
  },
  parseBlock: [
    {
      name: 'ComponentText',
      before: 'IndentedCode',
      parse(cx, line) {
        const columns = line.indent - line.baseIndent;
        if (columns < COLUMNS_OF_CODE || !insideComponents.get(cx)?.(cx.parsedPos)) return false;
        cx.startComposite('ComponentText', line.pos, columns);
        line.baseIndent = line.indent;
        return null;
      },
      endLeaf: (cx, { text, pos }) => text.startsWith('</', pos) && isInComponentText(cx),
    },
  ],
};

export const markdownWithComponents = new Language(
  markdownLanguage.data,
  (markdownLanguage.parser as MarkdownParser).configure(componentText),
  [],
  'markdown',
);
