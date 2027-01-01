import { commentLeafText } from '@inkeep/openknowledge-core/comments/leaf-text';
import { Fragment, type Node as ProseMirrorNode, type Schema, Slice } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { hiddenNoteAround } from '../extensions/hidden-note.ts';
import { PREVENT_AUTOLINK_META } from '../gfm-autolink-plugin.ts';
import { inOneStep, withoutNextBlock } from '../selection/marked-lines.ts';

function linesOf(content: Fragment): Slice | null {
  const only = content.childCount === 1 ? content.firstChild : null;
  if (only?.isBlock && !only.isLeaf && !['paragraph', 'jsxComponent'].includes(only.type.name)) {
    return linesOf(only.content);
  }
  const isInLines = content.content.every(
    (node) => node.isInline || node.type.name === 'paragraph',
  );
  return isInLines ? Slice.maxOpen(content) : null;
}

const stringIn = (attrs: Record<string, unknown>, name: string): string => {
  const value = attrs[name];
  return typeof value === 'string' ? value : '';
};

function wordsOf(content: Fragment, schema: Schema): Slice {
  const words: ProseMirrorNode[] = [];
  content.descendants((node) => {
    const attrs = { ...node.attrs, ...node.attrs.props };
    const address = stringIn(attrs, 'src') || stringIn(attrs, 'href');
    const alt = stringIn(attrs, 'alt');
    const captions = ['title', 'label', 'description'].map((name) => stringIn(attrs, name));
    const pictureName = alt || /^data:[^;,]*/.exec(address)?.[0];
    const leaf = node.type.name === 'hardBreak' ? '\n' : pictureName || commentLeafText(node);
    const text = node.text ?? (leaf || captions.filter(Boolean).join('\n'));
    const last = words.at(-1);
    if (node.isBlock && (node.isTextblock || text) && last && last.text !== '\n') {
      words.push(schema.text('\n'));
    } else if (address && last?.marks.length) words.push(schema.text(' '));
    if (node.type.name === 'userMention') words.push(node);
    else if (text)
      words.push(
        schema.text(text, address ? [schema.marks.link.create({ href: address })] : node.marks),
      );
  });
  return new Slice(Fragment.from(words), 0, 0);
}

export function pasteIntoNote(page: EditorState, content: Fragment): Transaction | null {
  const lines = linesOf(content) ?? wordsOf(content, page.schema);
  if (lines.size === 0) return null;
  const state = withoutNextBlock(page);
  return inOneStep(page, state, state.tr.replaceSelection(lines))
    .setMeta(PREVENT_AUTOLINK_META, true)
    .setMeta('paste', true)
    .scrollIntoView();
}

export function wouldSplitNote(view: EditorView, event: DragEvent, dragged: Slice): boolean {
  const target = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!target || dragged.openStart === 0 || linesOf(dragged.content)) return false;
  const $target = view.state.doc.resolve(target.pos);
  return hiddenNoteAround($target, $target) !== undefined;
}
