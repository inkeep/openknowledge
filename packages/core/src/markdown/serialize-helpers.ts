import type { Node as PmNode } from '@tiptap/pm/model';
import type {
  MdxJsxAttribute,
  MdxJsxExpressionAttribute,
  MdxJsxFlowElement,
  MdxJsxTextElement,
} from 'mdast-util-mdx';
import { jsxAttributeValue } from '../registry/jsx-attribute-value.ts';
import type { PropDef, SerializeContext } from '../registry/types.ts';
import { authoredInlineBody } from './jsx-authored-body.ts';
import { restoreParserSource } from './parser-reservations.ts';
import { authoredAttribute } from './protected-fields.ts';

const HTML_TAG = /^[a-z][a-z0-9]*$/;

function reconstructAttrs(
  componentName: string,
  { attributes, sourceRaw }: PmNode['attrs'],
  structuredProps: Record<string, unknown>,
  props?: readonly PropDef[],
): Array<MdxJsxAttribute | MdxJsxExpressionAttribute> {
  const preserved: Array<MdxJsxAttribute | MdxJsxExpressionAttribute> = Array.isArray(attributes)
    ? attributes.filter(
        (a): a is MdxJsxAttribute | MdxJsxExpressionAttribute =>
          a != null && typeof a === 'object' && 'type' in a,
      )
    : [];

  const omitDefaults = new Map<string, unknown>();
  const stringPropsOmittingEmpty = new Set<string>();
  if (props) {
    for (const p of props) {
      if (p.omitOnDefault === true && 'defaultValue' in p && p.defaultValue !== undefined) {
        omitDefaults.set(p.name, p.defaultValue);
      }
      if (p.type === 'string' && p.required === false && p.defaultValue === undefined) {
        stringPropsOmittingEmpty.add(p.name);
      }
    }
  }

  for (const [key, value] of Object.entries(structuredProps)) {
    const existingIdx = preserved.findIndex((a) => a.type === 'mdxJsxAttribute' && a.name === key);
    const existing = preserved[existingIdx];
    const propDef = props?.find((p) => p.name === key);
    const unchanged = existing?.type === 'mdxJsxAttribute' && readsAs(existing, value, propDef);
    const spelling = unchanged ? authoredSpelling(existing, sourceRaw) : undefined;

    if (spelling !== undefined) {
      preserved[existingIdx] = {
        ...propToMdxJsxAttribute(key, value),
        data: { sourceRaw: spelling },
      };
      continue;
    }

    if (omitDefaults.has(key) && Object.is(omitDefaults.get(key), value)) {
      if (existingIdx >= 0) preserved.splice(existingIdx, 1);
      continue;
    }

    if (stringPropsOmittingEmpty.has(key) && value === '') {
      if (existingIdx >= 0) preserved.splice(existingIdx, 1);
      continue;
    }

    if (unchanged && typeof existing.value !== 'string') continue;

    const newAttr = attributeOnTag(componentName, key, unchanged ? existing.value : value);
    if (existingIdx >= 0) {
      preserved[existingIdx] = newAttr;
    } else {
      preserved.push(newAttr);
    }
  }

  return preserved;
}

function readsAs(attribute: MdxJsxAttribute, value: unknown, propDef?: PropDef): boolean {
  try {
    return JSON.stringify(jsxAttributeValue(attribute.value, propDef)) === JSON.stringify(value);
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

function authoredSpelling({ name, value }: MdxJsxAttribute, sourceRaw: string): string | undefined {
  const read = typeof value === 'string' ? value : value?.value;
  const authored = authoredAttribute(sourceRaw, name);
  const text = read === undefined ? null : restoreParserSource(read);
  return authored?.text === text ? authored.written : undefined;
}

export function isWrittenOnTag(attribute: MdxJsxAttribute, sourceRaw: string): boolean {
  return authoredSpelling(attribute, sourceRaw) !== undefined;
}

export function attributeOnTag(
  componentName: string,
  name: string,
  value: unknown,
): MdxJsxAttribute {
  if (
    componentName === 'Callout' &&
    name === 'title' &&
    typeof value === 'string' &&
    /[<&{}]/.test(value)
  ) {
    const literal = JSON.stringify(value)
      .replaceAll('<', '\\u003c')
      .replaceAll('&', '\\u0026')
      .replaceAll('{', '\\u007b')
      .replaceAll('}', '\\u007d');
    return {
      type: 'mdxJsxAttribute',
      name,
      value: { type: 'mdxJsxAttributeValueExpression', value: literal },
    };
  }
  if (!HTML_TAG.test(componentName)) return propToMdxJsxAttribute(name, value);
  const attribute = propToMdxJsxAttribute(name, typeof value === 'number' ? String(value) : value);
  if (typeof value !== 'string' || !value.includes('"') || /['<]/.test(value)) return attribute;
  return { ...attribute, data: { sourceRaw: `${name}='${value}'` } };
}

export function propToMdxJsxAttribute(name: string, value: unknown): MdxJsxAttribute {
  if (value === true) {
    return { type: 'mdxJsxAttribute', name, value: null };
  }
  if (value === false) {
    return {
      type: 'mdxJsxAttribute',
      name,
      value: { type: 'mdxJsxAttributeValueExpression', value: 'false' },
    };
  }
  if (value == null) {
    return { type: 'mdxJsxAttribute', name, value: null };
  }
  if (typeof value === 'string') {
    return { type: 'mdxJsxAttribute', name, value };
  }
  if (typeof value === 'number') {
    return {
      type: 'mdxJsxAttribute',
      name,
      value: {
        type: 'mdxJsxAttributeValueExpression',
        value: JSON.stringify(value),
      },
    };
  }
  if (typeof value === 'object') {
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch {
      serialized = String(value);
    }
    return {
      type: 'mdxJsxAttribute',
      name,
      value: {
        type: 'mdxJsxAttributeValueExpression',
        value: serialized,
      },
    };
  }
  return { type: 'mdxJsxAttribute', name, value: String(value) };
}

export function emitMdxJsx(
  componentName: string,
  pmNode: PmNode,
  ctx: SerializeContext,
  props?: readonly PropDef[],
): MdxJsxFlowElement {
  return {
    type: 'mdxJsxFlowElement',
    name: componentName,
    attributes: reconstructAttrs(componentName, pmNode.attrs, pmNode.attrs.props ?? {}, props),
    children: ctx.all(pmNode) as MdxJsxFlowElement['children'],
    data: {},
  };
}

export function emitMdxJsxTextFromNode(
  componentName: string,
  pmNode: PmNode,
  props?: readonly PropDef[],
): MdxJsxTextElement {
  const { children: shownBody, ...tagProps }: Record<string, unknown> = pmNode.attrs.props ?? {};
  const { sourceRaw } = pmNode.attrs;
  const body = (typeof sourceRaw === 'string' ? authoredInlineBody(sourceRaw) : null) ?? shownBody;
  return {
    type: 'mdxJsxTextElement',
    name: componentName,
    attributes: reconstructAttrs(componentName, pmNode.attrs, tagProps, props),
    children: typeof body === 'string' && body !== '' ? [{ type: 'text', value: body }] : [],
    data: {},
  };
}
