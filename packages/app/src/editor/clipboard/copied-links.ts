import {
  replaceHtmlTags,
  replaceTagReferenceAttrs,
  TAG_REFERENCE_ATTRIBUTES,
} from '@inkeep/openknowledge-core/markdown/raw-html';
import { authoredImageUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import { parseSrcset } from '@inkeep/openknowledge-core/utils/asset-href';
import {
  buildRelativeMarkdownHref,
  classifyMarkdownHref,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { Fragment, type Node } from '@tiptap/pm/model';
import { resolveNavigationTarget } from '../../components/navigation-targets';
import { isLiteralOnlyContext } from '../extensions/bare-html-image-decoration';
import { resolveAssetHrefPath, resolveDocumentForFileHref } from '../extensions/link-resolution';
import { DOC_RELATIVE_SRC_COMPONENTS } from '../extensions/media-render-props';
import { listedFileTargets } from '../listed-file-targets';
import type { PageListCacheSnapshot } from '../page-list-cache';
import type { CopyPage } from './own-clipboard-text';

function folder(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

export type Rebase = (content: Fragment) => Fragment;

export function linksForPaste(
  from: CopyPage,
  to: string | null,
  cache: PageListCacheSnapshot | null,
): Rebase | undefined {
  if (
    !to ||
    !cache?.confirmed ||
    !cache.documentIndex?.authoritative ||
    from.scope !== cache.scope ||
    cache.pagesByDocId?.get(from.id) !== from.path ||
    folder(from.path) === folder(to)
  )
    return;

  const target = (href: string, documentPath: string, media: boolean) => {
    const link = media ? null : classifyMarkdownHref(href, documentPath);
    if (link?.kind === 'doc') {
      const path = link.documentPath;
      const opened = resolveNavigationTarget(path, {
        pages: cache.pages,
        folderPaths: cache.folderPaths,
      });
      if (opened.kind === 'folder') return { path, opens: opened.folderPath };
      if (opened.kind === 'doc' || opened.kind === 'folder-index')
        return { path, opens: opened.documentPath };
    }
    const file = resolveAssetHrefPath(
      href,
      documentPath,
      cache.assetPaths,
      listedFileTargets(cache),
      { literal: false },
    );
    if (file) return { path: file, opens: file };
    if (link?.kind === 'asset') {
      const page = resolveDocumentForFileHref(href, documentPath, cache.pages, { literal: false });
      if (page) return { path: page, opens: page };
    }
  };

  const address = (href: unknown, media = false) => {
    if (typeof href !== 'string' || href.startsWith('/')) return;
    const before = target(href, from.path, media);
    if (!before || before.opens === target(href, to, media)?.opens) return;
    const suffix = href.search(/[?#]/);
    const slash = (suffix < 0 ? href : href.slice(0, suffix)).endsWith('/') ? '/' : '';
    let path = buildRelativeMarkdownHref(to, before.path);
    if (folder(to) === `${before.path}/`) path = `.${path}`;
    const next = path + slash + (suffix < 0 ? '' : href.slice(suffix));
    if (next !== href) return next;
  };

  const attribute = (name: string, value: unknown) => {
    if (typeof value !== 'string') return;
    if (name !== 'srcset') return address(value, name !== 'href');
    let next = '';
    let cursor = 0;
    for (const { url, urlStart } of parseSrcset(value)) {
      next += value.slice(cursor, urlStart) + (address(url, true) ?? url);
      cursor = urlStart + url.length;
    }
    next += value.slice(cursor);
    if (next !== value) return next;
  };

  const tagAddresses = (tag: string) =>
    replaceTagReferenceAttrs(
      tag,
      ({ name, value, whole, prefix }) => {
        const next = attribute(name.toLowerCase(), value);
        return next ? prefix + whole.slice(prefix.length).replace(value, () => next) : null;
      },
      'srcset',
    );

  const rewrite = (node: Node, parent: Node | null): Node => {
    const { type, attrs } = node;
    let result = node;
    for (const mark of node.marks) {
      if (mark.type.name !== 'link' || mark.attrs.sourceForm === 'wikiembed') continue;
      const href = address(mark.attrs.href);
      if (href)
        result = result.mark(mark.type.create({ ...mark.attrs, href }).addToSet(result.marks));
    }
    if (node.isText) {
      if (!node.text?.includes('<') || isLiteralOnlyContext(node, parent)) return result;
      const text = replaceHtmlTags(node.text, tagAddresses);
      return text === node.text ? result : type.schema.text(text, result.marks);
    }

    let next = attrs;
    if (type.name === 'linkRefDef') {
      const href = address(attrs.href);
      if (href) next = { ...attrs, href };
    } else if (type.name === 'image') {
      const src = address(authoredImageUrl(attrs.src, attrs.sourceUrl), true);
      if (src) next = { ...attrs, src, sourceUrl: null };
    } else if (
      attrs.kind === 'element' &&
      (type.name === 'jsxComponent' || type.name === 'jsxInline')
    ) {
      const props = { ...attrs.props };
      if (type.name === 'jsxComponent' && attrs.componentName === 'CommonMarkImage') {
        props.src = authoredImageUrl(props.src, props.sourceUrl);
        delete props.sourceUrl;
      }
      for (const name of [...TAG_REFERENCE_ATTRIBUTES, 'srcset']) {
        if (name !== 'href' && !DOC_RELATIVE_SRC_COMPONENTS.has(attrs.componentName)) continue;
        const updated = attribute(name, props[name]);
        if (!updated) continue;
        props[name] = updated;
        next = { ...attrs, props };
      }
      if (next !== attrs) {
        const attributes = attrs.attributes.map((attr: { name: string }) =>
          props[attr.name] === attrs.props[attr.name] ? attr : { ...attr, value: props[attr.name] },
        );
        const raw = attrs.sourceRaw;
        next = raw.startsWith('<')
          ? { ...next, attributes, sourceRaw: tagAddresses(raw) }
          : { ...next, attributes, sourceDirty: true };
      }
    }
    const content = inside(node.content, node);
    if (content !== node.content && type.name === 'jsxComponent')
      next = { ...next, sourceDirty: true };
    return next === attrs ? result.copy(content) : type.create(next, content, result.marks);
  };

  function inside(content: Fragment, parent: Node | null): Fragment {
    if (!content.size) return content;
    const nodes = content.content.map((node) => rewrite(node, parent));
    return nodes.some((node, i) => node !== content.child(i)) ? Fragment.fromArray(nodes) : content;
  }
  return (content) => inside(content, null);
}
