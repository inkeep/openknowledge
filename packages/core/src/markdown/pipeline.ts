import {
  type FromProseMirrorOptions,
  fromProseMirror,
  type RemarkProseMirrorOptions,
  remarkProseMirror,
} from '@handlewithcare/remark-prosemirror';
import type { Node as PmNode, Schema } from '@tiptap/pm/model';
import type { Root as MdastRoot, RootContent } from 'mdast';
import type { ConstructName, Unsafe } from 'mdast-util-to-markdown';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { type Pluggable, type Processor, unified } from 'unified';
import { VFile } from 'vfile';
import { VFileMessage } from 'vfile-message';

import type { RespelledMarkup } from '../bridge/parse-equivalence.ts';
import './mdast-augmentation.ts';
import { restoreFromMdx } from './autolink-void-html-guard.ts';
import { restoreBackslashEscapesPlugin } from './backslash-escape-guard.ts';
import { calloutTransformerPlugin } from './callout-transformer.ts';
import { commentPromoterPlugin } from './comment-promoter.ts';
import {
  dedentBlockJsxClose,
  type RemovedIndent,
  restoreIndentedPositions,
} from './dedent-block-jsx-close.ts';
import { detailsAccordionPromoterPlugin } from './details-accordion-promoter.ts';
import { divAlignPromoterPlugin } from './div-align-promoter.ts';
import {
  carriedTrailingEmpties,
  isRecordableLeadingRun,
  materializeDocEdgeBlankRuns,
  splitDocumentHeadBom,
} from './doc-edge-blank-runs.ts';
import { escapeDollarsAroundNotes, escapeDollarsThatPairUp } from './dollars-in-words.ts';
import { emptyTaskItemUnmintPlugin } from './empty-task-item.ts';
import { restoreEntityRefsPlugin } from './entity-ref-guard.ts';
import { escapeProvenancePlugin } from './escape-provenance.ts';
import { coalesceEscapedTextRuns } from './escaped-text-runs.ts';
import { highlightPromoterPlugin } from './highlight-promoter.ts';
import { useTagsWhereMisread } from './highlight-writer.ts';
import { imagePromoterPlugin } from './image-promoter.ts';
import { indentedCodePromoterPlugin } from './indented-code-promoter.ts';
import { insertInteriorBlankRunParagraphs } from './interior-blank-runs.ts';
import { linkReferenceDestinationPlugin } from './link-reference-destination.ts';
import { normalizeMarkEdges } from './mark-edges.ts';
import { moveMarksInsideLinks } from './marks-inside-links.ts';
import { mathPromoterPlugin } from './math-promoter.ts';
import type { SourceDocBoundary } from './mdast-augmentation.ts';
import { mergedPostParseWalkerPlugin } from './merged-walker.ts';
import { mermaidPromoterPlugin } from './mermaid-promoter.ts';
import { nonRenderingContextDemotePlugin } from './non-rendering-context-demote.ts';
import { maskNonRenderingContexts } from './non-rendering-contexts.ts';
import { remarkNoteLine } from './note-line-micromark.ts';
import { protectParserSource, restoreProtectedFieldsPlugin } from './parser-reservations.ts';
import { positionAwareBlankLineJoin } from './position-aware-join.ts';
import { withSharedPositionLookups } from './promoter-position.ts';
import { normalizeReferenceLabel } from './reference-label.ts';
import { remarkMdxAgnostic } from './remark-mdx-agnostic.ts';
import { findRespelledMarkup } from './respelled-markup.ts';
import { assembleMemoizedRoot, type SerializeBlockMemo } from './serialize-block-memo.ts';
import { singleDollarMathPromoterPlugin } from './single-dollar-math-promoter.ts';
import {
  doubleDollarsWhereMisread,
  labelsInBrackets,
  type SavedPage,
} from './single-dollar-math-writer.ts';
import { stripTrailingEdge } from './strip-trailing-edge.ts';
import { remarkTags } from './tag-to-markdown.ts';
import { underlinePromoterPlugin } from './underline-promoter.ts';
import { remarkUserMention } from './user-mention-micromark.ts';
import { voidBrPromoterPlugin } from './void-br-promoter.ts';
import { remarkWikiLink } from './wiki-link-micromark.ts';
import { pruneZeroEmissionBlocks } from './zero-emission-blocks.ts';

interface PipelineOptions {
  schema: Schema;
  handlers: RemarkProseMirrorOptions['handlers'];
  pmNodeHandlers: FromProseMirrorOptions<string, string>['nodeHandlers'];
  pmMarkHandlers: FromProseMirrorOptions<string, string>['markHandlers'];
  toMarkdownHandlers?: Record<string, unknown>;
}

interface SerializeMdOptions {
  schema: Schema;
  pmNodeHandlers: FromProseMirrorOptions<string, string>['nodeHandlers'];
  pmMarkHandlers: FromProseMirrorOptions<string, string>['markHandlers'];
  blockMemo?: { memo: SerializeBlockMemo; freshnessDerive: boolean };
  asVersion?: 'earlier';
  highlightTags?: false;
}

function ensureNonEmptyDoc(tree: MdastRoot): MdastRoot {
  const renderable = tree.children.some((n) => {
    const type = (n as { type: string }).type;
    return type !== 'yaml' && type !== 'toml';
  });
  if (renderable) return tree;
  return {
    ...tree,
    children: [...tree.children, { type: 'paragraph', children: [] } as never],
  };
}

export const ACTIVE_MDAST_PLUGINS = [
  { name: 'remark-parse', plugin: remarkParse },
  { name: 'escape-provenance', plugin: escapeProvenancePlugin },
  { name: 'remark-mdx-agnostic', plugin: remarkMdxAgnostic },
  { name: 'remark-gfm', plugin: remarkGfm },
  { name: 'remark-math', plugin: remarkMath, options: { singleDollarTextMath: false } },
  { name: 'remark-wiki-link', plugin: remarkWikiLink },
  { name: 'remark-user-mention', plugin: remarkUserMention },
  { name: 'remark-note-line', plugin: remarkNoteLine },
  { name: 'callout-transformer', plugin: calloutTransformerPlugin },
  { name: 'restore-from-mdx', plugin: restoreFromMdx },
  { name: 'void-br-promoter', plugin: voidBrPromoterPlugin },
  { name: 'restore-entity-refs', plugin: restoreEntityRefsPlugin },
  { name: 'restore-backslash-escapes', plugin: restoreBackslashEscapesPlugin },
  { name: 'details-accordion-promoter', plugin: detailsAccordionPromoterPlugin },
  { name: 'div-align-promoter', plugin: divAlignPromoterPlugin },
  { name: 'image-promoter', plugin: imagePromoterPlugin },
  { name: 'indented-code-promoter', plugin: indentedCodePromoterPlugin },
  { name: 'math-promoter', plugin: mathPromoterPlugin },
  { name: 'single-dollar-math-promoter', plugin: singleDollarMathPromoterPlugin },
  { name: 'highlight-promoter', plugin: highlightPromoterPlugin },
  { name: 'underline-promoter', plugin: underlinePromoterPlugin },
  { name: 'mermaid-promoter', plugin: mermaidPromoterPlugin },
  { name: 'comment-promoter', plugin: commentPromoterPlugin },
  { name: 'merged-post-parse-walker', plugin: mergedPostParseWalkerPlugin },
  { name: 'restore-protected-fields', plugin: restoreProtectedFieldsPlugin },
  { name: 'empty-task-item-unmint', plugin: emptyTaskItemUnmintPlugin },
  { name: 'link-reference-destination', plugin: linkReferenceDestinationPlugin },
  { name: 'non-rendering-context-demote', plugin: nonRenderingContextDemotePlugin },
  { name: 'ensure-non-empty-doc', plugin: () => ensureNonEmptyDoc },
] as const;

function createMdastProcessor(): Processor {
  const plugins = ACTIVE_MDAST_PLUGINS.map<Pluggable>((entry) =>
    'options' in entry ? [entry.plugin, entry.options] : entry.plugin,
  );
  return unified().use(plugins);
}

export function createParseProcessor(opts: PipelineOptions): Processor {
  const processor = createMdastProcessor();
  processor.use(remarkProseMirror, { schema: opts.schema, handlers: opts.handlers });
  return processor.freeze();
}

const BESIDE_IMAGE_ALT: ConstructName[] = [
  'reference',
  'titleQuote',
  'destinationLiteral',
  'destinationRaw',
];

const PAGE_UNSAFE: Unsafe[] = [
  {
    character: '`',
    inConstruct: ['okAtxHeading', 'okSetextHeading'],
    notInConstruct: ['reference', 'titleQuote'],
  },
  {
    character: '<',
    inConstruct: 'image',
    notInConstruct: BESIDE_IMAGE_ALT,
    after: '[a-zA-Z/?!]',
  },
  { character: '{', inConstruct: 'image', notInConstruct: BESIDE_IMAGE_ALT },
];

export function createSerializeProcessor(
  opts: Pick<PipelineOptions, 'toMarkdownHandlers'> & Pick<SerializeMdOptions, 'asVersion'>,
): Processor {
  const processor = unified()
    .use(remarkFrontmatter, ['yaml'])
    .use(remarkGfm, { tablePipeAlign: false })
    .use(remarkMath, { singleDollarTextMath: false })
    .use(remarkMdxAgnostic)
    .use(remarkWikiLink)
    .use(remarkUserMention)
    .use(remarkTags)
    .use(remarkStringify, {
      bullet: '-',
      fences: true,
      rule: '-',
      join: [positionAwareBlankLineJoin],
      unsafe: PAGE_UNSAFE,
      ...(opts.toMarkdownHandlers ? { handlers: opts.toMarkdownHandlers } : {}),
      asVersion: opts.asVersion,
    });
  processor.freeze();
  return processor as unknown as Processor;
}

function captureDocBoundary(
  root: MdastRoot,
  source: string,
  hadBom: boolean,
): SourceDocBoundary | undefined {
  let leading: string | undefined;
  let trailing: string | undefined;

  const children = root.children;
  if (children.length > 0) {
    const firstStart = children[0]?.position?.start?.offset;
    if (typeof firstStart === 'number' && firstStart > 0) {
      const gap = source.slice(0, firstStart);
      if (isRecordableLeadingRun(gap)) leading = gap;
    }
    const lastEnd = children[children.length - 1]?.position?.end?.offset;
    if (typeof lastEnd === 'number' && lastEnd <= source.length) {
      const gap = source.slice(lastEnd);
      if (carriedTrailingEmpties(gap) > 0) trailing = gap;
    }
  }

  if (!hadBom && leading === undefined && trailing === undefined) {
    return undefined;
  }
  const boundary: SourceDocBoundary = {
    ...(hadBom ? { bom: true as const } : {}),
    ...(leading !== undefined ? { leading } : {}),
    ...(trailing !== undefined ? { trailing } : {}),
  };
  root.data ??= {};
  root.data.sourceDocBoundary = boundary;
  return boundary;
}

function readDocBoundary(value: unknown): SourceDocBoundary | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const out: { bom?: true; leading?: string; trailing?: string } = {};
  if (v.bom === true) out.bom = true;
  if (typeof v.leading === 'string' && isRecordableLeadingRun(v.leading)) {
    out.leading = v.leading;
  }
  if (typeof v.trailing === 'string' && carriedTrailingEmpties(v.trailing) > 0) {
    out.trailing = v.trailing;
  }
  return out.bom || out.leading || out.trailing ? out : undefined;
}

export function parseMd(
  rawSource: string,
  processor: Processor,
  onRespelledMarkup?: (markup: RespelledMarkup) => void,
): PmNode {
  const { source, hadBom, transformed } = parseTransformedMdast(rawSource, processor);
  onRespelledMarkup?.(findRespelledMarkup(transformed, source));
  insertInteriorBlankRunParagraphs(transformed, source);
  const captured = captureDocBoundary(transformed, source, hadBom);
  const boundary = captured ? materializeDocEdgeBlankRuns(transformed, captured) : undefined;
  const doc = (processor as unknown as { stringify(tree: unknown): PmNode }).stringify(transformed);
  if (!boundary) return doc;
  return doc.type.create({ ...doc.attrs, sourceDocBoundary: boundary }, doc.content, doc.marks);
}

export function editorMdastToPm(children: readonly RootContent[], processor: Processor): PmNode {
  return (processor as unknown as { stringify(tree: unknown): PmNode }).stringify({
    type: 'root',
    children,
  });
}

let standaloneProcessor: Processor | undefined;

export function parseMarkdownToMdast(source: string): MdastRoot {
  standaloneProcessor ??= createMdastProcessor().freeze();
  return parseMdToMdast(source, standaloneProcessor);
}

export function parseMdToMdast(rawSource: string, processor: Processor): MdastRoot {
  if (!rawSource.trim()) return { type: 'root', children: [] };
  return parseToMdast(rawSource, processor, false);
}

export function parseMdToEditorMdast(rawSource: string, processor: Processor): MdastRoot {
  return parseToMdast(rawSource, processor, true);
}

function prepareParserSource(rawSource: string): {
  source: string;
  hadBom: boolean;
  removed: readonly RemovedIndent[];
  tokens: string;
} {
  const { source: rawAfterBom, hadBom } = splitDocumentHeadBom(rawSource);
  const removed: RemovedIndent[] = [];
  const source = dedentBlockJsxClose(rawAfterBom, removed);
  const tokens = protectParserSource(source);
  return { source, hadBom, removed, tokens };
}

export type ParserContextLayers = readonly [protectedTokens: string, nonRenderingMask: string];

export function parserContextLayers(rawSource: string): ParserContextLayers {
  const { source, tokens } = prepareParserSource(rawSource);
  return [tokens, maskNonRenderingContexts(source)];
}

function parseTransformedMdast(
  rawSource: string,
  processor: Processor,
): {
  source: string;
  hadBom: boolean;
  removed: readonly RemovedIndent[];
  transformed: MdastRoot;
} {
  const { source, hadBom, removed, tokens } = prepareParserSource(rawSource);
  const file = new VFile(tokens);
  const tree = processor.parse(file);
  file.value = source;
  return {
    source,
    hadBom,
    removed,
    transformed: withSharedPositionLookups(() => processor.runSync(tree, file)) as MdastRoot,
  };
}

export function readRespelledMarkup(
  rawSource: string,
  processor: Processor,
): RespelledMarkup | undefined {
  let parsed: ReturnType<typeof parseTransformedMdast>;
  try {
    parsed = parseTransformedMdast(rawSource, processor);
  } catch (err) {
    if (err instanceof VFileMessage) return undefined;
    throw err;
  }
  return findRespelledMarkup(parsed.transformed, parsed.source);
}

function parseToMdast(
  rawSource: string,
  processor: Processor,
  materializeBlankRuns: boolean,
): MdastRoot {
  const { source, hadBom, removed, transformed } = parseTransformedMdast(rawSource, processor);
  if (materializeBlankRuns) insertInteriorBlankRunParagraphs(transformed, source);
  const captured = captureDocBoundary(transformed, source, hadBom);
  if (materializeBlankRuns && captured) materializeDocEdgeBlankRuns(transformed, captured);
  restoreIndentedPositions(transformed, removed);
  return transformed;
}

function toSerializableMdast(doc: PmNode, opts: SerializeMdOptions, saved: SavedPage): MdastRoot {
  const mdast: MdastRoot = fromProseMirror(doc, {
    schema: opts.schema,
    nodeHandlers: opts.pmNodeHandlers,
    markHandlers: opts.pmMarkHandlers,
  });

  const isAsEarlier = opts.asVersion === 'earlier';
  stripTrailingEdge(mdast, { keepsEmptyLines: isAsEarlier });

  coalesceEscapedTextRuns(mdast);

  if (isAsEarlier) moveMarksInsideLinks(mdast);
  else normalizeMarkEdges(mdast);

  doubleDollarsWhereMisread(mdast, saved);

  escapeDollarsThatPairUp(mdast);

  if (!isAsEarlier && opts.highlightTags !== false)
    for (const block of mdast.children) useTagsWhereMisread(block, saved);

  if (!isAsEarlier) escapeDollarsAroundNotes(mdast, saved);

  pruneZeroEmissionBlocks(mdast);

  return mdast;
}

function toMemoizedMdast(
  doc: PmNode,
  processor: Processor,
  opts: SerializeMdOptions,
  saved: SavedPage,
): MdastRoot | undefined {
  const blockMemo = opts.blockMemo;
  if (!blockMemo) return undefined;
  if (doc.type !== opts.schema.topNodeType || opts.pmNodeHandlers?.[doc.type.name]) {
    return undefined;
  }
  return assembleMemoizedRoot(
    blockMemo.memo,
    doc,
    {
      processor,
      nodeHandlers: opts.pmNodeHandlers,
      freshnessDerive: blockMemo.freshnessDerive,
      definedLabels: [...saved.definedLabels].join('\n'),
    },
    (block): RootContent[] =>
      toSerializableMdast(doc.type.create(doc.attrs, block), opts, saved).children,
  );
}

function definedLabelsInFormulas(doc: PmNode): ReadonlySet<string> {
  const defined = new Set<string>();
  doc.descendants(({ type, attrs, isTextblock }) => {
    if (type.name === 'linkRefDef') defined.add(normalizeReferenceLabel(String(attrs.label)));
    if (type.name === 'footnoteDefinition') {
      defined.add(normalizeReferenceLabel(`^${attrs.identifier}`));
    }
    return !isTextblock;
  });
  const named = new Set<string>();
  if (defined.size === 0) return named;
  doc.descendants(({ type, attrs }) => {
    if (type.name !== 'mathInline' || attrs.sourceDelimiter !== '$') return;
    for (const label of labelsInBrackets(attrs.formula)) if (defined.has(label)) named.add(label);
  });
  return named;
}

export function serializeMd(doc: PmNode, processor: Processor, opts: SerializeMdOptions): string {
  const saved: SavedPage = {
    write: (page) => String(processor.stringify(page)),
    read: parseMarkdownToMdast,
    definedLabels: definedLabelsInFormulas(doc),
  };
  const mdast =
    toMemoizedMdast(doc, processor, opts, saved) ?? toSerializableMdast(doc, opts, saved);

  const boundary = readDocBoundary(doc.attrs?.sourceDocBoundary);

  let out = String(processor.stringify(mdast));
  if (boundary?.leading) out = boundary.leading + out;
  if (boundary?.trailing) {
    out = out.replace(/\n+$/, '') + boundary.trailing;
  }
  if (boundary?.bom) out = `\uFEFF${out}`;
  return out;
}
