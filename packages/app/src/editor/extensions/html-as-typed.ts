import type { CompletionSource } from '@codemirror/autocomplete';
import { cssCompletionSource, cssLanguage } from '@codemirror/lang-css';
import { htmlCompletionSource, htmlLanguage } from '@codemirror/lang-html';
import {
  indentNodeProp,
  LanguageSupport,
  syntaxTree,
  type TreeIndentContext,
} from '@codemirror/language';

function listItemContentColumn(context: TreeIndentContext, pos: number): number | null {
  const lineStart = context.state.doc.lineAt(pos).from;
  let column: number | null = null;
  for (let { node } = context; node.parent; node = node.parent) {
    if (node.name === 'Blockquote') return null;
    if (node.parent.name === 'ListItem' && node.from >= lineStart) {
      column ??= context.column(node.from);
    }
  }
  return column;
}

function lineStartColumn(context: TreeIndentContext, pos: number): number {
  return listItemContentColumn(context, pos) ?? context.lineIndent(pos);
}

function newLineAsTyped(context: TreeIndentContext): number | null {
  const { name, parent: tag } = context.node.resolveInner(context.pos, -1);
  return tag !== null && name.endsWith('EndTag')
    ? lineStartColumn(context, tag.from)
    : listItemContentColumn(context, context.pos);
}

function underItsOpeningTag(context: TreeIndentContext): number | null {
  const rest = context.textAfter.trimStart();
  if (!rest.startsWith('</')) return newLineAsTyped(context);
  const closingTagAt = context.pos + context.textAfter.length - rest.length;
  return context.node.to > closingTagAt + '</'.length
    ? lineStartColumn(context, context.node.from)
    : context.continue();
}

const htmlAsTyped = htmlLanguage.configure({
  props: [
    indentNodeProp.add({
      Element: underItsOpeningTag,
      'OpenTag CloseTag SelfClosingTag Document': newLineAsTyped,
    }),
  ],
});

export const htmlCodeBlock = new LanguageSupport(htmlAsTyped);

function outsideCodeBlocks(source: CompletionSource): CompletionSource {
  return (context) => {
    const { state, pos } = context;
    for (let { node } = syntaxTree(state).resolveInner(pos, -1); node.parent; node = node.parent) {
      if (node.name === 'FencedCode') return null;
    }
    return source(context);
  };
}

export const htmlInMarkdown = new LanguageSupport(htmlAsTyped.configure({ dialect: 'noMatch' }), [
  htmlLanguage.data.of({ autocomplete: outsideCodeBlocks(htmlCompletionSource) }),
  cssLanguage.data.of({ autocomplete: outsideCodeBlocks(cssCompletionSource) }),
]);
