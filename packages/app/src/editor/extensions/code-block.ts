import { DocumentCodeBlockFidelity as BaseDocumentCodeBlockFidelity } from '@inkeep/openknowledge-core/extensions/code-block-fidelity';
import {
  type Editor,
  Extension,
  getExtensionField,
  type KeyboardShortcutCommand,
} from '@tiptap/core';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { dispatchAsOwnUndoStep } from '../undo-isolation';
import { CodeBlockView } from './CodeBlockView';
import { createCodeBlockGrammars } from './code-block-grammars';
import { type LowlightLike, LowlightPlugin } from './code-block-lowlight-plugin';

// precedent #project-scope-as-one-unit app-wide: holds the highlight.js grammars fetched so far, which no project owns.
const grammars = createCodeBlockGrammars();

const INDENT = '  ';
const TAB_WIDTH = 4;

function indentCode(
  editor: Editor,
  name: string,
  outdent: boolean,
  atCaret: KeyboardShortcutCommand,
): boolean {
  const { state, view } = editor;
  const { empty, $from, $to } = state.selection;
  if ($from.parent.type.name !== name || !$from.sameParent($to)) return false;
  if (!editor.isEditable) return true;
  if (empty) return atCaret({ editor });

  const text = $from.parent.textContent;
  const first = text.slice(0, $from.parentOffset).lastIndexOf('\n') + 1;
  const filledLines = text.slice(first, $to.parentOffset).matchAll(/(?<![^\n])(?!\r?(?:\n|$))/g);
  const tr = state.tr;
  for (const { index } of Array.from(filledLines).reverse()) {
    const start = first + index;
    const prefixThroughTab = /^[ \t]*\t/.exec(text.slice(start))?.[0] ?? '';
    const offset = start + prefixThroughTab.length;
    const pos = $from.start() + offset;
    const indent = state.schema.text(INDENT, state.doc.resolve(pos).marks());
    if (!outdent) tr.insert(pos, indent);
    else if (text.startsWith(INDENT, offset)) tr.delete(pos, pos + INDENT.length);
    else if (prefixThroughTab) {
      const beforeTab = prefixThroughTab.slice(0, -1);
      const spaces = beforeTab.length - beforeTab.lastIndexOf('\t') - 1;
      tr.replaceWith(pos - 1 - (spaces % TAB_WIDTH), pos, indent);
    } else if (text[start] === ' ') tr.delete(pos, pos + 1);
  }
  if (tr.docChanged) dispatchAsOwnUndoStep(view, tr);
  return true;
}

export const DocumentCodeBlockFidelity = BaseDocumentCodeBlockFidelity.extend({
  addOptions() {
    return {
      ...this.parent?.(),
      enableTabIndentation: true,
      tabSize: INDENT.length,
    } as ReturnType<NonNullable<typeof this.parent>>;
  },

  addExtensions() {
    const { name, options, storage } = this;
    const shortcuts = (editor: Editor) =>
      getExtensionField<
        NonNullable<typeof BaseDocumentCodeBlockFidelity.config.addKeyboardShortcuts>
      >(BaseDocumentCodeBlockFidelity, 'addKeyboardShortcuts', {
        name,
        options,
        storage,
        editor,
        type: editor.schema.nodes[name],
      })();
    return [
      Extension.create({
        name: 'codeBlockExit',
        addKeyboardShortcuts() {
          return { Enter: shortcuts(this.editor).Enter };
        },
      }),
      Extension.create({
        name: 'codeBlockIndentation',
        priority: 101,
        addKeyboardShortcuts() {
          const { editor } = this;
          const keys = shortcuts(editor);
          return {
            Tab: () => indentCode(editor, name, false, keys.Tab),
            'Shift-Tab': () => indentCode(editor, name, true, keys['Shift-Tab']),
          };
        },
      }),
      Extension.create({
        name: 'codeBlockSelectionPastEnd',
        priority: 99,
        addKeyboardShortcuts() {
          const endsOutside = () => {
            const { $from, $to } = this.editor.state.selection;
            return $from.parent.type.name === name && !$from.sameParent($to);
          };
          return { Tab: endsOutside, 'Shift-Tab': endsOutside };
        },
      }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockView);
  },

  addProseMirrorPlugins() {
    return [
      ...(this.parent?.() ?? []),
      LowlightPlugin({
        name: this.name,
        lowlight: grammars.lowlight as unknown as LowlightLike,
        defaultLanguage: null,
        resolveLanguage: (language) => grammars.resolve(language) ?? language,
        loadGrammar: grammars.load,
      }),
    ];
  },

  addInputRules() {
    return [];
  },
});
