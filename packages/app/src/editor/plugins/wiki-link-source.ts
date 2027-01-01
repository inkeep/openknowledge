import {
  acceptCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  completionStatus,
  selectedCompletion,
} from '@codemirror/autocomplete';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { type EditorState, type Extension, Facet, Prec, RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import {
  renderWikiLink,
  wikiLinkHoldsTarget,
} from '@inkeep/openknowledge-core/extensions/wiki-link';
import { type HeadingToLink, headingsToLink } from '@inkeep/openknowledge-core/markdown';
import { readWikiLinkAt } from '@inkeep/openknowledge-core/markdown/inline-link';
import { isExternalWikiTarget } from '@inkeep/openknowledge-core/utils/link-targets';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import {
  buildWikiLinkAssetTargetKeys,
  isResolvedWikiLinkTarget,
  resolveWikiLinkTarget,
  resolveWikiLinkTargetPath,
  type WikiLinkLookupIndex,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { pushRoute } from '@/lib/app-route';
import { getBrainScopeGeneration, registerBrainScopeReset } from '@/lib/brain-scope';
import { listWikiLinkTargetHeadings } from '@/lib/document-versions-client';
import {
  type DocumentListing,
  lastDocumentListing,
  latestDocumentListing,
} from '@/lib/documents-fetch';
import { openExternalUrl } from '@/lib/external-link';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { hashFromAssetPath, hashFromListedDocOrNewPage } from '../../lib/doc-hash';
import type { DocumentIndex } from '../document-index';
import { resolveWikiLinkAssetTarget } from '../extensions/wiki-link-helpers';
import {
  computeFallbackAttrs,
  filterHeadings,
  filterPages,
  headingPagePath,
  loadWikiLinkContext,
  pageItemsOf,
  type WikiLinkContext,
  wikiLinkNameMatch,
} from '../extensions/wiki-link-suggestion';
import { frontmatterFenceLines } from '../frontmatter-fence-lines';
import {
  currentLinkSourcePath,
  navigateToMarkdownTarget,
  openHashHrefInNewTab,
  shouldOpenInNewTab,
} from '../internal-link-helpers';
import { isLinkValidationVisible } from '../link-validation-policy';
import type { PageListCacheSnapshot } from '../page-list-cache';
import { currentDocumentIndex, getPageListCache } from '../page-list-cache';
import { claimSingleFileLinkClick } from '../single-file-link-click';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import {
  resolveListedWikiEmbed,
  resolveUnresolvedWikiEmbedSrc,
  type TrackedFileListing,
} from '../wiki-embed-target';
import {
  markdownLinkUnlessWikiLinkHolds,
  type Picked,
  type PickedWikiLink,
} from '../wiki-link-suggestion/picked-link';
import { parseQuery, splitAlias } from '../wiki-link-suggestion/wiki-link-query';
import { sourceLinkRefresh } from './source-link-refresh';

const PAGES_CACHE_TTL_MS = 5_000;

const resolvedSourceTargets = new WeakMap<WikiLinkLookupIndex, Map<string, boolean>>();

const EMPTY_WIKI_LINK_LOOKUP: WikiLinkLookupIndex = {
  pages: new Set(),
  pagesBySlug: new Map(),
  pagesByBasename: new Map(),
  assetPaths: new Set(),
};
const headingsCache = new Map<string, { headings: HeadingToLink[]; time: number }>();
const contextCache = new Map<string, { context: WikiLinkContext; time: number }>();

registerBrainScopeReset(() => {
  headingsCache.clear();
  contextCache.clear();
});

function cachedWikiLinkContext(documentPath: string, now: number) {
  const cached = contextCache.get(documentPath);
  if (cached !== undefined && now - cached.time < PAGES_CACHE_TTL_MS) return cached.context;
}

async function getWikiLinkContext(documentPath: string | null): Promise<WikiLinkContext> {
  if (!documentPath) return loadWikiLinkContext(null);
  const now = Date.now();
  const cached = cachedWikiLinkContext(documentPath, now);
  if (cached) return cached;
  const scopeGeneration = getBrainScopeGeneration();
  const context = await loadWikiLinkContext(documentPath);
  if (scopeGeneration === getBrainScopeGeneration()) {
    contextCache.set(documentPath, { context, time: now });
  }
  return context;
}

function cachedHeadings(target: string, now: number) {
  const cached = headingsCache.get(target);
  if (cached !== undefined && now - cached.time < PAGES_CACHE_TTL_MS) return cached.headings;
}

async function getHeadings(target: string): Promise<HeadingToLink[]> {
  const now = Date.now();
  const cached = cachedHeadings(target, now);
  if (cached) return cached;
  const scopeGeneration = getBrainScopeGeneration();
  try {
    const headings = headingsToLink(await listWikiLinkTargetHeadings(target));
    if (scopeGeneration === getBrainScopeGeneration()) {
      headingsCache.set(target, { headings, time: now });
    }
    return headings;
  } catch (err) {
    console.warn('[wiki-link-source] heading fetch failed:', err);
    return [];
  }
}

const WIKI_LINK_RE = /\[\[[^[\]\n]*\]\]/g;
const literalNodes = new Set(['InlineCode', 'FencedCode', 'Escape']);
const literalNodesWhileTyping = new Set([...literalNodes, 'CodeBlock']);

function wikiLinkAllowed(state: EditorState, literals = literalNodes) {
  const tree = syntaxTree(state);
  const bodyStart = frontmatterFenceLines(state.doc)?.close.to ?? 0;
  return (pos: number) => {
    if (pos >= tree.length) return false;
    const cursor = tree.resolve(pos, 1).cursor();
    do {
      if (literals.has(cursor.name) && cursor.from >= bodyStart) return false;
    } while (cursor.parent());
    return true;
  };
}

const wikiLinkMark = Decoration.mark({ class: 'cm-wiki-link' });
const wikiLinkBrokenMark = Decoration.mark({
  class: 'cm-wiki-link cm-wiki-link-broken',
});

const sourceTargets = new WeakMap<
  PageListCacheSnapshot,
  PageListCacheSnapshot & WikiLinkLookupIndex
>();

export function indexSourceTargets(list: PageListCacheSnapshot) {
  const shared = sourceTargets.get(list);
  if (shared) return shared;
  const targets = {
    ...list,
    assetTargetKeys: buildWikiLinkAssetTargetKeys(list.assetPaths ?? [], list.filePaths ?? []),
  };
  sourceTargets.set(list, targets);
  return targets;
}

export type SourceWikiLinkDestination =
  | { kind: 'external'; url: string }
  | { kind: 'hash'; href: string };

export function resolveSourceWikiLinkDestination(
  target: string,
  anchor: string | null,
  lookup: WikiLinkLookupIndex & TrackedFileListing,
  index: DocumentIndex,
  embeddedIn?: string,
): SourceWikiLinkDestination | null {
  const classified = resolveWikiLinkTarget(target, anchor, lookup);
  if (!classified) return null;
  if (classified.kind === 'external') return { kind: 'external', url: classified.url };
  const embedded =
    embeddedIn === undefined ? undefined : resolveListedWikiEmbed(target, embeddedIn, lookup);
  if (embedded?.kind === 'file') return { kind: 'hash', href: hashFromAssetPath(embedded.path) };
  if (embedded === undefined && classified.kind === 'asset') {
    const { assetPaths = new Set<string>(), filePaths } = lookup;
    const assetPath =
      resolveWikiLinkAssetTarget(classified.url, assetPaths, filePaths) ??
      classified.url.replace(/^\//, '');
    return { kind: 'hash', href: hashFromAssetPath(assetPath) };
  }
  const documentPath = embedded?.path ?? resolveWikiLinkTargetPath(target, lookup) ?? target;
  const href = hashFromListedDocOrNewPage(index, lookup.pages, documentPath, anchor);
  return href === null ? null : { kind: 'hash', href };
}

function sourceTarget(inner: string) {
  return inner.split(/#|\\?\|/, 1)[0].trim();
}

export function wikiLinkSourceClass(
  inner: string,
  lookup: WikiLinkLookupIndex | null,
  knownTargets?: ReadonlySet<string> | null,
): string {
  if (lookup === null) return 'cm-wiki-link';
  const target = sourceTarget(inner);
  let resolved = resolvedSourceTargets.get(lookup);
  if (!resolved) {
    resolved = new Map();
    resolvedSourceTargets.set(lookup, resolved);
  }
  let targetResolved = resolved.get(target);
  if (target && targetResolved === undefined) {
    targetResolved = isExternalWikiTarget(target) || isResolvedWikiLinkTarget(target, lookup);
    resolved.set(target, targetResolved);
  }
  return target &&
    !targetResolved &&
    !(knownTargets && resolveName(knownTargets, target)) &&
    isLinkValidationVisible()
    ? 'cm-wiki-link cm-wiki-link-broken'
    : 'cm-wiki-link';
}

const editorPagePath = Facet.define<string>();

function embedPath(view: EditorView, start: number, target: string) {
  if (!target.includes('/') || !isEmbed(view.state, start)) return;
  const path = view.state.facet(editorPagePath)[0];
  return resolveUnresolvedWikiEmbedSrc(target, target, path, getPageListCache())?.slice(1);
}

function buildDecorations(view: EditorView, lookup: PageListCacheSnapshot | null): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const list = lookup?.confirmed === false ? null : lookup;

  const allowed = wikiLinkAllowed(view.state);
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    for (const m of text.matchAll(WIKI_LINK_RE)) {
      const start = from + m.index;
      if (!allowed(start)) continue;
      const isOnThisPage = m[0].startsWith('[[#');
      if (isOnThisPage && !readWikiLinkAt(text, m.index)) continue;
      const inner = m[0].slice(2, -2);
      const file = embedPath(view, start, sourceTarget(inner));
      const className = isOnThisPage
        ? 'cm-wiki-link'
        : wikiLinkSourceClass(inner, list, list?.folderPaths);
      const broken = file === undefined && className.includes('cm-wiki-link-broken');
      const mark = broken ? wikiLinkBrokenMark : wikiLinkMark;
      builder.add(start, start + m[0].length, mark);
    }
  }
  return builder.finish();
}

const wikiLinkDecorations = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private cacheAtBuild = getPageListCache();
    private validationVisibleAtBuild = isLinkValidationVisible();
    private lookup = this.cacheAtBuild && indexSourceTargets(this.cacheAtBuild);

    constructor(view: EditorView) {
      this.decorations = buildDecorations(view, this.lookup);
    }

    update(update: ViewUpdate) {
      const cache = getPageListCache();
      const validationVisible = isLinkValidationVisible();
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state) ||
        this.cacheAtBuild !== cache ||
        this.validationVisibleAtBuild !== validationVisible
      ) {
        if (this.cacheAtBuild !== cache) {
          this.cacheAtBuild = cache;
          this.lookup = cache && indexSourceTargets(cache);
        }
        this.validationVisibleAtBuild = validationVisible;
        this.decorations = buildDecorations(update.view, this.lookup);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

function isEmbed(state: EditorState, linkStart: number): boolean {
  if (linkStart === 0 || state.sliceDoc(linkStart - 1, linkStart) !== '!') return false;
  const inProperties = linkStart <= (frontmatterFenceLines(state.doc)?.close.to ?? 0);
  return !inProperties && wikiLinkAllowed(state)(linkStart - 1);
}

const wikiLinkClickHandler = EditorView.domEventHandlers({
  mousedown(event: MouseEvent, view: EditorView) {
    if (!event.ctrlKey && !event.metaKey) return false;
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null) return false;

    const line = view.state.doc.lineAt(pos);
    for (const m of line.text.matchAll(WIKI_LINK_RE)) {
      const start = line.from + m.index;
      const end = start + m[0].length;
      if (pos >= start && pos <= end) {
        if (!wikiLinkAllowed(view.state)(start)) return false;
        const link = readWikiLinkAt(line.text, m.index);
        if (!link) return false;
        const { target, anchor } = link;
        if (!target && anchor) {
          event.preventDefault();
          navigateToMarkdownTarget({ kind: 'anchor', anchor: encodeURIComponent(anchor) });
          return true;
        }
        const sourcePath = currentLinkSourcePath();
        const claimed = claimSingleFileLinkClick({ text: target, kind: 'wiki' }, sourcePath, {
          repeat: event.detail > 1,
        });
        if (claimed !== null) {
          if (claimed) event.preventDefault();
          return claimed;
        }
        const destination = resolveSourceWikiLinkDestination(
          target,
          anchor,
          getPageListCache() ?? EMPTY_WIKI_LINK_LOOKUP,
          currentDocumentIndex(),
          isEmbed(view.state, start)
            ? sourcePath || view.state.facet(editorPagePath)[0]
            : undefined,
        );
        if (!destination) return false;
        event.preventDefault();
        if (destination.kind === 'external') {
          openExternalUrl(destination.url, { newWindow: shouldOpenInNewTab(event) });
        } else if (shouldOpenInNewTab(event)) {
          openHashHrefInNewTab(destination.href);
        } else {
          pushRoute(destination.href);
        }
        return true;
      }
    }
    return false;
  },
});

function isInTable(state: EditorState, pos: number) {
  const cursor = syntaxTree(state).resolve(pos, 1).cursor();
  do {
    if (cursor.name === 'Table') return true;
  } while (cursor.parent());
  return false;
}

function replaceTypedLink(
  view: EditorView,
  typed: { readonly from: number; readonly to: number },
  link: PickedWikiLink,
  picked: Picked | null,
  fromDocumentPath: string,
): void {
  const closed = view.state.doc.sliceString(typed.to, typed.to + 2) === ']]';
  const markdownLink = picked && markdownLinkUnlessWikiLinkHolds(link, picked, fromDocumentPath);
  const written =
    markdownLink === null
      ? renderWikiLink(link)
      : getSharedMarkdownManager()
          .serialize({ type: 'doc', content: [{ type: 'paragraph', content: [markdownLink] }] })
          .trimEnd();
  const escapesBars =
    view.state.sliceDoc(typed.from, typed.to).includes('\\|') || isInTable(view.state, typed.from);
  const insert = escapesBars ? written.replace(/\\?\|/g, '\\|') : written;
  view.dispatch({
    changes: { from: typed.from, to: closed ? typed.to + 2 : typed.to, insert },
    selection: { anchor: typed.from + insert.length },
  });
}

function wikiLinkQuery(state: EditorState, pos: number) {
  const match = state.sliceDoc(state.doc.lineAt(pos).from, pos).match(/\[\[([^[\]]*)$/);
  if (!match || !wikiLinkAllowed(state, literalNodesWhileTyping)(pos - match[0].length))
    return null;
  const text = match[1];
  const { address, alias } = splitAlias(text);
  return { text, address, alias, ...parseQuery(address), from: pos - text.length };
}

function headingCompletion(
  headings: HeadingToLink[],
  { pageTarget, alias, anchorQuery, from }: NonNullable<ReturnType<typeof wikiLinkQuery>>,
  currentPath: string | null,
) {
  if (!headings.length) return null;
  const filtered = filterHeadings(headings, anchorQuery);
  if (!filtered.length) return null;
  return {
    from: from + pageTarget.length + 1,
    filter: false,
    options: filtered.map((h) => ({
      type: 'wikiLink',
      label: h.text,
      detail: `H${h.level}`,
      apply(view: EditorView, _c: unknown, from: number, to: number) {
        const target = pageTarget.trim();
        replaceTypedLink(
          view,
          { from: from - pageTarget.length - 3, to },
          { target, alias: alias ?? (h.alias ? `${target}#${h.alias}` : null), anchor: h.slug },
          { kind: 'page', path: headingPagePath(pageTarget) },
          currentPath ?? '',
        );
      },
    })),
  } satisfies CompletionResult;
}

async function wikiLinkCompletionSource(
  context: CompletionContext,
  currentPath: string | null,
): Promise<CompletionResult | null> {
  const query = wikiLinkQuery(context.state, context.pos);
  if (query === null) return null;
  const behind = context.state.sliceDoc(context.pos, context.state.doc.lineAt(context.pos).to);
  const isInsideLink = /^[^[\]]+\]\]/.test(behind);
  const wasLeftOpen = /^(?:\s|$)/.test(behind);
  if (isInsideLink || (wasLeftOpen && !context.explicit)) return null;
  if (query.pageTarget) {
    return headingCompletion(await getHeadings(query.pageTarget), query, currentPath);
  }

  const [entries, linkContext] = await Promise.all([
    latestDocumentListing(),
    getWikiLinkContext(currentPath),
  ]);
  const options = pageOptions(query.text, currentPath, entries, linkContext);
  return { from: query.from, filter: false, options };
}

function pageOptions(
  query: string,
  currentPath: string | null,
  entries: DocumentListing['entries'],
  context: WikiLinkContext | undefined,
) {
  function option(label: string, link: PickedWikiLink, picked: Picked | null, detail?: string) {
    return {
      type: 'wikiLink',
      label,
      detail,
      apply(view, _c, from, to) {
        replaceTypedLink(view, { from: from - 2, to }, link, picked, currentPath ?? '');
      },
    } satisfies Completion;
  }
  const { address, alias } = splitAlias(query);
  const filtered = filterPages(pageItemsOf(entries, {}), address, context);
  const options = filtered.map((p) =>
    option(
      p.title,
      {
        target: p.documentPath,
        alias: alias ?? (p.kind === 'asset' ? p.title : null),
        anchor: null,
      },
      { kind: p.kind === 'asset' ? 'file' : 'page', path: p.documentPath },
      p.title !== p.documentPath ? p.documentPath : undefined,
    ),
  );
  const first = filtered[0];
  const match = first && wikiLinkNameMatch(query, first);
  const offerTypedName = first ? match !== 'word' : wikiLinkHoldsTarget(address.trim());
  const link = query && offerTypedName ? computeFallbackAttrs(query) : null;
  if (!link) return options;
  const typedName = option(renderWikiLink(link), link, null);
  return match === 'part' ? [...options, typedName] : [typedName, ...options];
}

const completeWikiLink = Prec.highest(
  EditorView.domEventHandlers({
    keydown(event, view) {
      if (event.key !== 'Enter' && event.key !== 'Tab') return false;
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
      const { state } = view;
      const { main, ranges } = state.selection;
      if (state.readOnly || !main.empty || ranges.length !== 1 || isNativeImeCompositionKey(event))
        return false;
      const status = completionStatus(state);
      if (event.key === 'Tab' && status === 'active') {
        return selectedCompletion(state)?.type === 'wikiLink' && acceptCompletion(view);
      }
      if (status !== 'pending' || selectedCompletion(state)) return false;
      if (state.sliceDoc(main.head, main.head + 2) !== ']]') return false;
      const query = wikiLinkQuery(state, main.head);
      if (!query?.address) return false;
      const path = state.facet(editorPagePath)[0];
      if (query.mode === 'anchor') {
        if (!query.pageTarget || !query.anchorQuery.trim()) return false;
        const headings = cachedHeadings(query.pageTarget, Date.now());
        const result = headings && headingCompletion(headings, query, path);
        if (!result) return false;
        const [first] = result.options;
        first.apply(view, first, result.from, main.head);
        return true;
      }
      const context = cachedWikiLinkContext(path, Date.now());
      const [first] = pageOptions(query.text, path, lastDocumentListing(), context);
      if (!first) return false;
      first.apply(view, first, query.from, main.head);
      return true;
    },
  }),
);

const wikiLinkTheme = EditorView.theme({
  '.cm-wiki-link': {
    color: 'var(--link-color)',
    fontWeight: '500',
  },
  '.cm-wiki-link:hover': {
    textDecoration: 'underline',
    cursor: 'pointer',
  },
});

export function createWikiLinkSourceExtension(currentPath: string | null = null): Extension {
  return [
    editorPagePath.of(currentPath ?? currentLinkSourcePath()),
    sourceLinkRefresh,
    completeWikiLink,
    wikiLinkDecorations,
    wikiLinkClickHandler,
    wikiLinkTheme,
    markdownLanguage.data.of({
      autocomplete: (context: CompletionContext) => wikiLinkCompletionSource(context, currentPath),
    }),
  ];
}
