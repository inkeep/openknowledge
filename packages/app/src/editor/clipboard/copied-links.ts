import { wikiLinkHoldsTarget } from '@inkeep/openknowledge-core/extensions/wiki-link';
import {
  replaceHtmlTags,
  replaceTagReferenceAttrs,
  TAG_REFERENCE_ATTRIBUTES,
} from '@inkeep/openknowledge-core/markdown/raw-html';
import { normalizeReferenceLabel } from '@inkeep/openknowledge-core/markdown/reference-label';
import { authoredImageUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import { parseSrcset } from '@inkeep/openknowledge-core/utils/asset-href';
import {
  buildRelativeMarkdownHref,
  classifyMarkdownHref,
} from '@inkeep/openknowledge-core/utils/link-targets';
import {
  decodeHrefPathSegment,
  encodeHrefPath,
} from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { wikiLinkTargetForPage } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { Fragment, type Node } from '@tiptap/pm/model';
import { resolveNavigationTarget } from '../../components/navigation-targets';
import { isLiteralOnlyContext } from '../extensions/bare-html-image-decoration';
import { resolveAssetHrefPath, resolveDocumentForFileHref } from '../extensions/link-resolution';
import { DOC_RELATIVE_SRC_COMPONENTS } from '../extensions/media-render-props';
import { listedFileTargets } from '../listed-file-targets';
import type { PageListCacheSnapshot } from '../page-list-cache';
import { resolveUnresolvedWikiEmbedSrc, WIKI_EMBED_COMPONENTS } from '../wiki-embed-target';
import { markdownLinkUnlessWikiLinkHolds } from '../wiki-link-suggestion/picked-link';
import { opensCopiedHeading, type PlaceOnPage } from './copied-headings';
import type { CopyPage } from './own-clipboard-text';

function folder(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

export type Rebase = (content: Fragment) => Fragment;

interface Destination extends PlaceOnPage {
  readonly path: string | null;
}

interface CopiedAlong {
  readonly opensHere: (anchor: string) => boolean;
  readonly inlineLabels: (label: string) => boolean;
  readonly isSpare: (node: Node) => boolean;
}

function labelsIn(content: Fragment) {
  const definitions = new Map<string, string>();
  const links = new Set<string>();
  const pictures = new Set<string>();
  content.descendants(({ type, attrs, marks }) => {
    if (type.name === 'linkRefDef') {
      const label = normalizeReferenceLabel(attrs.label);
      if (!definitions.has(label)) definitions.set(label, attrs.href);
    }
    if (type.name === 'imageReference') pictures.add(normalizeReferenceLabel(attrs.identifier));
    for (const { attrs } of marks)
      if (attrs.refLabel) links.add(normalizeReferenceLabel(attrs.refLabel));
  });
  return { definitions, links, pictures };
}

export function linksForPaste(
  from: CopyPage,
  { path: to, page, at }: Destination,
  cache: PageListCacheSnapshot | null,
): Rebase | undefined {
  if (
    !to ||
    !cache?.confirmed ||
    !cache.documentIndex?.authoritative ||
    from.scope !== cache.scope ||
    cache.pagesByDocId?.get(from.id) !== from.path ||
    from.path === to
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

  const changesFolder = folder(from.path) !== folder(to);
  const pathToKeep = (resolve: (page: string) => { path: string; opens: string } | undefined) => {
    if (!changesFolder) return;
    const before = resolve(from.path);
    if (before && before.opens !== resolve(to)?.opens) return before.path;
  };

  const wikiAddress = (target: unknown, src: unknown) => {
    if (typeof target !== 'string') return;
    const path = pathToKeep((page) => {
      const original = page === from.path ? src : target;
      const resolved = resolveUnresolvedWikiEmbedSrc(original, target, page, cache) ?? original;
      if (typeof resolved !== 'string' || !resolved.startsWith('/')) return;
      const file = resolved.slice(1);
      if (cache.assetPaths?.has(file) || listedFileTargets(cache)?.has(file))
        return { path: file, opens: file };
    });
    if (!path) return;
    const name = `/${path}`;
    const written = wikiLinkHoldsTarget(name) && !name.includes('?') ? name : encodeHrefPath(name);
    return { target: written, sourceTarget: null, src: name };
  };

  const address = (href: unknown, { opensHere }: Pick<CopiedAlong, 'opensHere'>, media = false) => {
    if (typeof href !== 'string' || href.startsWith('/')) return;
    if (!media && href.startsWith('#') && href.length > 1) {
      const anchor = href.slice(1);
      if (opensHere(decodeHrefPathSegment(anchor))) return;
      return buildRelativeMarkdownHref(to, from.path, anchor);
    }
    const before = pathToKeep((page) => target(href, page, media));
    if (!before) return;
    const suffix = href.search(/[?#]/);
    const slash = (suffix < 0 ? href : href.slice(0, suffix)).endsWith('/') ? '/' : '';
    let path = buildRelativeMarkdownHref(to, before);
    if (folder(to) === `${before}/`) path = `.${path}`;
    const next = path + slash + (suffix < 0 ? '' : href.slice(suffix));
    if (next !== href) return next;
  };

  const copiedAlong = (content: Fragment): CopiedAlong => {
    const opensHere = opensCopiedHeading(content, { page, at }, from.headings);
    const { definitions, links, pictures } = labelsIn(content);
    const taken = definitions.size > 0 ? labelsIn(page.content).definitions : definitions;
    const clashes = (label: string) => {
      const href = definitions.get(label);
      return taken.has(label) && taken.get(label) !== (address(href, { opensHere }) ?? href);
    };
    return {
      opensHere,
      inlineLabels: (label) => !definitions.has(label) || clashes(label),
      isSpare: ({ type, attrs }) => {
        if (type.name !== 'linkRefDef') return false;
        const label = normalizeReferenceLabel(attrs.label);
        return links.has(label) && !pictures.has(label) && clashes(label);
      },
    };
  };

  const attribute = (name: string, value: unknown, along: CopiedAlong) => {
    if (typeof value !== 'string') return;
    if (name !== 'srcset') return address(value, along, name !== 'href');
    let next = '';
    let cursor = 0;
    for (const { url, urlStart } of parseSrcset(value)) {
      next += value.slice(cursor, urlStart) + (address(url, along, true) ?? url);
      cursor = urlStart + url.length;
    }
    next += value.slice(cursor);
    if (next !== value) return next;
  };

  const tagAddresses = (tag: string, along: CopiedAlong) =>
    replaceTagReferenceAttrs(
      tag,
      ({ name, value, whole, prefix }) => {
        const next = attribute(name.toLowerCase(), value, along);
        return next ? prefix + whole.slice(prefix.length).replace(value, () => next) : null;
      },
      'srcset',
    );

  const rewrite = (node: Node, parent: Node | null, along: CopiedAlong): Node => {
    const { type, attrs } = node;
    let result = node;
    for (const mark of node.marks) {
      if (mark.type.name !== 'link') continue;
      if (mark.attrs.sourceForm === 'wikiembed') {
        const embed = wikiAddress(mark.attrs.target, mark.attrs.href);
        if (embed) {
          const { src: href, ...target } = embed;
          const alias = mark.attrs.alias ?? node.text;
          const link = mark.type.create({ ...mark.attrs, ...target, href, alias });
          result = result.mark(link.addToSet(result.marks));
        }
        continue;
      }
      const href = address(mark.attrs.href, along);
      const label = mark.attrs.refLabel;
      const inline = label && mark.attrs.href && along.inlineLabels(normalizeReferenceLabel(label));
      if (!href && !inline) continue;
      const link = mark.type.create({
        ...mark.attrs,
        href: href ?? mark.attrs.href,
        ...(inline ? { linkStyle: 'inline', refLabel: null } : {}),
      });
      result = result.mark(link.addToSet(result.marks));
    }
    if (node.isText) {
      if (!node.text?.includes('<') || isLiteralOnlyContext(node, parent)) return result;
      const text = replaceHtmlTags(node.text, (tag) => tagAddresses(tag, along));
      return text === node.text ? result : type.schema.text(text, result.marks);
    }

    if (type.name === 'wikiLink' && !attrs.target && !along.opensHere(attrs.anchor)) {
      const { alias, anchor } = attrs;
      const link = { target: wikiLinkTargetForPage(from.path, cache.pages), alias, anchor };
      const written = markdownLinkUnlessWikiLinkHolds(link, { kind: 'page', path: from.path }, to);
      if (!written) return type.create(link, null, result.marks);
      const text = type.schema.nodeFromJSON(written);
      return text.mark(text.marks[0].addToSet(result.marks));
    }

    let next = attrs;
    if (type.name === 'linkRefDef') {
      const href = address(attrs.href, along);
      if (href) next = { ...attrs, href };
    } else if (type.name === 'image') {
      const src = address(authoredImageUrl(attrs.src, attrs.sourceUrl), along, true);
      if (src) next = { ...attrs, src, sourceUrl: null };
    } else if (
      attrs.kind === 'element' &&
      (type.name === 'jsxComponent' || type.name === 'jsxInline')
    ) {
      const props = { ...attrs.props };
      const isWrittenAsEmbed = 'sourceTarget' in props || attrs.sourceRaw.startsWith('![[');
      if (WIKI_EMBED_COMPONENTS.has(attrs.componentName) && isWrittenAsEmbed) {
        const embed = wikiAddress(props.target, props.src);
        if (embed) {
          Object.assign(props, embed);
          next = { ...attrs, props };
        }
      }
      if (type.name === 'jsxComponent' && attrs.componentName === 'CommonMarkImage') {
        props.src = authoredImageUrl(props.src, props.sourceUrl);
        delete props.sourceUrl;
      }
      for (const name of [...TAG_REFERENCE_ATTRIBUTES, 'srcset']) {
        if (name !== 'href' && !DOC_RELATIVE_SRC_COMPONENTS.has(attrs.componentName)) continue;
        const updated = attribute(name, props[name], along);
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
          ? { ...next, attributes, sourceRaw: tagAddresses(raw, along) }
          : { ...next, attributes, sourceDirty: true };
      }
    }
    const content = inside(node.content, node, along);
    if (content !== node.content && type.name === 'jsxComponent')
      next = { ...next, sourceDirty: true };
    return next === attrs ? result.copy(content) : type.create(next, content, result.marks);
  };

  function inside(content: Fragment, parent: Node | null, along: CopiedAlong): Fragment {
    if (!content.size) return content;
    const needed = content.content.filter((node) => !along.isSpare(node));
    const nodes = (needed.length > 0 ? needed : content.content).map((node) =>
      rewrite(node, parent, along),
    );
    return nodes.length !== content.childCount || nodes.some((node, i) => node !== content.child(i))
      ? Fragment.fromArray(nodes)
      : content;
  }
  return (content) => inside(content, null, copiedAlong(content));
}
