import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-document-name-guess');

const STRIPPED = `Strips \`.md\`/\`.mdx\` from a path. A document's only name is its full path with its extension, so pass the path through unchanged. A title shown to a person uses \`fileNameTitle\`. If this strip has a reason a path cannot replace, put \`// oxlint-disable-next-line ok/no-document-name-guess -- <why>\` above it. See ${URL}`;

const DEFAULTED = `Supplies a default \`.md\` extension. A document's only name is its full path with its extension, so a name without one names no document: pass the full path, or refuse the request as not found. Only a page a person names while creating it takes a default extension; mark that site with \`// oxlint-disable-next-line ok/no-document-name-guess -- <why>\`. See ${URL}`;

const PAGE_EXTENSION_TAIL = /^\\\.(?:mdx\?|mdx|md|\((?:\?:)?mdx?\|mdx?\))\$$/;

const DEFAULT_EXTENSIONS = new Set(['.md', '.mdx']);

function isDefaultExtension(node) {
  if (node?.type === 'Literal') return DEFAULT_EXTENSIONS.has(node.value);
  if (node?.type === 'TemplateLiteral')
    return node.expressions.length === 0 && DEFAULT_EXTENSIONS.has(node.quasis[0]?.value?.cooked);
  return node?.type === 'Identifier' && node.name === 'DEFAULT_DOC_EXTENSION';
}

function propertyName(node) {
  if (node.computed) return node.property?.type === 'Literal' ? node.property.value : undefined;
  return node.property?.name;
}

export const noDocumentNameGuess = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'A document is named only by its full path: production code neither strips nor defaults a page extension.',
      url: URL,
    },
  },
  create(context) {
    const report = (node, message) => context.report({ node, message });
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee?.type !== 'MemberExpression') return;
        const method = propertyName(callee);
        if (method !== 'replace' && method !== 'replaceAll') return;
        const pattern = node.arguments[0]?.regex?.pattern;
        if (typeof pattern === 'string' && PAGE_EXTENSION_TAIL.test(pattern))
          report(node, STRIPPED);
      },
      LogicalExpression(node) {
        if ((node.operator === '??' || node.operator === '||') && isDefaultExtension(node.right))
          report(node, DEFAULTED);
      },
      AssignmentPattern(node) {
        if (isDefaultExtension(node.right)) report(node, DEFAULTED);
      },
    };
  },
};
