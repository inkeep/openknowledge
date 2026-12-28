import { projectToLf } from '@inkeep/openknowledge-core/bridge';
import { type Editor, Extension } from '@tiptap/core';
import { DOMParser, Fragment, type ParseOptions, type Node as PmNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { getEditorView } from '../utils/get-editor-view';

function inlineText(content: Fragment) {
  return content.content.map((node) => node.text ?? '\uFFFC'.repeat(node.nodeSize)).join('');
}

function restoreWraps(before: Fragment, parsed: PmNode, preferred: number) {
  const normalized = Fragment.fromArray(
    before.content.map((node) =>
      node.text?.includes('\r\n')
        ? node.type.schema.text(node.text.replaceAll('\r\n', '\n'), node.marks)
        : node,
    ),
  );
  let start = normalized.findDiffStart(parsed.content);
  const end = normalized.findDiffEnd(parsed.content);
  if (start === null || end === null) return parsed.copy(before);
  let endA = end.a;
  let endB = end.b;
  if (endA < start && normalized.size < parsed.content.size) {
    if (preferred <= start && preferred >= endA) start = preferred;
    endB = start + (endB - endA);
    endA = start;
  } else if (endB < start) {
    if (preferred <= start && preferred >= endB) start = preferred;
    endA = start + (endA - endB);
    endB = start;
  }
  const inserted = parsed.content.cut(start, endB);
  if (inserted.content.some((node) => !node.isText || node.textContent.includes('\n'))) {
    return null;
  }
  if (before.size === normalized.size) return parsed;

  const raw = inlineText(before);
  const original = projectToLf(raw);
  let offset = 0;
  const children = parsed.content.content.map((node) => {
    const base = offset;
    offset += node.nodeSize;
    if (!node.text?.includes('\n')) return node;
    const text = node.text.replaceAll('\n', (_, index: number) => {
      const pos = base + index;
      const oldPos = pos < start ? pos : pos + endA - endB;
      return raw[original.toRawOffset(oldPos)] === '\r' ? '\r\n' : '\n';
    });
    return text === node.text ? node : node.type.schema.text(text, node.marks);
  });
  return parsed.copy(Fragment.fromArray(children));
}

class WrappedProseParser extends DOMParser {
  private readonly editor: Editor;

  constructor(editor: Editor) {
    super(editor.schema, DOMParser.fromSchema(editor.schema).rules);
    this.editor = editor;
  }

  override parse(dom: Node, options: ParseOptions = {}) {
    const { context, topNode, to, findPositions } = options;
    if (
      (topNode?.type.name !== 'paragraph' && topNode?.type.name !== 'heading') ||
      context?.parent !== topNode ||
      to === undefined ||
      options.preserveWhitespace !== true
    ) {
      return super.parse(dom, options);
    }
    const view = getEditorView(this.editor);
    if (!view?.dom.contains(dom)) return super.parse(dom, options);
    const end = view.posAtDOM(dom, to, 1) - context.start();
    const before = topNode.content.cut(context.parentOffset, end);
    if (
      !before.content.some((node) => node.text?.includes('\n')) ||
      before.content.some((node) => node.text && /\r(?!\n)/.test(node.text))
    ) {
      return super.parse(dom, options);
    }

    const requests: ParseOptions['findPositions'] = findPositions?.map(({ node, offset }) => ({
      node,
      offset,
    }));
    const ends: ParseOptions['findPositions'] = findPositions?.map(({ node, offset }) => ({
      node,
      offset: node instanceof Text ? node.length : offset,
    }));
    const parsed = super.parse(dom, {
      ...options,
      preserveWhitespace: 'full',
      findPositions: requests && ends ? requests.concat(ends) : undefined,
    });
    const selected = view.state.selection.from - context.pos;
    const preferred =
      selected < 0 ? -1 : projectToLf(inlineText(before).slice(0, selected)).text.length;
    const restored = restoreWraps(before, parsed, preferred);
    if (!restored) return super.parse(dom, options);
    if (requests && ends && findPositions) {
      const projection = projectToLf(inlineText(restored.content));
      requests.forEach(({ pos, node, offset }, index) => {
        if (pos === undefined) return;
        const textEnd = ends[index].pos;
        const local =
          node instanceof Text && textEnd !== undefined && textEnd !== pos
            ? textEnd - projectToLf(node.data.slice(offset)).text.length
            : pos;
        findPositions[index].pos = projection.toRawOffset(local);
      });
    }
    return restored;
  }
}

export const WrappedProse = Extension.create({
  name: 'wrappedProse',
  addProseMirrorPlugins() {
    return [new Plugin({ props: { domParser: new WrappedProseParser(this.editor) } })];
  },
});
