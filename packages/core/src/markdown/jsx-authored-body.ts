import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
import type { Nodes as MdastNodes } from 'mdast';
import type { MdxJsxFlowElement } from 'mdast-util-mdx-jsx';
import { stableStringify } from '../bridge/pm-structural-equivalence.ts';
import { stripMdastPositions } from '../bridge/structural-freshness.ts';
import { createJsxSourceCache } from './jsx-source-cache.ts';
import type { AuthoredJsxBody } from './mdast-augmentation.ts';

type AuthoredJsxSource = { kind: 'verbatim' } | { kind: 'body'; body: AuthoredJsxBody };

export interface AuthoredJsxSourceReader {
  withoutOpenedLines(node: PmNode): PmNode;
  read(
    node: PmNode,
    emitted: MdxJsxFlowElement,
    serialize: (authored: PmNode) => MdastNodes,
  ): AuthoredJsxSource | null;
}

interface AuthoredElement {
  attributes: string;
  children: string;
}

const TAG_NAME_END = /[\s/>{]/;

const AUTHORED_TAG_NAME = /^\s*<([A-Za-z][\w.-]*)/;

const AUTHORED_CLOSING_TAG = /<\/([A-Za-z][\w.-]*)\s*>\s*$/;

const AUTHORED_ELEMENT_CACHE_LIMIT = 256;

function canonicalJson(value: unknown): string {
  return stableStringify(stripMdastPositions(value));
}

function attributeMeaning({ attributes }: MdxJsxFlowElement): string {
  return canonicalJson(attributes.map(({ data: _spelling, ...attribute }) => attribute));
}

export function plainJsxFlowElement(
  node: MdastNodes,
  name: string | null,
): MdxJsxFlowElement | null {
  if (node.type !== 'mdxJsxFlowElement') return null;
  return node.name === name && !node.data?.htmlBoundary ? node : null;
}

function splitAuthoredOpenTag(sourceRaw: string, name: string): AuthoredJsxBody | null {
  const start = sourceRaw.indexOf('<');
  if (start < 0 || sourceRaw.slice(0, start).trim() !== '') return null;
  const nameEnd = start + 1 + name.length;
  if (!sourceRaw.startsWith(`<${name}`, start) || !TAG_NAME_END.test(sourceRaw[nameEnd] ?? '')) {
    return null;
  }
  let quote: string | null = null;
  let braceDepth = 0;
  for (let i = nameEnd; i < sourceRaw.length; i++) {
    const ch = sourceRaw[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (braceDepth > 0) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth--;
    } else if (ch === '{') {
      braceDepth = 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      if (sourceRaw[i - 1] === '/') return null;
      const afterOpenTag = sourceRaw.slice(i + 1);
      if (AUTHORED_CLOSING_TAG.exec(afterOpenTag)?.[1] !== name) return null;
      return { leading: sourceRaw.slice(0, start), afterOpenTag };
    }
  }
  return null;
}

export function authoredInlineBody(sourceRaw: string): string | null {
  const authoredName = AUTHORED_TAG_NAME.exec(sourceRaw)?.[1];
  if (authoredName === undefined) return null;
  const afterOpenTag = splitAuthoredOpenTag(sourceRaw, authoredName)?.afterOpenTag;
  return afterOpenTag?.replace(AUTHORED_CLOSING_TAG, '') ?? null;
}

function legacyAuthoredBody(sourceRaw: string, componentName: string): AuthoredJsxBody | null {
  const authoredName = AUTHORED_TAG_NAME.exec(sourceRaw)?.[1];
  if (authoredName === undefined || authoredName === componentName) return null;
  const body = splitAuthoredOpenTag(sourceRaw, authoredName);
  if (!body) return null;
  const closing = body.afterOpenTag.lastIndexOf(`</${authoredName}`);
  return {
    leading: body.leading,
    afterOpenTag: `${body.afterOpenTag.slice(0, closing)}</${componentName}${body.afterOpenTag.slice(closing + authoredName.length + 2)}`,
  };
}

export function hasDirtyDescendant(node: PmNode): boolean {
  let found = false;
  node.descendants((child) => {
    if (found) return false;
    if (child.type.name === 'jsxInline') {
      if (child.attrs.sourceDirty) found = true;
      return false;
    }
    if (child.type.name === 'jsxComponent' && child.attrs.sourceDirty) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function writtenChildren(node: PmNode): readonly PmNode[] {
  const { children } = node;
  if (node.type.name !== 'jsxComponent' || children.length < 2) return children;
  const empty = (child: PmNode) => child.type.name === 'paragraph' && child.childCount === 0;
  let first = 0;
  let last = children.length - 1;
  if (node.attrs.componentName !== 'GFMCallout') {
    while (first < last && empty(children[first])) first++;
  }
  while (last > first && empty(children[last])) last--;
  return first === 0 && last === children.length - 1 ? children : children.slice(first, last + 1);
}

export function createAuthoredJsxSourceReader(
  parsers: readonly ((sourceRaw: string) => PmNode)[],
): AuthoredJsxSourceReader {
  const authoredElement = createJsxSourceCache<AuthoredElement | null>(
    AUTHORED_ELEMENT_CACHE_LIMIT,
    (element) => (element ? element.attributes.length + element.children.length : 0),
  );

  const parsedSource = createJsxSourceCache<PmNode>(
    AUTHORED_ELEMENT_CACHE_LIMIT,
    (page) => JSON.stringify(page).length,
  );
  const parseWith = (parser: number, sourceRaw: string): PmNode =>
    parsedSource(`${parser}:${sourceRaw}`, (ownedKey) =>
      parsers[parser](ownedKey.slice(-sourceRaw.length)),
    );

  function asAuthored(component: PmNode): PmNode | undefined {
    const { sourceDirty, sourceRaw } = component.attrs;
    if (component.type.name !== 'jsxComponent' || !sourceDirty || !sourceRaw) return undefined;
    if (hasDirtyDescendant(component)) return undefined;
    const original = parseWith(0, sourceRaw);
    if (original.childCount !== 1) return undefined;
    const withSource = (source: string): PmNode =>
      component.type.create(
        { ...component.attrs, sourceDirty: false, sourceRaw: source },
        component.content,
        component.marks,
      );
    const isOriginal = original.child(0).eq(withSource(sourceRaw.trimStart()));
    return isOriginal ? withSource(sourceRaw) : undefined;
  }

  function withoutOpenedLines(node: PmNode): PmNode {
    if (node.isTextblock || node.childCount === 0) return node;
    const children = writtenChildren(node).map(withoutOpenedLines);
    const isWhole = children.length === node.childCount;
    const isSame = isWhole && children.every((child, i) => child === node.child(i));
    if (isSame && node.attrs.componentName === 'GFMCallout') return node;
    const written = isSame ? node : node.copy(Fragment.from(children));
    return asAuthored(written) ?? written;
  }

  const describeAuthoredElement = (
    doc: PmNode,
    name: string,
    serialize: (authored: PmNode) => MdastNodes,
  ): AuthoredElement | null => {
    const only = doc.childCount === 1 ? doc.firstChild : null;
    if (only?.type.name !== 'jsxComponent' || only.attrs.kind !== 'element') return null;
    const emitted = plainJsxFlowElement(serialize(only), name);
    if (!emitted) return null;
    return {
      attributes: attributeMeaning(emitted),
      children: canonicalJson(emitted.children),
    };
  };

  return {
    withoutOpenedLines,
    read(node, emitted, serialize) {
      const { sourceRaw, kind } = node.attrs;
      const componentName = emitted.name;
      if (kind !== 'element' || node.childCount === 0) return null;
      if (typeof componentName !== 'string' || componentName === '') return null;
      if (typeof sourceRaw !== 'string' || sourceRaw === '') return null;
      const body =
        splitAuthoredOpenTag(sourceRaw, componentName) ??
        legacyAuthoredBody(sourceRaw, componentName);
      if (!body) return null;
      const emittedChildren = canonicalJson(emitted.children);
      for (let parser = 0; parser < parsers.length; parser++) {
        const authored = authoredElement(`${parser}:${sourceRaw}`, () =>
          describeAuthoredElement(parseWith(parser, sourceRaw), componentName, serialize),
        );
        if (authored?.children !== emittedChildren) continue;
        return attributeMeaning(emitted) === authored.attributes
          ? { kind: 'verbatim' }
          : { kind: 'body', body };
      }
      return null;
    },
  };
}
