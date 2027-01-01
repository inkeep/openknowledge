import type { Extension } from '@hocuspocus/server';
import {
  COMMENT_THREAD_MARK_NAME,
  composeWithDerivedBody,
  composeWithSourceHead,
  extensionOf,
  IMAGE_EXTENSIONS,
  isParseEquivalentBridge,
  type MarkdownManager,
  normalizeBridge,
  parsedBodyOf,
  splitDocumentHeadBom,
  splitFmBoundarySlot,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { createRegistry } from '@inkeep/openknowledge-core/registry';
import { Fragment, type Mark, type Node, type Schema } from '@tiptap/pm/model';
import {
  initProseMirrorDoc,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { hasListBreak } from './bridge-fragment-only-state.ts';
import { deriveFragmentFromYtext } from './bridge-intake.ts';
import { isSystemDoc, isTextOnlyDoc } from './cc1-broadcast.ts';
import { type AcceptsLines, newFormsFor, respelledLines } from './changed-lines.ts';
import { createDocCanonicalizer, createPageCanonicalizer } from './doc-canonicalizer.ts';
import { identifiedLineageOfLoadedDoc } from './doc-lineage-guard.ts';
import { seedEmptyFragment } from './empty-fragment-seed.ts';
import { highlightTagsFor } from './highlight-tags.ts';
import { inNewForm, type NewForm } from './line-forms.ts';
import { matchWikiLinks } from './link-syntax.ts';
import type { LossCaptureSink } from './loss-capture-model.ts';
import type { MarkdownParseEmbedResolver } from './markdown-parse.ts';
import {
  mdManager,
  mdManagerOfEarlierVersion,
  mdManagerWithoutHighlightTags,
  schema,
} from './md-manager.ts';
import { incrementServerObserverError } from './metrics.ts';
import {
  blocksInLog,
  mayBeReadOtherwise,
  withLinesReadAgain,
  withPlaceholdersRestored,
} from './misread-lines.ts';
import { type ParseEquivalenceMemo, watchEmbedLookups } from './parse-equivalence-memo.ts';
import { getLogger } from './runtime-logger.ts';
import {
  type AttachedFragment,
  OBSERVER_SYNC_ORIGIN,
  setupServerObservers,
} from './server-observers.ts';
import type { TextAuthorship } from './storage/providers.ts';
import { differOnlyOnPartOfCode, takesFromPage } from './stored-page.ts';
import {
  awaitsSpelling,
  letSpellingWait,
  readSource,
  reportTooManyLines,
  stopSpellingWait,
} from './waiting-spelling.ts';

const log = getLogger('server-observers');

export interface ServerObserverExtensionOptions {
  maxMergedSourceBytes?: number;
  mdManager: MarkdownManager;
  schema: Schema;
  resolveEmbed?: (basename: string, sourcePath: string) => string | null;
  resolveSize?: (basename: string, sourcePath: string) => number | null;
  deferGuardEnabled?: boolean;
  lossDetectorEnabled?: boolean;
  fixedPointBackstopEnabled?: boolean;
  preDrainEnabled?: boolean;
  onDeriveTimingDefer?: (documentName: string) => void;
  onSaveHeld?: (documentName: string, isHeld: boolean) => void;
  lossRing?: LossCaptureSink;
  admitAttachRetry?: (
    documentName: string,
    document: Y.Doc,
  ) => Promise<{ finish(): Promise<unknown> } | undefined>;
  attachExhausted?: (documentName: string, document: Y.Doc) => void;
  readTextAuthorship?: (documentName: string) => Promise<TextAuthorship | undefined>;
  parseEquivalenceMemo?: ParseEquivalenceMemo;
}

export type BridgeAttachment = 'attached' | 'attach-failed' | 'not-applicable';

export type BridgeAttachCheck =
  | 'bytes-match'
  | 'parse-equivalent'
  | 'earlier-spelling'
  | 'unwritten-edits'
  | 'rebuilt'
  | 'rebuilt-no-change';

const bridgeAttachments = new WeakMap<Y.Doc, BridgeAttachment>();

const bridgeAttachChecks = new WeakMap<Y.Doc, BridgeAttachCheck>();

const bridgeReattachers = new WeakMap<Y.Doc, () => boolean>();

export type BridgeParseEquivalence = 'recalled' | 'computed';

const bridgeParseEquivalences = new WeakMap<Y.Doc, BridgeParseEquivalence>();

export function readBridgeParseEquivalence(document: Y.Doc): BridgeParseEquivalence | undefined {
  return bridgeParseEquivalences.get(document);
}

function recordingParseEquivalence(memo: ParseEquivalenceMemo, doc: Y.Doc): ParseEquivalenceMemo {
  return {
    recall(documentPath, source, rendered) {
      const recalled = memo.recall(documentPath, source, rendered);
      bridgeParseEquivalences.set(
        doc,
        recalled !== undefined && bridgeParseEquivalences.get(doc) !== 'computed'
          ? 'recalled'
          : 'computed',
      );
      return recalled;
    },
    remember: (documentPath, source, rendered, verdict) =>
      memo.remember(documentPath, source, rendered, verdict),
  };
}

export function readBridgeAttachment(document: Y.Doc): BridgeAttachment | undefined {
  return bridgeAttachments.get(document);
}

export function readBridgeAttachCheck(document: Y.Doc): BridgeAttachCheck | undefined {
  return bridgeAttachChecks.get(document);
}

export function reattachBridgeObservers(document: Y.Doc): boolean {
  if (bridgeAttachments.get(document) !== 'attach-failed') return true;
  return bridgeReattachers.get(document)?.() ?? false;
}

export function bridgeConverges(
  document: Y.Doc,
  documentName: string,
  opts: Pick<
    ServerObserverExtensionOptions,
    'mdManager' | 'schema' | 'resolveEmbed' | 'resolveSize'
  >,
): boolean {
  return fragmentMatchesSource(document, documentName, opts);
}

export function isObserverBridgedDoc(documentName: string): boolean {
  return !(isSystemDoc(documentName) || isTextOnlyDoc(documentName));
}

export interface FragmentSourceCheck {
  readonly mdManager: MarkdownManager;
  readonly schema: Schema;
  readonly resolveEmbed?: (basename: string, sourcePath: string) => string | null;
  readonly resolveSize?: (basename: string, sourcePath: string) => number | null;
}

export function fragmentMatchesSource(
  doc: Y.Doc,
  documentName: string,
  check: FragmentSourceCheck,
): boolean {
  return compareFragmentToSource(doc, documentName, check).matches;
}

type FragmentSourceComparison =
  | {
      readonly matches: true;
      readonly check: 'bytes-match' | 'parse-equivalent';
      readonly attached: AttachedFragment;
      readonly embedsConsulted?: true;
    }
  | {
      readonly matches: false;
      readonly rebuildChangesNothing: boolean;
      readonly source: string;
      readonly rendered: string;
      readonly attached: AttachedFragment;
      readonly embedsConsulted?: true;
      readonly canonicalizeThrew?: true;
    };

function isEmptyParagraph(node: Node): boolean {
  return node.type.name === 'paragraph' && node.childCount === 0;
}

const BLANK_LINES_SHOWN_AS_ROWS = /(?:\r?\n){3}|^\uFEFF?(?:\r?\n){2}|(?:\r?\n){2}$/;

function lineBreaksBetweenText(body: string): number[] {
  return body.split(/^.*\S.*$/m).map((gap) => gap.split('\n').length - 1);
}

function lacksWindowsBlankLines(stored: Node, source: string): boolean {
  if (!source.includes('\r')) return false;
  const body = parsedBodyOf(source);
  if (!BLANK_LINES_SHOWN_AS_ROWS.test(body)) return false;
  const written = lineBreaksBetweenText(body);
  const printedThen = mdManagerOfEarlierVersion().serialize(stored.toJSON());
  const shown = lineBreaksBetweenText(printedThen);
  return written.length !== shown.length || written.some((breaks, gap) => breaks > shown[gap]);
}

const componentRegistry = createRegistry();

function isStructuralUnknownComponent(node: Node): boolean {
  if (node.type.name !== 'jsxComponent') return false;
  const name = node.attrs.componentName;
  return (
    node.attrs.kind === 'expression' ||
    typeof name !== 'string' ||
    componentRegistry.getOrWildcard(name).name === '*'
  );
}

function holdsStructuralUnknownComponent(fragment: Node, { mdManager }: FragmentSourceCheck) {
  if (!mdManager.parsesUnknownComponentsAsSource) return false;
  let found = false;
  fragment.descendants((node) => {
    found ||= isStructuralUnknownComponent(node);
    return !found;
  });
  return found;
}

function oldTaskMarker(item: Node): string | undefined {
  if (item.type.name !== 'listItem' || item.attrs.checked !== null) return;
  const first = item.firstChild;
  if (first?.type.name !== 'paragraph' || first.childCount !== 1) return;
  const text = first.firstChild;
  if (text?.text && !text.marks.length && /^\[[ xX]\]$/.test(text.text)) return text.text;
}

function holdsHeadingLinkAsText(node: Node): boolean {
  if (!node.isTextblock || node.type.spec.code) return false;
  const words = node.children.map(({ text = '\ufffc', marks }) =>
    marks.some(({ type }) => type.spec.code || type.name === 'escapeMark') ? '\ufffc' : text,
  );
  return matchWikiLinks(words.join('')).some(({ target }) => target === '');
}

function withHeadingLinks(
  stored: Node,
  parsed: Node,
  { mdManager, schema }: FragmentSourceCheck,
): Node {
  let hasThread = false;
  stored.descendants(({ marks }) => {
    hasThread ||= marks.some(({ type }) => type.name === COMMENT_THREAD_MARK_NAME);
  });
  const read = stored.copy(parsed.content);
  if (hasThread || read.eq(stored)) return stored;
  const [now, before] = [read, stored].map((block) =>
    mdManager.serialize(schema.node('doc', null, [block]).toJSON()),
  );
  return now === before ? read : stored;
}

interface SourceBlocks extends FragmentSourceCheck {
  readonly fillsBlankLines: boolean;
}

function sourceBlockAt(stored: Node, parsed: Node, check: SourceBlocks): Node {
  if (stored.type === parsed.type && holdsHeadingLinkAsText(stored))
    return withHeadingLinks(stored, parsed, check);
  if (
    parsed.type.name === 'listItem' &&
    typeof parsed.attrs.checked === 'boolean' &&
    parsed.firstChild &&
    isEmptyParagraph(parsed.firstChild)
  ) {
    const marker = parsed.attrs.checked ? (parsed.attrs.sourceCheckboxChar ?? 'x') : ' ';
    if (oldTaskMarker(stored) === `[${marker}]`) {
      stored = parsed.copy(stored.content.replaceChild(0, parsed.firstChild));
    }
  }
  if (!isStructuralUnknownComponent(stored)) {
    return stored.type === parsed.type ? withParsedSourceBlocks(stored, parsed, check) : stored;
  }
  const { sourceRaw, sourceDirty } = stored.attrs;
  const current =
    !sourceDirty && parsed.type.name === 'rawMdxFallback' && parsed.textContent === sourceRaw;
  return current ? parsed : stored;
}

function splitAtBlankLines(node: Node): { blocks: Node[]; blankLines: Node[][] } {
  const blocks: Node[] = [];
  const blankLines: Node[][] = [[]];
  node.forEach((child) => {
    if (isEmptyParagraph(child)) blankLines[blocks.length].push(child);
    else {
      blocks.push(child);
      blankLines.push([]);
    }
  });
  return { blocks, blankLines };
}

function withParsedSourceBlocks(stored: Node, parsed: Node, check: SourceBlocks): Node {
  const own = splitAtBlankLines(stored);
  const read = splitAtBlankLines(parsed);
  if (own.blocks.length !== read.blocks.length) return stored;
  const children = own.blankLines.flatMap((kept, index) => [
    ...kept,
    ...(check.fillsBlankLines ? read.blankLines[index].slice(kept.length) : []),
    ...own.blocks
      .slice(index, index + 1)
      .map((block) => sourceBlockAt(block, read.blocks[index], check)),
  ]);
  const unchanged =
    children.length === stored.childCount &&
    children.every((child, index) => child === stored.child(index));
  return unchanged ? stored : stored.copy(Fragment.from(children));
}

function storedPictureLink(node: Node): Mark | undefined {
  return node.marks.find(
    ({ type, attrs }) =>
      type.name === 'link' &&
      attrs.sourceForm === 'wikiembed' &&
      IMAGE_EXTENSIONS.has(extensionOf(String(attrs.target))),
  );
}

function readPictureAnew(
  label: Node,
  link: Mark,
  documentName: string,
  { mdManager, schema, resolveEmbed, resolveSize }: FragmentSourceCheck,
): Node | undefined {
  const line = schema.node('paragraph', null, [schema.text('See '), label.mark([link])]);
  const read = mdManager.parseWithFallback(
    mdManager.serialize(schema.node('doc', null, [line]).toJSON()),
    resolveEmbed ? { resolveEmbed, resolveSize, sourcePath: documentName } : undefined,
  ).content?.[0]?.content?.[1];
  return read?.type === 'jsxInline'
    ? schema.nodeFromJSON(read).mark(link.removeFromSet(label.marks))
    : undefined;
}

const MAX_STORED_PICTURES = 1_000;

function notesIn(page: Node): Node[] {
  const notes: Node[] = [];
  page.descendants((node) => {
    if (node.type.name === 'commentBlock') notes.push(node);
    return !node.isTextblock;
  });
  return notes;
}

const NOTE_ABOVE_ITS_WORDS = /^\uFEFF?[ \t>]*(?:<!--|%%)[ \t]*\r?\n[ \t>]*[^\s>]/m;
const MARKS_OF_NOTE = /^(?:%%|<!--)|(?:%%|-->)$/g;
const CODE_OR_ESCAPED_SIGN = /(`+[^`]*`+)|\\([\p{P}\p{S}])/gu;

function hasNoteOfOlderLayout(stored: Node, source: string): boolean {
  const notes = notesIn(stored);
  return (
    notes.length > 0 &&
    notes.every(({ attrs }) => attrs.sourceLayout !== 'tight') &&
    NOTE_ABOVE_ITS_WORDS.test(source)
  );
}

function withNotesOf(parsed: Node, stored: Node, { mdManager, schema }: FragmentSourceCheck): Node {
  const written = ({ type, attrs, content }: Node) => {
    const inOneLayout = type.create({ ...attrs, sourceLayout: 'block' }, content);
    const page = schema.node('doc', null, [inOneLayout]);
    const words = mdManager.serialize(page.toJSON()).trim().replace(MARKS_OF_NOTE, '').trim();
    return `${attrs.sourceForm} ${words.replace(CODE_OR_ESCAPED_SIGN, '$1$2')}`;
  };
  const read = notesIn(parsed);
  const notes = notesIn(stored);
  if (notes.length !== read.length) return stored;
  if (notes.some((note, index) => written(note) !== written(read[index]))) return stored;
  let nth = 0;
  const withNotes = (node: Node): Node => {
    if (node.type.name === 'commentBlock') {
      const note = read[nth++];
      const { sourceLayout } = note.attrs;
      return note.textContent === node.textContent
        ? node.type.create({ ...node.attrs, sourceLayout }, node.content, node.marks)
        : note;
    }
    return node.isTextblock ? node : node.copy(Fragment.from(node.children.map(withNotes)));
  };
  return withNotes(stored);
}

function storedReading(stored: Node, source: string) {
  const mayHoldHeadingLinks = source.includes('[[#');
  let pictures = 0;
  let hasOldTask = false;
  let hasHeadingLink = false;
  let hasMisreadLine = false;
  stored.descendants((node) => {
    if (storedPictureLink(node) !== undefined) pictures++;
    hasOldTask ||= oldTaskMarker(node) !== undefined;
    hasHeadingLink ||= mayHoldHeadingLinks && holdsHeadingLinkAsText(node);
    hasMisreadLine ||= node.isTextblock && mayBeReadOtherwise(node);
  });
  return { pictures, hasOldTask, hasHeadingLink, hasMisreadLine };
}

function withStoredPictures(stored: Node, documentName: string, check: FragmentSourceCheck): Node {
  const children: Node[] = [];
  let changed = false;
  stored.forEach((child, _at, index) => {
    const link = storedPictureLink(child);
    const isWholeLabel = ![index - 1, index + 1].some((beside) =>
      link?.isInSet(stored.maybeChild(beside)?.marks ?? []),
    );
    const next =
      link !== undefined && isWholeLabel
        ? (readPictureAnew(child, link, documentName, check) ?? child)
        : withStoredPictures(child, documentName, check);
    if (next !== child) changed = true;
    children.push(next);
  });
  return changed ? stored.copy(Fragment.from(children)) : stored;
}

function upgradeStoredReading(doc: Y.Doc, documentName: string, check: FragmentSourceCheck): Node {
  const { mdManager, schema, resolveEmbed, resolveSize } = check;
  const xmlFragment = doc.getXmlFragment('default');
  const { doc: page, meta } = initProseMirrorDoc(xmlFragment, schema);
  const source = doc.getText('source').toString();
  const stored = withPlaceholdersRestored(page, source);
  const { pictures, hasOldTask, hasHeadingLink, hasMisreadLine } = storedReading(stored, source);
  let upgraded =
    pictures <= MAX_STORED_PICTURES ? withStoredPictures(stored, documentName, check) : stored;
  const fillsBlankLines =
    holdsStructuralUnknownComponent(stored, check) ||
    lacksWindowsBlankLines(stored, source) ||
    hasOldTask;
  const hasOldNote = hasNoteOfOlderLayout(stored, source);
  if (fillsBlankLines || hasHeadingLink || hasOldNote || hasMisreadLine) {
    const parsed = schema.nodeFromJSON(
      mdManager.parseWithFallback(
        parsedBodyOf(source),
        resolveEmbed ? { resolveEmbed, resolveSize, sourcePath: documentName } : undefined,
      ),
    );
    upgraded = withParsedSourceBlocks(upgraded, parsed, { ...check, fillsBlankLines });
    if (hasOldNote) upgraded = withNotesOf(parsed, upgraded, check);
    if (hasMisreadLine)
      upgraded = withLinesReadAgain(upgraded, parsed, (page) => mdManager.serialize(page));
  }
  if (upgraded === page) return page;
  doc.transact(() => {
    updateYFragment(doc, xmlFragment, upgraded, meta);
  }, OBSERVER_SYNC_ORIGIN);
  return yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
}

function compareFragmentToSource(
  doc: Y.Doc,
  documentName: string,
  check: FragmentSourceCheck,
  attach?: { memo: ParseEquivalenceMemo | undefined; fragment: Node; fragmentBody?: string },
): FragmentSourceComparison {
  const source = readSource(doc);
  const { frontmatter, body } = stripFrontmatter(source);
  const fragment =
    attach?.fragment ??
    yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), check.schema);
  const fragmentBody = attach?.fragmentBody ?? check.mdManager.serialize(fragment.toJSON());
  const rendered = composeWithDerivedBody(frontmatter, fragmentBody).md;
  if (attach && holdsStructuralUnknownComponent(fragment, check))
    return {
      matches: false,
      rebuildChangesNothing: false,
      source,
      rendered,
      attached: { fragmentBody },
    };
  if (normalizeBridge(source) === normalizeBridge(rendered))
    return { matches: true, check: 'bytes-match', attached: { fragmentBody } };
  const memo = attach?.memo;
  const remembered = memo?.recall(documentName, source, rendered);
  if (remembered === 'parse-equivalent')
    return { matches: true, check: 'parse-equivalent', attached: { fragmentBody } };
  if (remembered !== undefined)
    return {
      matches: false,
      rebuildChangesNothing: remembered === 'rebuilt-no-change',
      source,
      rendered,
      attached: { fragmentBody },
    };
  const isFirstBuild = fragmentBody.trim() === '' && body.trim() !== '';
  if (attach && isFirstBuild)
    return {
      matches: false,
      rebuildChangesNothing: false,
      source,
      rendered,
      attached: { fragmentBody },
    };
  const embeds = watchEmbedLookups(check);
  const parseSurface = { ...embeds.resolvers, documentPath: documentName };
  const canonicalize = createDocCanonicalizer(check.mdManager, parseSurface);
  const readRespelledMarkup = (body: string) => check.mdManager.readRespelledMarkup(body);
  let canonicalSource: AttachedFragment['canonicalSource'];
  let canonicalizeAttempted = false;
  const xmlFragment = doc.getXmlFragment('default');
  const matches =
    isParseEquivalentBridge(
      source,
      rendered,
      (body) => {
        canonicalizeAttempted = true;
        const canonical = canonicalize(body);
        canonicalSource = { body, canonical };
        return canonical;
      },
      readRespelledMarkup,
    ) ||
    (hasListBreak(xmlFragment) &&
      isParseEquivalentBridge(
        source,
        rendered,
        createPageCanonicalizer(check.mdManager, parseSurface, {
          schema: check.schema,
          xmlFragment,
        }),
        readRespelledMarkup,
      ));
  const attached: AttachedFragment =
    canonicalSource === undefined ? { fragmentBody } : { fragmentBody, canonicalSource };
  const embedsConsulted = embeds.consulted() ? { embedsConsulted: true as const } : {};
  if (!matches)
    return {
      matches: false,
      rebuildChangesNothing: false,
      source,
      rendered,
      attached,
      ...embedsConsulted,
      ...(canonicalizeAttempted && canonicalSource === undefined
        ? { canonicalizeThrew: true as const }
        : {}),
    };
  if (!embeds.consulted()) memo?.remember(documentName, source, rendered, 'parse-equivalent');
  return { matches: true, check: 'parse-equivalent', attached, ...embedsConsulted };
}

const overlap = (a: NewForm, b: NewForm): boolean => a.from < b.to && b.from < a.to;

function weighStoredPage(
  doc: Y.Doc,
  documentName: string,
  stored: Node,
  authorship: TextAuthorship | undefined,
  check: FragmentSourceCheck,
  { fragmentBody, canonicalSource }: AttachedFragment,
  memo?: ParseEquivalenceMemo,
): FragmentSourceComparison | undefined {
  const { mdManager, schema, resolveEmbed, resolveSize } = check;
  const textInStep = authorship?.textInStep ?? doc.getText('source').toString();
  const written = (printed: string) => composeWithSourceHead(textInStep, printed).md;
  const storedPage = stored.toJSON();
  const printedPage = written(fragmentBody);
  const printedThen = written(mdManagerOfEarlierVersion().serialize(storedPage));
  const writer = fragmentBody.includes('<mark>') ? mdManagerWithoutHighlightTags() : mdManager;
  const printedWithSigns =
    writer === mdManager ? printedPage : written(writer.serialize(storedPage));
  const needsTags = printedWithSigns !== printedPage;
  const letWait = (lines: readonly NewForm[]): void => {
    const tags = needsTags
      ? highlightTagsFor(inNewForm(textInStep, lines), printedWithSigns, printedPage)
      : [];
    letSpellingWait(doc, documentName, textInStep, lines, tags);
  };
  const waitFor = (lines: readonly NewForm[]): FragmentSourceComparison | undefined => {
    letWait(lines);
    if (!awaitsSpelling(doc)) return undefined;
    const attach = { memo, fragment: stored, fragmentBody };
    const comparison = compareFragmentToSource(doc, documentName, check, attach);
    return comparison.matches ? comparison : undefined;
  };
  const isTextInStep = doc.getText('source').toString() === textInStep;
  const withTagsAlone = needsTags && isTextInStep ? waitFor([]) : undefined;
  if (withTagsAlone) return withTagsAlone;
  const respelled = respelledLines(textInStep, printedThen, printedWithSigns);
  if (!authorship && respelled.length === 0) return undefined;
  const { frontmatter, body } = stripFrontmatter(textInStep);
  const read = (text: string) =>
    mdManager.parseWithFallback(
      parsedBodyOf(text),
      resolveEmbed ? { resolveEmbed, resolveSize, sourcePath: documentName } : undefined,
    );
  const readBody =
    canonicalSource?.body === body && !needsTags
      ? splitFmBoundarySlot(frontmatter, canonicalSource.canonical).body
      : writer.serialize(read(textInStep));
  const accepts: AcceptsLines = authorship
    ? takesFromPage(
        mdManager,
        authorship,
        storedPage,
        printedWithSigns,
        blocksInLog(
          authorship,
          doc.getXmlFragment('default'),
          schema,
          printedWithSigns,
          (page) => written(writer.serialize(page)),
          read,
        ),
      )
    : () => false;
  const mended = newFormsFor(
    textInStep,
    written(splitDocumentHeadBom(readBody).source),
    printedWithSigns,
    accepts,
    respelled,
  );
  if (mended === undefined) {
    reportTooManyLines(documentName);
    return undefined;
  }
  const { forms, holdsAll } = mended;
  if (isTextInStep && (holdsAll || !authorship)) {
    const others = forms.filter((form) => !respelled.some((lines) => overlap(form, lines)));
    const all = [...others, ...respelled].sort((a, b) => a.from - b.from);
    const comparison = waitFor(forms) ?? waitFor(all);
    if (comparison) return comparison;
  }
  letWait(forms);
  return undefined;
}

function asLastWritten(
  doc: Y.Doc,
  documentName: string,
  stored: Node,
  { pageBeforeUnwrittenEdits }: TextAuthorship,
  check: FragmentSourceCheck,
  { fragmentBody }: AttachedFragment,
): AttachedFragment | undefined {
  if (pageBeforeUnwrittenEdits === undefined) return undefined;
  const before = new Y.Doc();
  Y.applyUpdate(before, pageBeforeUnwrittenEdits);
  const pageBefore = upgradeStoredReading(before, documentName, check).toJSON();
  const written = check.mdManager.serialize(pageBefore);
  if (written === fragmentBody) return undefined;
  const bodyOf = (page: Y.Doc) => parsedBodyOf(page.getText('source').toString());
  const isTextAsThen = bodyOf(before) === bodyOf(doc);
  if (!isTextAsThen && differOnlyOnPartOfCode(check.mdManager, pageBefore, stored.toJSON()))
    return undefined;
  return {
    fragmentBody: written,
    beforeUnwrittenEdits: { page: before.getXmlFragment('default'), isTextAsThen },
  };
}

function reportTextWins(documentPath: string, err: unknown, failure: string): void {
  log.error(
    { documentPath, err },
    `[ServerObserverExtension] ${failure} '${documentPath}'; the page is read from its text and may lose what an earlier version had not written there`,
  );
  incrementServerObserverError('a');
  incrementServerObserverError('b');
}

function textWinsOnFailure<Verdict>(
  documentPath: string,
  doc: Y.Doc,
  weigh: () => Verdict,
): Verdict | false {
  try {
    return weigh();
  } catch (err) {
    stopSpellingWait(doc);
    reportTextWins(documentPath, err, 'Could not weigh the stored page against the text of');
    return false;
  }
}

export function keepStoredPage(
  doc: Y.Doc,
  embeds: MarkdownParseEmbedResolver | undefined,
  readTextAuthorship: () => TextAuthorship | undefined,
): void {
  const documentPath = embeds?.sourcePath ?? '';
  textWinsOnFailure(documentPath, doc, () => {
    const check = { mdManager, schema, ...embeds };
    const comparison = compareFragmentToSource(doc, documentPath, check);
    if (comparison.matches) return true;
    const stored = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema);
    const weigh = (authorship?: TextAuthorship): boolean =>
      weighStoredPage(doc, documentPath, stored, authorship, check, comparison.attached) !==
      undefined;
    if (weigh()) return true;
    const authorship = readTextAuthorship();
    return authorship !== undefined && weigh(authorship);
  });
}

function rebuildFragmentFromSource(
  doc: Y.Doc,
  documentName: string,
  opts: Pick<ServerObserverExtensionOptions, 'resolveEmbed' | 'resolveSize'>,
): { readonly changed: boolean; readonly embedsConsulted: boolean } {
  const embeds = watchEmbedLookups(opts);
  const { resolveEmbed, resolveSize } = embeds.resolvers;
  let changed = false;
  const noteChange = () => {
    changed = true;
  };
  doc.on('update', noteChange);
  try {
    doc.transact(() => {
      deriveFragmentFromYtext(
        doc,
        resolveEmbed ? { resolveEmbed, resolveSize, sourcePath: documentName } : undefined,
      );
    }, OBSERVER_SYNC_ORIGIN);
  } finally {
    doc.off('update', noteChange);
  }
  return { changed, embedsConsulted: embeds.consulted() };
}

async function readAuthorship(
  { readTextAuthorship }: ServerObserverExtensionOptions,
  documentPath: string,
): Promise<TextAuthorship | undefined> {
  try {
    return await readTextAuthorship?.(documentPath);
  } catch (err) {
    log.warn(
      { documentPath, err },
      `[ServerObserverExtension] Could not read who wrote the text of '${documentPath}'; it is read once more`,
    );
  }
  try {
    return await readTextAuthorship?.(documentPath);
  } catch (err) {
    reportTextWins(documentPath, err, 'Could not read who wrote the text of');
    return undefined;
  }
}

export function createServerObserverExtension(opts: ServerObserverExtensionOptions): Extension {
  const cleanups = new Map<string, () => void>();
  const pendingRetries = new Map<string, ReturnType<typeof setTimeout>>();

  return {
    async afterLoadDocument({ documentName, document, instance }) {
      const doc = document as unknown as Y.Doc;
      if (!isObserverBridgedDoc(documentName)) {
        bridgeAttachments.set(doc, 'not-applicable');
        return;
      }
      if (bridgeAttachments.get(doc) === 'attached') return;
      cleanups.get(documentName)?.();
      cleanups.delete(documentName);

      const xmlFragment = doc.getXmlFragment('default');
      const ytext = doc.getText('source');
      const { onDeriveTimingDefer, onSaveHeld } = opts;

      let authorship: TextAuthorship | 'unknown' | undefined;
      let compared: { readonly fragment: Node; check: FragmentSourceComparison } | undefined;
      const compareAgain = (): void => {
        compared = undefined;
      };
      const attach = (): boolean | 'needs-authorship' => {
        try {
          const memo =
            opts.parseEquivalenceMemo && recordingParseEquivalence(opts.parseEquivalenceMemo, doc);
          if (compared === undefined) {
            const lineage = identifiedLineageOfLoadedDoc(doc);
            if (lineage) seedEmptyFragment(doc, lineage, opts.mdManager, opts.schema);
            bridgeParseEquivalences.delete(doc);
            const stored = upgradeStoredReading(doc, documentName, opts);
            const check = compareFragmentToSource(doc, documentName, opts, {
              memo,
              fragment: stored,
            });
            compared = { fragment: stored, check };
          }
          const { fragment } = compared;
          let attachCheck = compared.check;
          let lastWritten: AttachedFragment | undefined;
          doc.off('update', compareAgain);
          if (!attachCheck.matches && !attachCheck.rebuildChangesNothing) {
            const known = authorship === 'unknown' ? undefined : authorship;
            const { attached } = attachCheck;
            const weighed = textWinsOnFailure(
              documentName,
              doc,
              () =>
                (known && asLastWritten(doc, documentName, fragment, known, opts, attached)) ??
                weighStoredPage(doc, documentName, fragment, known, opts, attached, memo),
            );
            if (weighed && 'matches' in weighed) attachCheck = weighed;
            else if (weighed) lastWritten = weighed;
            else if (authorship === undefined && opts.readTextAuthorship !== undefined) {
              stopSpellingWait(doc);
              doc.on('update', compareAgain);
              return 'needs-authorship';
            }
          }
          compareAgain();
          let fragmentUnchanged = true;
          const isPageReadFromText = lastWritten === undefined && !attachCheck.matches;
          if (lastWritten !== undefined) {
            bridgeAttachChecks.set(doc, 'unwritten-edits');
          } else if (attachCheck.matches) {
            bridgeAttachChecks.set(
              doc,
              awaitsSpelling(doc) ? 'earlier-spelling' : attachCheck.check,
            );
          } else if (attachCheck.rebuildChangesNothing) {
            bridgeAttachChecks.set(doc, 'rebuilt-no-change');
          } else {
            const rebuild = rebuildFragmentFromSource(doc, documentName, opts);
            if (memo !== undefined) bridgeParseEquivalences.set(doc, 'computed');
            fragmentUnchanged = !rebuild.changed;
            bridgeAttachChecks.set(doc, rebuild.changed ? 'rebuilt' : 'rebuilt-no-change');
            if (
              fragmentUnchanged &&
              !awaitsSpelling(doc) &&
              !attachCheck.embedsConsulted &&
              !attachCheck.canonicalizeThrew &&
              !rebuild.embedsConsulted
            )
              memo?.remember(
                documentName,
                attachCheck.source,
                attachCheck.rendered,
                'rebuilt-no-change',
              );
          }

          const unsubscribe = setupServerObservers({
            doc,
            xmlFragment,
            ytext,
            mdManager: opts.mdManager,
            schema: opts.schema,
            documentPath: documentName,
            resolveEmbed: opts.resolveEmbed,
            resolveSize: opts.resolveSize,
            maxMergedSourceBytes: opts.maxMergedSourceBytes,
            deferGuardEnabled: opts.deferGuardEnabled,
            lossDetectorEnabled: opts.lossDetectorEnabled,
            fixedPointBackstopEnabled: opts.fixedPointBackstopEnabled,
            preDrainEnabled: opts.preDrainEnabled,
            ...(onDeriveTimingDefer === undefined
              ? {}
              : { onDeriveTimingDefer: () => onDeriveTimingDefer(documentName) }),
            ...(onSaveHeld === undefined
              ? {}
              : { onSaveHeld: (isHeld) => onSaveHeld(documentName, isHeld) }),
            lossRing: opts.lossRing,
            ...(fragmentUnchanged ? { attachedFragment: lastWritten ?? attachCheck.attached } : {}),
            isPageReadFromText,
            ...(memo === undefined || attachCheck.embedsConsulted
              ? {}
              : { parseEquivalenceMemo: memo }),
          });
          authorship = undefined;
          cleanups.set(documentName, unsubscribe);
          bridgeAttachments.set(doc, 'attached');
          return true;
        } catch (err) {
          bridgeAttachments.set(doc, 'attach-failed');
          log.error(
            { documentPath: documentName, err },
            `[ServerObserverExtension] Failed to attach observers for '${documentName}'`,
          );
          incrementServerObserverError('a');
          incrementServerObserverError('b');
          onSaveHeld?.(documentName, true);
          return false;
        }
      };

      const attachWithAuthorship = async (isWanted = () => true): Promise<boolean> => {
        const attached = attach();
        if (attached !== 'needs-authorship') return attached;
        authorship = (await readAuthorship(opts, documentName)) ?? 'unknown';
        return !isWanted() || attach() === true;
      };
      const attachNow = (): boolean => {
        const attached = attach();
        if (attached !== 'needs-authorship') return attached;
        authorship = 'unknown';
        return attach() === true;
      };

      const resident = (): boolean => instance.documents.get(documentName) === document;
      bridgeReattachers.set(doc, () => resident() && (cleanups.has(documentName) || attachNow()));

      const retry = async (): Promise<void> => {
        const owner = await opts.admitAttachRetry?.(documentName, doc);
        try {
          const isWanted = () => resident() && !cleanups.has(documentName);
          if (!isWanted()) return;
          log.warn(
            { documentPath: documentName },
            `[ServerObserverExtension] Retrying observer attachment for '${documentName}'`,
          );
          if (await attachWithAuthorship(isWanted)) return;
          log.error(
            { documentPath: documentName },
            `[ServerObserverExtension] Observers for '${documentName}' still failed to attach; the document refuses changes until recovery attaches them`,
          );
          opts.attachExhausted?.(documentName, doc);
        } finally {
          await owner?.finish();
        }
      };

      if (!(await attachWithAuthorship())) {
        const retryId = setTimeout(() => {
          pendingRetries.delete(documentName);
          if (cleanups.has(documentName)) return;
          retry().catch((err: unknown) => {
            log.error(
              { documentPath: documentName, err },
              `[ServerObserverExtension] Observer attachment retry was not admitted for '${documentName}'; the document refuses changes until recovery attaches them`,
            );
            if (resident() && !cleanups.has(documentName))
              opts.attachExhausted?.(documentName, doc);
          });
        }, 5000);
        pendingRetries.set(documentName, retryId);
      }
    },

    async afterUnloadDocument({ documentName }) {
      opts.onSaveHeld?.(documentName, false);
      const pending = pendingRetries.get(documentName);
      if (pending) {
        clearTimeout(pending);
        pendingRetries.delete(documentName);
      }

      const cleanup = cleanups.get(documentName);
      if (!cleanup) return;
      cleanup();
      cleanups.delete(documentName);
    },

    async onDestroy() {
      for (const id of pendingRetries.values()) clearTimeout(id);
      pendingRetries.clear();

      for (const [documentPath, cleanup] of cleanups.entries()) {
        try {
          cleanup();
        } catch (err) {
          log.error(
            { documentPath, err },
            `[ServerObserverExtension] Cleanup failed for '${documentPath}'`,
          );
        }
      }
      cleanups.clear();
    },
  };
}
