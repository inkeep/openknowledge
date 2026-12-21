import type { RuleTester } from 'oxlint/plugins-dev';
import { docsUrl } from '../docs.mjs';

type Rule = Parameters<RuleTester['run']>[1];
type Create = NonNullable<Rule['create']>;
type SourceCode = Parameters<Create>[0]['sourceCode'];
type Call = Parameters<NonNullable<ReturnType<Create>['CallExpression']>>[0];
type Expression = Call['callee'];

const URL = docsUrl('no-atomic-temp-prefix');
const MESSAGE = `A temporary-file prefix also matches user backups. Use isAtomicTempOf(name, target) to check the complete atomic filename. See ${URL}`;
const MARKER = '.tmp.';

function unwrap(node: Expression): Expression {
  while (
    node.type === 'ParenthesizedExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSTypeAssertion' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'ChainExpression'
  ) {
    node = node.expression;
  }
  return node;
}

function isStartsWith(callee: Expression): boolean {
  const member = unwrap(callee);
  if (member.type !== 'MemberExpression') return false;
  if (!member.computed)
    return member.property.type === 'Identifier' && member.property.name === 'startsWith';
  const key = unwrap(member.property);
  return key.type === 'Literal' && key.value === 'startsWith';
}

function bindingValue(source: SourceCode, node: Extract<Expression, { type: 'Identifier' }>) {
  const binding = source.getScope(node).references.find((ref) => ref.identifier === node)?.resolved;
  if (binding?.defs.length !== 1) return;
  const { node: declaration, parent } = binding.defs[0];
  if (declaration.type === 'ImportSpecifier' && parent?.type === 'ImportDeclaration') {
    const imported = declaration.imported;
    const name = imported.type === 'Identifier' ? imported.name : imported.value;
    if (
      name !== 'ATOMIC_TEMP_INFIX' ||
      parent.importKind === 'type' ||
      declaration.importKind === 'type'
    )
      return;
    const path = parent.source.value;
    if (
      path === '@inkeep/openknowledge-core/server' ||
      /^(?:\.\.?\/)+(?:util\/)?atomic-temp-(?:path|name)\.ts$/.test(path)
    )
      return MARKER;
  }
  if (
    declaration.type === 'VariableDeclarator' &&
    declaration.id.type === 'Identifier' &&
    parent?.type === 'VariableDeclaration' &&
    parent.kind === 'const'
  )
    return declaration.init;
}

function isTargetPrefix(source: SourceCode, argument: Expression): boolean {
  const parts: (Expression | string)[] = [argument];
  const seen = new Set<Expression>();
  let suffix = '';
  for (let part = parts.pop(); part !== undefined; part = parts.pop()) {
    if (typeof part === 'string') {
      if (part === '') continue;
      if (suffix === MARKER) return !/[\\/]$/.test(part);
      suffix = part + suffix;
      if (suffix.length <= MARKER.length) {
        if (!MARKER.endsWith(suffix)) return false;
        continue;
      }
      if (!suffix.endsWith(MARKER)) return false;
      return !/[\\/]$/.test(suffix.slice(0, -MARKER.length));
    }
    const node = unwrap(part);
    if (node.type === 'Identifier') {
      if (seen.has(node)) return false;
      seen.add(node);
      const value = bindingValue(source, node);
      if (value == null) return suffix === MARKER;
      parts.push(value);
    } else if (node.type === 'Literal' && typeof node.value === 'string') {
      parts.push(node.value);
    } else if (node.type === 'BinaryExpression' && node.operator === '+') {
      parts.push(node.left, node.right);
    } else if (node.type === 'TemplateLiteral') {
      for (const [index, quasi] of node.quasis.entries()) {
        if (index > 0) parts.push(node.expressions[index - 1]);
        parts.push(quasi.value.cooked ?? quasi.value.raw);
      }
    } else {
      return suffix === MARKER;
    }
  }
  return false;
}

export const noAtomicTempPrefix: Rule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Reject atomic temp prefix checks. Keep aligned with AGENTS.md#stop-rules.',
      url: URL,
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const first = node.arguments[0];
        if (
          first &&
          first.type !== 'SpreadElement' &&
          isStartsWith(node.callee) &&
          isTargetPrefix(context.sourceCode, first)
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
};
