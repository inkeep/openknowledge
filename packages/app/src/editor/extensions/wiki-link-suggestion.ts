import { wikiLinkStem } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { IMAGE_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import { parseWikiLink, renderWikiLink } from '@inkeep/openknowledge-core/extensions/wiki-link';
import {
  type HeadingToLink,
  headingsToLink,
  linkByShownWords,
} from '@inkeep/openknowledge-core/markdown';
import { readWikiImageAlias } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import {
  type BrainSearchCorpus,
  type BrainSearchDocument,
  type BrainSearchKind,
  brainSearchBasename,
  createBrainSearchCorpus,
  createBrainSearchDocument,
  MAX_BRAIN_SEARCH_LIMIT,
  searchBrainCorpus,
  searchKey,
} from '@inkeep/openknowledge-core/search/brain-search';
import { isHiddenPath } from '@inkeep/openknowledge-core/util/doc-name';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { type HeadingEntry, toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import {
  resolveWikiLinkTargetPath,
  wikiLinkTargetForPage,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { t } from '@lingui/core/macro';
import type { Editor, JSONContent, Range } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { hasLinkGraph } from '@/lib/brain-capabilities';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import { listWikiLinkTargetHeadings } from '@/lib/document-versions-client';
import { type DocumentListing, fetchDocumentListShared } from '@/lib/documents-fetch';
import { listBacklinks, listForwardLinks } from '@/lib/link-graph-client';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import { nameHolds, nameWordMatcher, searchNames } from '@/lib/name-search';
import { shownLinkNamer } from '../anchor-target';
import { followsWordLetter } from '../find-replace/literal-matcher';
import { getPageListCache } from '../page-list-cache';
import { placeCaretOnLineBelowPicture } from '../selection/place-caret';
import { MAX_SUGGESTIONS } from '../suggestion-menu/SuggestionList';
import { type SuggestionSource, suggestionMenu } from '../suggestion-menu/suggestion-menu';
import { isSelectionInTableCell } from '../table-cell-context';
import { getEditorContentMarkdownManager } from '../utils/md-singleton';
import { markdownLinkUnlessWikiLinkHolds, type Picked } from '../wiki-link-suggestion/picked-link';
import { WikiLinkSuggestionMenu } from '../wiki-link-suggestion/WikiLinkSuggestionMenu';
import { parseQuery, splitAlias, wikiLinkAtCaret } from '../wiki-link-suggestion/wiki-link-query';
import { isUserIntentOrigin } from './autonomous-fragment-edit';
import { getEditorPath } from './doc-context';
import { headingAnchorTargets, headingWords, shownHeading } from './heading-anchors';
import { suggestionAllow, wikiLinkSuggestionKey } from './suggestion-allow';
import { rangeOfTyped } from './suggestion-ime';
import { buildUnresolvedWikiLinkAttrs } from './wiki-link-helpers';

export interface PageItem {
  kind?: 'page' | 'asset' | 'folder';
  documentPath: string;
  title: string;
}

export type WikiLinkSuggestionItem =
  | { kind: 'page'; documentPath: string; title: string }
  | { kind: 'asset'; target: string; path: string; title: string }
  | { kind: FallbackRowKind; documentPath: string; title: string; actionLabel: string }
  | ({ kind: 'anchor'; documentPath: string } & HeadingToLink);

export type FallbackRowKind = 'create' | 'link';

export function wikiLinkItemKey(item: WikiLinkSuggestionItem): string {
  if (item.kind === 'asset') return item.target;
  return item.kind === 'anchor' ? `${item.documentPath}#${item.slug}` : item.documentPath;
}

type WikiLinkAttrs = { target: string; alias: string | null; anchor: string | null };

export interface WikiLinkContext {
  currentPath: string | null;
  connectedPaths: ReadonlySet<string>;
}

const EMPTY_WIKI_LINK_CONTEXT: WikiLinkContext = {
  currentPath: null,
  connectedPaths: new Set(),
};

const SKILL_FOLDER_SEGMENTS: ReadonlySet<string> = new Set(['.agents', '.claude', '.cursor']);

const SKILL_FOLDER_PENALTY = 200;
const LINK_GRAPH_BOOST = 100;
const CURRENT_PAGE_BOOST = 50;

export function isSkillFolderDoc(documentPath: string): boolean {
  return documentPath.split('/').some((segment) => SKILL_FOLDER_SEGMENTS.has(segment));
}

export function autocompleteBoost(documentPath: string, context: WikiLinkContext): number {
  let boost = 0;
  if (isSkillFolderDoc(documentPath)) boost -= SKILL_FOLDER_PENALTY;
  if (context.currentPath !== null && documentPath === context.currentPath) {
    boost += CURRENT_PAGE_BOOST;
  } else if (context.connectedPaths.has(documentPath)) {
    boost += LINK_GRAPH_BOOST;
  }
  return boost;
}

interface SuggestionSearchCorpus<T> {
  fingerprint: string;
  byId: ReadonlyMap<string, T>;
  corpus: BrainSearchCorpus;
}

const PAGE_SEARCH_CORPUS_CACHE_SLOTS = 2;
const cachedPageSearchCorpora = new Map<string, SuggestionSearchCorpus<PageItem>>();
let cachedHeadingSearchCorpus: SuggestionSearchCorpus<HeadingToLink> | null = null;

export function filterPages(
  pages: PageItem[],
  query: string,
  context: WikiLinkContext = EMPTY_WIKI_LINK_CONTEXT,
  limit: number = MAX_SUGGESTIONS,
): PageItem[] {
  if (!query) {
    return pages
      .map((page, index) => ({ page, index, boost: autocompleteBoost(page.documentPath, context) }))
      .sort((a, b) => b.boost - a.boost || a.index - b.index)
      .slice(0, limit)
      .map((entry) => entry.page);
  }
  const searchCorpus = getCachedPageSearchCorpus(pages);
  return searchNames(searchCorpus.corpus, query, {
    intent: 'autocomplete',
    limit: MAX_BRAIN_SEARCH_LIMIT,
  })
    .flatMap((result) => {
      const page = searchCorpus.byId.get(result.document.id);
      return page === undefined
        ? []
        : [
            {
              page,
              result,
              adjusted: result.score + autocompleteBoost(page.documentPath, context),
            },
          ];
    })
    .sort(
      (a, b) =>
        b.adjusted - a.adjusted || a.result.document.path.localeCompare(b.result.document.path),
    )
    .slice(0, limit)
    .map((entry) => entry.page);
}

function pageSearchKind(item: PageItem): BrainSearchKind {
  if (item.kind === 'folder') return 'folder';
  if (item.kind === 'asset') return 'file';
  return 'page';
}

function pageSearchId(item: PageItem): string {
  return `${pageSearchKind(item)}:${item.documentPath}`;
}

function pageSearchDocument(item: PageItem): BrainSearchDocument {
  const kind = pageSearchKind(item);
  const document = createBrainSearchDocument({
    kind,
    path: kind === 'page' ? wikiLinkStem(item.documentPath) : item.documentPath,
    title: item.title,
  });
  return { ...document, id: pageSearchId(item) };
}

function getCachedPageSearchCorpus(pages: readonly PageItem[]): SuggestionSearchCorpus<PageItem> {
  const fingerprint = pages
    .map((page) => `${page.kind ?? 'page'}\u0000${page.documentPath}\u0000${page.title}`)
    .join('\u0001');
  const cached = cachedPageSearchCorpora.get(fingerprint);
  if (cached) {
    cachedPageSearchCorpora.delete(fingerprint);
    cachedPageSearchCorpora.set(fingerprint, cached);
    return cached;
  }
  const built: SuggestionSearchCorpus<PageItem> = {
    fingerprint,
    byId: new Map(pages.map((page) => [pageSearchId(page), page])),
    corpus: createBrainSearchCorpus(pages.map(pageSearchDocument)),
  };
  cachedPageSearchCorpora.set(fingerprint, built);
  while (cachedPageSearchCorpora.size > PAGE_SEARCH_CORPUS_CACHE_SLOTS) {
    const oldest = cachedPageSearchCorpora.keys().next().value;
    if (oldest === undefined) break;
    cachedPageSearchCorpora.delete(oldest);
  }
  return built;
}

function getCachedHeadingSearchCorpus(
  headings: readonly HeadingToLink[],
): SuggestionSearchCorpus<HeadingToLink> {
  const fingerprint = headings
    .map(({ slug, level, text, alias }) => [slug, level, text, alias].join('\u0000'))
    .join('\u0001');
  if (cachedHeadingSearchCorpus?.fingerprint === fingerprint) return cachedHeadingSearchCorpus;
  cachedHeadingSearchCorpus = {
    fingerprint,
    byId: new Map(headings.map((heading) => [`page:${heading.slug}`, heading])),
    corpus: createBrainSearchCorpus(
      headings.map((heading) =>
        createBrainSearchDocument({
          kind: 'page',
          path: heading.slug,
          title: heading.text,
        }),
      ),
    ),
  };
  return cachedHeadingSearchCorpus;
}

export function filterHeadings(headings: HeadingToLink[], anchorQuery: string): HeadingToLink[] {
  if (!anchorQuery) return headings.slice(0, MAX_SUGGESTIONS);
  const searchCorpus = getCachedHeadingSearchCorpus(headings);
  return searchBrainCorpus(searchCorpus.corpus, anchorQuery, {
    intent: 'autocomplete',
    limit: MAX_SUGGESTIONS,
  })
    .map((result) => searchCorpus.byId.get(result.document.id))
    .filter((heading) => !!heading);
}

export function wikiLinkNameMatch(query: string, { documentPath: path, title, kind }: PageItem) {
  const { address } = splitAlias(query);
  const name = brainSearchBasename(path);
  const dot = address.lastIndexOf('.');
  const typed = address.slice(dot + 1).toLowerCase();
  const extension = extensionOf(name);
  const typesExtension =
    dot > 0 && (typed === 'md' ? extension === typed : extension.startsWith(typed));
  const words = typesExtension ? address.slice(0, dot) : address;
  const entry = {
    path,
    name,
    title: title === path || title === wikiLinkStem(path) ? name : title,
    bodyIndexed: kind !== 'asset',
  };
  const match = nameWordMatcher(words)(entry);
  if (match === 'whole' || match === 'prefix') return 'word';
  return nameHolds(words, entry) ? 'part' : undefined;
}

export function buildSuggestionItems(
  pages: PageItem[],
  query: string,
  context: WikiLinkContext = EMPTY_WIKI_LINK_CONTEXT,
  fallbackRow: FallbackRowKind = 'create',
): WikiLinkSuggestionItem[] {
  const filtered = filterPages(pages, query, context).filter((item) => item.kind !== 'folder');
  const matches = filtered.map<WikiLinkSuggestionItem>((item) =>
    item.kind === 'asset'
      ? {
          kind: 'asset',
          target: item.documentPath,
          path: item.documentPath.replace(/^\//, ''),
          title: item.title,
        }
      : { kind: 'page', documentPath: item.documentPath, title: item.title },
  );
  const typed = searchKey(query.trim());
  if (
    !typed ||
    filtered.some(({ documentPath, title }) => {
      const name = brainSearchBasename(documentPath);
      return [documentPath, name, wikiLinkStem(documentPath), wikiLinkStem(name), title].some(
        (value) => searchKey(value) === typed,
      );
    })
  )
    return matches;

  const attrs = buildUnresolvedWikiLinkAttrs(query);
  if (!attrs) return matches;

  const title = query.trim();
  return [
    ...matches,
    {
      kind: fallbackRow,
      documentPath: attrs.target,
      title,
      actionLabel:
        fallbackRow === 'link'
          ? t`Insert link to “${title}”`
          : t`Insert unresolved link "${title}"`,
    },
  ];
}

export function buildAnchorItems(
  documentPath: string,
  headings: HeadingToLink[],
  anchorQuery: string,
): WikiLinkSuggestionItem[] {
  return filterHeadings(headings, anchorQuery).map((heading) => ({
    kind: 'anchor',
    documentPath,
    ...heading,
  }));
}

function readOwnHeadingLink(written: string): WikiLinkAttrs | null {
  const link = written.indexOf('[', 2) < 0 ? parseWikiLink(written) : null;
  return link && { target: link.target, alias: link.alias, anchor: link.anchor };
}

export function computeFallbackAttrs(query: string, embed = false): WikiLinkAttrs | null {
  const { address, alias } = embed ? { address: query, alias: null } : splitAlias(query);
  const { mode, pageTarget, anchorQuery } = parseQuery(address);
  if (mode === 'anchor' && !pageTarget) return readOwnHeadingLink(`[[${query}]]`);
  if (mode === 'anchor') return { target: pageTarget, alias, anchor: anchorQuery.trim() || null };
  const page = buildUnresolvedWikiLinkAttrs(address);
  return page && { ...page, alias: alias ?? page.alias };
}

export function wikiLinkMatcher(config: {
  $position: ResolvedPos;
}): { range: { from: number; to: number }; query: string; text: string } | null {
  const { $position } = config;
  const textBefore = $position.parent.textBetween(0, $position.parentOffset, undefined, '\ufffc');
  const typed = textBefore.slice(textBefore.lastIndexOf('[['));
  const match = typed.match(/^\[\[([^\]\n\ufffc]*)$/);
  if (!match) return null;

  const range = rangeOfTyped($position, typed);
  if (!range) return null;
  const query = match[1];
  if (!query.includes('|')) return { range, query, text: typed };
  const { address, alias } = splitAlias(query);
  if (asksForEmbed($position.doc.resolve(range.from))) {
    return { range, query: alias?.includes('#') ? address : query, text: typed };
  }
  if (alias?.includes('[')) return null;
  if (address.startsWith('#') && alias && !readOwnHeadingLink(`[[#heading|${alias}]]`)) return null;
  return { range, query: address, text: typed };
}

export interface FetchPagesOptions {
  includeFolders?: boolean;
}

export async function fetchPages(options: FetchPagesOptions = {}): Promise<PageItem[]> {
  const { entries } = await fetchDocumentListShared();
  return pageItemsOf(entries, options);
}

export function pageItemsOf(
  entries: DocumentListing['entries'],
  options: FetchPagesOptions,
): PageItem[] {
  const pages: PageItem[] = [];
  const assets: PageItem[] = [];
  const files: PageItem[] = [];
  const folders: PageItem[] = [];
  for (const entry of entries) {
    if (entry.kind === 'document') {
      if (entry.isSymlink === true || typeof entry.documentPath !== 'string') continue;
      pages.push({
        kind: 'page',
        documentPath: entry.documentPath,
        title: entry.title ?? entry.documentPath,
      });
      continue;
    }
    if (typeof entry.path !== 'string' || entry.path.length === 0) continue;
    const title = entry.path.split('/').pop() ?? entry.path;
    if (entry.kind === 'asset')
      assets.push({ kind: 'asset', documentPath: `/${entry.path}`, title });
    else if (entry.kind === 'file' && !isHiddenPath(entry.path))
      files.push({ kind: 'asset', documentPath: `/${entry.path}`, title });
    else if (entry.kind === 'folder')
      folders.push({ kind: 'folder', documentPath: entry.path, title });
  }
  return options.includeFolders
    ? [...pages, ...assets, ...files, ...folders]
    : [...pages, ...assets, ...files];
}

async function fetchForwardLinkTargets(documentPath: string): Promise<string[]> {
  try {
    const { items } = await listForwardLinks(documentPath);
    return items.flatMap((link) => (link.kind === 'document' ? [link.path] : []));
  } catch (err) {
    console.warn('[wiki-link-suggestion] Failed to fetch forward links:', err);
    return [];
  }
}

async function fetchBacklinkSources(documentPath: string): Promise<string[]> {
  try {
    const { items } = await listBacklinks(documentPath);
    return items.map((link) => link.path);
  } catch (err) {
    console.warn('[wiki-link-suggestion] Failed to fetch backlinks:', err);
    return [];
  }
}

export async function loadWikiLinkContext(currentPath: string | null): Promise<WikiLinkContext> {
  if (!currentPath || !hasLinkGraph()) return EMPTY_WIKI_LINK_CONTEXT;
  const [outgoing, incoming] = await Promise.all([
    fetchForwardLinkTargets(currentPath),
    fetchBacklinkSources(currentPath),
  ]);
  const connectedPaths = new Set<string>([...outgoing, ...incoming]);
  connectedPaths.delete(currentPath);
  return { currentPath, connectedPaths };
}

interface LoadedPages {
  readonly pages: PageItem[];
  readonly context: WikiLinkContext;
  readonly notice?: string;
}

interface LoadedHeadings {
  readonly headings: HeadingToLink[];
  readonly notice?: string;
}

async function loadPages(editor: Editor): Promise<LoadedPages> {
  const [pages, context] = await Promise.allSettled([
    fetchPages(),
    loadWikiLinkContext(getEditorPath(editor)),
  ]);
  if (context.status === 'rejected') {
    console.warn('[wiki-link-suggestion] link context load rejected:', context.reason);
  }
  const links = context.status === 'fulfilled' ? context.value : EMPTY_WIKI_LINK_CONTEXT;
  if (pages.status === 'fulfilled') return { pages: pages.value, context: links };
  console.error('[wiki-link-suggestion] Failed to fetch pages:', pages.reason);
  return {
    pages: [],
    context: links,
    notice:
      readLocalSingleFileHost() === null
        ? t`Failed to load pages. Press Escape and type [[ again to retry, or continue typing to insert an unresolved link.`
        : t`Failed to load pages. Press Escape and type [[ again to retry, or continue typing to insert a link.`,
  };
}

async function loadHeadings(pageTarget: string): Promise<LoadedHeadings> {
  try {
    return { headings: headingsToLink(await listWikiLinkTargetHeadings(pageTarget)) };
  } catch (err) {
    if (err instanceof BrainApiUnavailableError && err.reason === 'brain-setting-up') {
      return { headings: [], notice: brainSetupUnavailableCopy() };
    }
    console.error('[wiki-link-suggestion] Failed to fetch headings:', err);
    return {
      headings: [],
      notice: t`Failed to load headings for ${pageTarget}. Press Escape and type [[ again to retry.`,
    };
  }
}

function ownHeadings(view: EditorView): HeadingToLink[] {
  const nameOf = shownLinkNamer(view);
  return headingAnchorTargets(view.state.doc).flatMap((target) => {
    const { node, id: slug } = target;
    const heading = { level: node.attrs.level, text: headingWords(node), slug };
    const shown = shownHeading(node);
    return shown === null ? [heading] : linkByShownWords(heading, shown, nameOf(target));
  });
}

function ownHeadingAnchor({ text, slug }: Pick<HeadingEntry, 'text' | 'slug'>): string {
  const written = renderWikiLink({ target: '', alias: null, anchor: text });
  const isReadBack = readOwnHeadingLink(written)?.anchor === text;
  return isReadBack && toWikiLinkSlug(text) === slug ? text : slug;
}

function linkAttrs(
  item: WikiLinkSuggestionItem,
  alias: string | null,
  pages: readonly PageItem[],
): WikiLinkAttrs {
  switch (item.kind) {
    case 'page': {
      const paths = pages
        .filter((page) => page.kind !== 'folder' && page.kind !== 'asset')
        .map((page) => page.documentPath);
      return { target: wikiLinkTargetForPage(item.documentPath, paths), alias, anchor: null };
    }
    case 'asset':
      return { target: item.target, alias: alias ?? item.title, anchor: null };
    case 'anchor': {
      const target = item.documentPath.trim();
      const words = item.alias && target ? `${target}#${item.alias}` : item.alias;
      const anchor = target ? item.slug : ownHeadingAnchor(item);
      return { target, alias: alias ?? words ?? null, anchor };
    }
    case 'create':
    case 'link':
      return {
        target: item.documentPath,
        alias: alias ?? (item.title === item.documentPath ? null : item.title),
        anchor: null,
      };
  }
}

export function headingPagePath(pageTarget: string): string {
  const listing = getPageListCache();
  return (listing && resolveWikiLinkTargetPath(pageTarget, listing)) ?? pageTarget;
}

function pickedFrom(item: WikiLinkSuggestionItem): Picked | null {
  switch (item.kind) {
    case 'page':
      return { kind: 'page', path: item.documentPath };
    case 'asset':
      return { kind: 'file', path: item.path };
    case 'anchor':
      return item.documentPath ? { kind: 'page', path: headingPagePath(item.documentPath) } : null;
    case 'create':
    case 'link':
      return null;
  }
}

function followsBangInSameText({ nodeBefore, textOffset }: ResolvedPos): boolean {
  return textOffset > 0 && nodeBefore?.text?.endsWith('!') === true;
}

function asksForEmbed($from: ResolvedPos): boolean {
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
  return followsBangInSameText($from) && !followsWordLetter(before, before.length - 1);
}

function embedMarkdown(
  attrs: WikiLinkAttrs,
  picked: Picked | null,
  markdownLink: JSONContent | null,
): string | null {
  if (markdownLink === null) return `!${renderWikiLink(attrs)}`;
  if (!picked || !IMAGE_EXTENSIONS.has(extensionOf(picked.path))) return null;
  const line = { type: 'doc', content: [{ type: 'paragraph', content: [markdownLink] }] };
  return `!${getEditorContentMarkdownManager().serialize(line).trim()}`;
}

function embedAsRead(embed: string, standsAlone: boolean): JSONContent | null {
  const markdown = standsAlone ? embed : `Beside ${embed}`;
  const block = getEditorContentMarkdownManager().parseWithFallback(markdown).content?.[0];
  const read = block?.type === 'paragraph' ? block.content?.at(-1) : block;
  const isComponent = ['jsxComponent', 'jsxInline', 'image'].includes(read?.type ?? '');
  const isEmbedLink = read?.marks?.some(({ attrs }) => attrs?.sourceForm === 'wikiembed');
  return read && (isComponent || isEmbedLink) ? read : null;
}

function insertEmbed(editor: Editor, range: Range, markdown: string): boolean {
  const { parent } = editor.state.doc.resolve(range.from);
  const isWholeParagraph =
    parent.type.name === 'paragraph' && parent.content.size === range.to - range.from;
  const embed = embedAsRead(markdown, isWholeParagraph && !isSelectionInTableCell(editor.state));
  if (embed === null) return false;
  return editor
    .chain()
    .focus()
    .deleteRange(range)
    .insertContent(embed)
    .command(({ tr }) => {
      if (embed.type === 'jsxComponent') placeCaretOnLineBelowPicture(tr);
      return true;
    })
    .unsetMark('link')
    .run();
}

function insertLink(
  editor: Editor,
  range: Range,
  attrs: WikiLinkAttrs | null,
  picked: Picked | null,
): boolean {
  if (attrs === null) return true;
  const markdownLink =
    picked && markdownLinkUnlessWikiLinkHolds(attrs, picked, getEditorPath(editor) ?? '');
  const $from = editor.state.doc.resolve(range.from);
  const bang = { from: range.from - 1, to: range.from };
  const embed = asksForEmbed($from) ? embedMarkdown(attrs, picked, markdownLink) : null;
  if (embed !== null && insertEmbed(editor, { from: bang.from, to: range.to }, embed)) return true;
  const link: JSONContent = markdownLink ?? { type: 'wikiLink', attrs };
  const { doc, schema, selection, storedMarks } = editor.state;
  const formats = schema.marks.link.removeFromSet(doc.nodeAt(range.from)?.marks ?? []);
  const marks = [...formats.map((mark) => mark.toJSON()), ...(link.marks ?? [])];
  const typing = schema.marks.link.removeFromSet(storedMarks ?? selection.$from.marks());
  const chain = editor.chain().focus();
  if (followsBangInSameText($from))
    chain.command(({ tr, state }) => {
      tr.addMark(bang.from, bang.to, state.schema.marks.escapeMark.create());
      return true;
    });
  chain
    .insertContentAt(range, { ...link, marks })
    .command(({ tr }) => {
      tr.setStoredMarks(typing);
      return true;
    })
    .run();
  return true;
}

const begunLinkKey = new PluginKey<number | null>('begunWikiLink');

function openLinkAt({ selection }: EditorState): number | undefined {
  return wikiLinkMatcher({ $position: selection.$from })?.range.from;
}

function rememberBegunLink(): Plugin<number | null> {
  return new Plugin<number | null>({
    key: begunLinkKey,
    state: {
      init: () => null,
      apply(tr, begun, before, after) {
        if (!tr.docChanged) return tr.selectionSet ? null : begun;
        const from = openLinkAt(after);
        if (from === undefined || begun !== null) return from ?? null;
        const opened = openLinkAt(before);
        const isNew = opened === undefined || tr.mapping.map(opened) !== from;
        return isNew && isUserIntentOrigin(tr) ? from : null;
      },
    },
  });
}

export function configureWikiLinkSuggestion(editor: Editor): Plugin[] {
  let knownPages: readonly PageItem[] = [];

  function linkAt({ from, to }: Range) {
    const { doc } = editor.state;
    const { parent, parentOffset } = doc.resolve(to);
    let after = '';
    parent.nodesBetween(parentOffset, parent.content.size, ({ text, marks }, pos) => {
      const isLiteral = marks.some(({ type }) => type.spec.code || type.name === 'escapeMark');
      after += text && !isLiteral ? text.slice(Math.max(0, parentOffset - pos)) : '\ufffc';
      return false;
    });
    const isBegun = begunLinkKey.getState(editor.state) === from;
    const goesOn = !isBegun || /^[#|]/.test(after);
    const rest = goesOn ? after : after.slice(0, ']]'.length);
    const link = wikiLinkAtCaret(doc.textBetween(from + 2, to), rest);
    return {
      ...link,
      range: { from, to: to + link.rest.length },
      embedQuery: !link.rest && asksForEmbed(doc.resolve(from)),
    };
  }

  function open(): SuggestionSource<WikiLinkSuggestionItem> {
    const loadingHeadings = new Map<string, Promise<LoadedHeadings>>();
    let loadingPages: Promise<LoadedPages> | null = null;
    return {
      async lookup(query) {
        const { mode, pageTarget, anchorQuery } = parseQuery(query);
        if (mode === 'anchor' && !pageTarget)
          return { items: buildAnchorItems('', ownHeadings(editor.view), anchorQuery) };
        if (mode === 'anchor') {
          const loading = loadingHeadings.get(pageTarget) ?? loadHeadings(pageTarget);
          loadingHeadings.set(pageTarget, loading);
          const { headings, notice } = await loading;
          return { items: buildAnchorItems(pageTarget, headings, anchorQuery), notice };
        }
        loadingPages ??= loadPages(editor);
        const { pages, context, notice } = await loadingPages;
        knownPages = pages;
        const fallbackRow = readLocalSingleFileHost() === null ? 'create' : 'link';
        const items = buildSuggestionItems(pages, query, context, fallbackRow);
        const first = items[0];
        const last = items.at(-1);
        if ((first?.kind === 'page' || first?.kind === 'asset') && last?.kind === fallbackRow) {
          const page = first.kind === 'page' ? first : { ...first, documentPath: first.path };
          if (!wikiLinkNameMatch(query, page)) return { items, notice, initial: last };
        }
        return { items, notice };
      },
    };
  }

  const menu = suggestionMenu<WikiLinkSuggestionItem>({
    editor,
    pluginKey: wikiLinkSuggestionKey,
    label: 'wiki-link-suggestion',
    insideEditorPane: true,
    allowedPrefixes: null,
    match: wikiLinkMatcher,
    allow: suggestionAllow,
    menu: WikiLinkSuggestionMenu,
    itemKey: wikiLinkItemKey,
    open,
    command: ({ range, props: item }) => {
      const link = linkAt(range);
      let { alias } = link;
      if (link.embedQuery) {
        if (
          item.kind !== 'asset' ||
          alias?.includes('[') ||
          searchKey(item.target).includes(searchKey(link.body.trim()))
        ) {
          alias = null;
        } else if (IMAGE_EXTENSIONS.has(extensionOf(item.path))) {
          alias = readWikiImageAlias(alias).alt ?? null;
        }
      }
      const attrs = linkAttrs(item, alias, knownPages);
      attrs.anchor ??= link.anchor;
      return insertLink(editor, link.range, attrs, pickedFrom(item));
    },
    commitQuery: ({ range }) => {
      const link = linkAt(range);
      const attrs = computeFallbackAttrs(link.body, link.embedQuery);
      if (attrs === null && link.body.startsWith('#')) return false;
      return insertLink(editor, link.range, attrs, null);
    },
  });
  return [rememberBegunLink(), ...menu];
}
