import type { Nodes, Root } from 'mdast';
import type { Construct } from 'micromark-util-types';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { type Processor, unified } from 'unified';
import { isMap, isScalar } from 'yaml';
import { fmRegionSizeError } from './bridge/frontmatter-region.ts';
import { parseYamlWithUniqueKeys } from './frontmatter/unique-keys.ts';
import { closedHtmlComments, type HtmlCommentRange } from './markdown/html-comments.ts';

export const SLIDE_ASSET_LIMITS = {
  count: 32,
  bytes: 10_000_000,
  totalBytes: 20_000_000,
} as const;

export { SLIDE_IMAGE_EXTENSIONS } from './constants/upload.ts';

export const SLIDE_IMAGE_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
] as const;

export interface SlideImageReference {
  href: string;
  alt: string | null;
  title: string | null;
  start: number;
  end: number;
}

export interface SlideBodySlice {
  readonly content: string;
  readonly offset: number;
}

interface ImageDefinition {
  readonly url: string;
  readonly title: string | null;
}

interface PositionedDefinition extends ImageDefinition {
  readonly identifier: string;
  readonly start: number;
}

function matchInlineFrontmatter(raw: string): { length: number; yaml: string } | null {
  if (!raw.startsWith('---')) return null;
  let i = 3;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 10 || code === 13) break;
    if (code === 0x2028 || code === 0x2029) return null;
    i += 1;
  }
  if (i >= raw.length) return null;
  if (raw.charCodeAt(i) === 13) {
    while (i < raw.length && raw.charCodeAt(i) === 13) i += 1;
    if (i < raw.length && raw.charCodeAt(i) === 10) i += 1;
  } else {
    i += 1;
  }
  const close = raw.indexOf('---', i);
  if (close < 0) return null;
  return { length: close + 3, yaml: raw.slice(i, close) };
}
const RE_YAML_CODEBLOCK = /^\s*```ya?ml([\s\S]*?)```/;
const RE_LEADING_BACKTICKS = /^(\s*)(`{3,})/;
const RE_OPEN_COMMONMARK_FENCE = /^ {0,3}(`{3,}|~{3,})/;
const RE_CLOSE_COMMONMARK_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

export class SlideImageReferenceError extends Error {}

function visit(node: Nodes, callback: (node: Nodes) => void) {
  callback(node);
  if ('children' in node) for (const child of node.children) visit(child, callback);
}

function advanceHtmlCommentState(line: string, inHtmlComment: boolean): boolean {
  let cursor = 0;
  let inside = inHtmlComment;
  while (cursor < line.length) {
    if (inside) {
      const end = line.indexOf('-->', cursor);
      if (end < 0) return true;
      inside = false;
      cursor = end + 3;
    } else {
      const start = line.indexOf('<!--', cursor);
      if (start < 0) return false;
      const end = line.indexOf('-->', start + 4);
      if (end < 0) return true;
      cursor = end + 3;
    }
  }
  return inside;
}

interface ParsedSlideBody extends SlideBodySlice {
  readonly rawEnd: number;
}

interface MarkerEntry {
  readonly pos: number;
  readonly end: number;
  readonly len: number;
}

interface MarkerBucket {
  readonly entries: MarkerEntry[];
  readonly suffixMax: number[];
}

function buildMarkerBuckets(
  grouped: ReadonlyMap<string, MarkerEntry[]>,
): Map<string, MarkerBucket> {
  const index = new Map<string, MarkerBucket>();
  for (const [key, entries] of grouped) {
    const suffixMax = new Array<number>(entries.length);
    let max = 0;
    for (let k = entries.length - 1; k >= 0; k--) {
      max = Math.max(max, entries[k].len);
      suffixMax[k] = max;
    }
    index.set(key, { entries, suffixMax });
  }
  return index;
}

function findFirstMarkerAtOrAfter(
  bucket: MarkerBucket | undefined,
  minPos: number,
  minLen: number,
): MarkerEntry | null {
  if (!bucket) return null;
  const { entries, suffixMax } = bucket;
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid].pos < minPos) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= entries.length || suffixMax[lo] < minLen) return null;
  for (let k = lo; k < entries.length; k++) {
    if (entries[k].len >= minLen) return entries[k];
  }
  return null;
}

function buildSlidevFenceIndex(rawLines: readonly string[]): Map<string, MarkerBucket> {
  const grouped = new Map<string, MarkerEntry[]>();
  for (let i = 0; i < rawLines.length; i++) {
    const match = RE_LEADING_BACKTICKS.exec(rawLines[i] ?? '');
    if (!match) continue;
    const indent = match[1] ?? '';
    const len = (match[2] ?? '').length;
    let list = grouped.get(indent);
    if (!list) {
      list = [];
      grouped.set(indent, list);
    }
    list.push({ pos: i, end: i, len });
  }
  return buildMarkerBuckets(grouped);
}

type FrontmatterYamlKind = 'fields' | 'empty' | 'invalid' | 'too_large';

function frontmatterYamlKind(source: string): FrontmatterYamlKind {
  if (fmRegionSizeError(source)) return 'too_large';
  const doc = parseYamlWithUniqueKeys(source);
  if (doc.errors.length > 0) return 'invalid';
  const contents = doc.contents;
  if (contents === null || (isScalar(contents) && contents.value === null)) return 'empty';
  if (!isMap(contents)) return 'invalid';
  if (contents.items.length === 0) return 'empty';
  return contents.items.every((pair) => isScalar(pair.key) && typeof pair.key.value === 'string')
    ? 'fields'
    : 'invalid';
}

function headerClosesInline(inlineYaml: string, standaloneYaml: string | null): boolean {
  const standaloneKind = standaloneYaml === null ? null : frontmatterYamlKind(standaloneYaml);
  if (standaloneKind === 'fields') return false;
  if (standaloneKind === 'too_large' && inlineYaml.length > 0 && !inlineYaml.endsWith('\n'))
    return false;
  const inlineKind =
    standaloneKind !== null && inlineYaml === standaloneYaml
      ? standaloneKind
      : frontmatterYamlKind(inlineYaml);
  return inlineKind === 'fields' || inlineKind === 'empty';
}

function splitSlideLines(content: string): {
  rawLines: string[];
  lineStarts: number[];
  lineEnds: number[];
} {
  const rawLines: string[] = [];
  const lineStarts: number[] = [];
  const lineEnds: number[] = [];
  let start = 0;
  for (let index = 0; index < content.length; ) {
    const code = content.charCodeAt(index);
    if (code === 10) {
      rawLines.push(content.slice(start, index));
      lineStarts.push(start);
      lineEnds.push(index);
      index += 1;
      start = index;
    } else if (code === 13) {
      let runEnd = index + 1;
      while (runEnd < content.length && content.charCodeAt(runEnd) === 13) runEnd += 1;
      if (runEnd < content.length && content.charCodeAt(runEnd) === 10) {
        rawLines.push(content.slice(start, index));
        lineStarts.push(start);
        lineEnds.push(index);
        index = runEnd + 1;
        start = index;
      } else {
        for (let cr = index; cr < runEnd; cr += 1) {
          rawLines.push(content.slice(start, cr));
          lineStarts.push(start);
          lineEnds.push(cr);
          start = cr + 1;
        }
        index = runEnd;
      }
    } else {
      index += 1;
    }
  }
  rawLines.push(content.slice(start));
  lineStarts.push(start);
  lineEnds.push(content.length);
  return { rawLines, lineStarts, lineEnds };
}

function splitSlideBodies(content: string): ParsedSlideBody[] {
  const { rawLines, lineStarts, lineEnds } = splitSlideLines(content);
  const bodies: ParsedSlideBody[] = [];
  let start = 0;
  let contentStart = 0;
  let hasClosedFrontmatter = false;
  const slice = (end: number) => {
    if (start === end) return;
    const rawOffset = lineStarts[start] ?? 0;
    const rawEnd = end < rawLines.length ? (lineEnds[end - 1] ?? 0) : content.length;
    const raw = content.slice(rawOffset, rawEnd);
    let bodyStart = 0;
    const inlineMatter = matchInlineFrontmatter(raw);
    if (hasClosedFrontmatter && contentStart > start) {
      const standaloneEnd =
        contentStart >= end ? raw.length : (lineStarts[contentStart] ?? rawEnd) - rawOffset;
      if (inlineMatter && inlineMatter.length < standaloneEnd) {
        let standaloneYaml: string | null = null;
        if (bodies.length === 0) {
          standaloneYaml =
            contentStart - 1 > start + 1
              ? `${rawLines.slice(start + 1, contentStart - 1).join('\n')}\n`
              : '';
        }
        const inlineYaml = inlineMatter.yaml.replace(/\r+(\n)?/g, (match, lf) =>
          lf ? '\n' : '\n'.repeat(match.length),
        );
        bodyStart = headerClosesInline(inlineYaml, standaloneYaml)
          ? inlineMatter.length
          : standaloneEnd;
      } else {
        bodyStart = standaloneEnd;
      }
    } else if (inlineMatter) {
      bodyStart = inlineMatter.length;
    } else {
      const yamlBlock = RE_YAML_CODEBLOCK.exec(raw);
      if (yamlBlock) bodyStart = yamlBlock[0].length;
    }
    const afterMatter = raw.slice(bodyStart);
    const trimmedRight = afterMatter.trimEnd();
    let bodyEnd = raw.length;
    let lastComment: HtmlCommentRange | undefined;
    for (const comment of closedHtmlComments(trimmedRight)) lastComment = comment;
    if (lastComment?.end === trimmedRight.length) bodyEnd = bodyStart + lastComment.start;
    bodies.push({
      offset: rawOffset + bodyStart,
      content: raw.slice(bodyStart, bodyEnd),
      rawEnd: rawOffset + raw.length,
    });
    start = end + 1;
    contentStart = end + 1;
    hasClosedFrontmatter = false;
  };
  for (const { line, opensSettings, settingsEnd } of slideSeparators(rawLines)) {
    slice(line);
    if (opensSettings) {
      start = line;
      hasClosedFrontmatter = settingsEnd !== null;
      contentStart = settingsEnd === null ? start : settingsEnd + 1;
    }
  }
  if (start <= rawLines.length - 1) slice(rawLines.length);
  return bodies;
}

interface SlideSeparator {
  readonly line: number;
  readonly opensSettings: boolean;
  readonly settingsEnd: number | null;
}

function slideSeparators(rawLines: readonly string[]): SlideSeparator[] {
  const fenceIndex = buildSlidevFenceIndex(rawLines);
  const separators: SlideSeparator[] = [];
  let inHtmlComment = false;
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i] ?? '';
    const line = rawLine.trimEnd();
    if (inHtmlComment) {
      inHtmlComment = advanceHtmlCommentState(rawLine, true);
      continue;
    }
    if (line.startsWith('---')) {
      const separator = i;
      const next = rawLines[i + 1];
      const opensSettings = line[3] !== '-' && Boolean(next?.trim());
      let settingsEnd: number | null = null;
      if (opensSettings) {
        for (i += 1; i < rawLines.length; i++) {
          if ((rawLines[i] ?? '').trimEnd() === '---') {
            settingsEnd = i;
            break;
          }
        }
      }
      separators.push({ line: separator, opensSettings, settingsEnd });
    } else if (line.trimStart().startsWith('```')) {
      const match = RE_LEADING_BACKTICKS.exec(line);
      if (match) {
        const closer = findFirstMarkerAtOrAfter(
          fenceIndex.get(match[1] ?? ''),
          i + 1,
          (match[2] ?? '').length,
        );
        if (closer) i = closer.pos;
      }
    } else {
      inHtmlComment = advanceHtmlCommentState(rawLine, false);
    }
  }
  return separators;
}

export function blankSlideSettings(slides: string): string {
  const { rawLines, lineStarts, lineEnds } = splitSlideLines(slides);
  let shown = '';
  let end = 0;
  for (const { line, settingsEnd } of slideSeparators(rawLines)) {
    const start = lineStarts[line] ?? 0;
    const settings = slides.slice(lineEnds[line], lineStarts[settingsEnd ?? line]);
    const lastBlankLine = settings.includes('---') ? line : (settingsEnd ?? line);
    shown += slides.slice(end, start);
    end = lineEnds[lastBlankLine] ?? slides.length;
    shown += slides.slice(start, end).replace(/[^\r\n]/g, ' ');
  }
  return shown + slides.slice(end);
}

class IndexedLabels extends Array<string> {
  readonly #own = new Set<string>();
  readonly #shared: ReadonlySet<string>;

  constructor(labels: Iterable<string>, shared: ReadonlySet<string>) {
    super();
    this.#shared = shared;
    for (const label of labels) this.push(label);
  }

  override push(...labels: string[]): number {
    for (const label of labels) this.#own.add(label);
    return super.push(...labels);
  }

  override includes(label: string): boolean {
    return this.#own.has(label) || this.#shared.has(label);
  }
}

const NO_LABELS: ReadonlySet<string> = new Set();

function remarkIndexedLabels(this: Processor, sharedLabels: ReadonlySet<string>) {
  const indexLabels: Construct = {
    tokenize(_effects, _ok, nok) {
      const { parser } = this;
      if (!(parser.defined instanceof IndexedLabels))
        parser.defined = new IndexedLabels(parser.defined, sharedLabels);
      if (!(parser.gfmFootnotes instanceof IndexedLabels))
        parser.gfmFootnotes = new IndexedLabels(parser.gfmFootnotes ?? [], NO_LABELS);
      return nok;
    },
  };
  const data = this.data();
  data.micromarkExtensions ??= [];
  data.micromarkExtensions.push({
    document: { ['['.charCodeAt(0)]: indexLabels },
    text: { [']'.charCodeAt(0)]: indexLabels },
  });
}

function slideParser(sharedLabels: ReadonlySet<string>) {
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkIndexedLabels, sharedLabels);
}

const bodyParser = slideParser(NO_LABELS);

function collectDefinitionsFromTree(tree: Root): PositionedDefinition[] {
  const definitions: PositionedDefinition[] = [];
  visit(tree, (node) => {
    if (node.type !== 'definition') return;
    const start = node.position?.start.offset;
    if (start === undefined) return;
    definitions.push({
      identifier: node.identifier,
      url: node.url,
      title: node.title ?? null,
      start,
    });
  });
  return definitions;
}

function buildCommonMarkLineCloserIndex(deckSource: string): Map<string, MarkerBucket> {
  const grouped = new Map<string, MarkerEntry[]>();
  for (const match of deckSource.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    const raw = match[0];
    if (raw.length === 0) break;
    const pos = match.index ?? 0;
    const end = pos + raw.length;
    const lineText = raw.replace(/(?:\r\n|\r|\n)$/, '');
    const close = RE_CLOSE_COMMONMARK_FENCE.exec(lineText);
    if (close) {
      const run = close[1] ?? '';
      const char = run[0];
      let list = grouped.get(char);
      if (!list) {
        list = [];
        grouped.set(char, list);
      }
      list.push({ pos, end, len: run.length });
    }
    if (end >= deckSource.length) break;
  }
  return buildMarkerBuckets(grouped);
}

function isClosedTopLevelFencedCode(raw: string, value: string): boolean {
  const rawLines = raw.split(/\r\n|\n|\r/);
  if (rawLines.length < 2) return false;
  const open = RE_OPEN_COMMONMARK_FENCE.exec(rawLines[0] ?? '');
  if (!open) return false;
  const marker = open[1] ?? '';
  const valueLines = value === '' ? 0 : value.split(/\r\n|\n|\r/).length;
  if (rawLines.length <= valueLines + 1) return false;
  const close = RE_CLOSE_COMMONMARK_FENCE.exec(rawLines[rawLines.length - 1] ?? '');
  return Boolean(close && close[1]?.[0] === marker[0] && close[1].length >= marker.length);
}

function collectClosedRenderedCodeRanges(
  markdown: string,
  baseOffset: number,
): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  const tree = bodyParser.parse(markdown);
  const topLevelNodes = new Set<Nodes>(tree.children);
  visit(tree, (node) => {
    if (node.type !== 'code') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    const raw = markdown.slice(start, end);
    const firstLine = raw.split(/\r\n|\n|\r/, 1)[0] ?? '';
    if (!RE_OPEN_COMMONMARK_FENCE.test(firstLine)) return;
    if (
      !topLevelNodes.has(node) ||
      markdown.slice(end).trim().length > 0 ||
      isClosedTopLevelFencedCode(raw, node.value)
    ) {
      ranges.push({ start: baseOffset + start, end: baseOffset + end });
    }
  });
  return ranges;
}

function trailingUnclosedFence(
  markdown: string,
  tree: Root,
  maxOpenOffset: number,
): { readonly char: string; readonly len: number } | null {
  const last = tree.children.at(-1);
  if (last?.type !== 'code') return null;
  const start = last.position?.start.offset;
  const end = last.position?.end.offset;
  if (start === undefined || end === undefined || start >= maxOpenOffset) return null;
  if (markdown.slice(end).trim().length > 0) return null;
  const raw = markdown.slice(start, end);
  const firstLine = raw.split(/\r\n|\n|\r/, 1)[0] ?? '';
  const open = RE_OPEN_COMMONMARK_FENCE.exec(firstLine);
  if (!open) return null;
  if (isClosedTopLevelFencedCode(raw, last.value)) return null;
  const marker = open[1] ?? '';
  return { char: marker[0], len: marker.length };
}

function collectDeckFallbackDefinitions(
  bodies: readonly ParsedSlideBody[],
  deckSource: string,
): Map<string, ImageDefinition> {
  const closerIndex = buildCommonMarkLineCloserIndex(deckSource);
  const definitions = new Map<string, ImageDefinition>();
  let skipUntilOffset = 0;
  for (const body of bodies) {
    const bodyEnd = body.offset + body.content.length;
    if (body.rawEnd <= skipUntilOffset) continue;
    const visibleStart = Math.max(body.offset, skipUntilOffset);
    const sliced = visibleStart > body.offset;
    const visible =
      visibleStart < bodyEnd
        ? sliced
          ? body.content.slice(visibleStart - body.offset)
          : body.content
        : '';
    const trimmed = visible.trim();
    const parseShift = sliced ? 1 : 0;
    const parseInput = sliced ? `\n${visible}` : visible;
    const untrimmedTree = trimmed ? bodyParser.parse(parseInput) : null;
    if (trimmed && untrimmedTree) {
      const untrimmed = collectDefinitionsFromTree(untrimmedTree);
      if (untrimmed.length > 0) {
        let renderedBySpan: Map<string, ImageDefinition> | null = null;
        let closedRenderedRanges: Array<{ readonly start: number; readonly end: number }> | null =
          null;
        if (!sliced && trimmed !== visible) {
          const lead = visible.length - visible.trimStart().length;
          renderedBySpan = new Map();
          for (const def of collectDefinitionsFromTree(bodyParser.parse(trimmed))) {
            renderedBySpan.set(`${def.identifier}\0${lead + def.start}`, {
              url: def.url,
              title: def.title,
            });
          }
        } else if (sliced) {
          const renderedTrimmed = body.content.trim();
          const renderedLead = body.content.length - body.content.trimStart().length;
          closedRenderedRanges = collectClosedRenderedCodeRanges(
            renderedTrimmed,
            body.offset + renderedLead,
          );
        }
        let rangeIdx = 0;
        for (const def of untrimmed) {
          if (definitions.has(def.identifier)) continue;
          const relStart = def.start - parseShift;
          if (renderedBySpan !== null) {
            const renderedDef = renderedBySpan.get(`${def.identifier}\0${relStart}`);
            if (!renderedDef || renderedDef.url !== def.url || renderedDef.title !== def.title) {
              continue;
            }
          } else if (closedRenderedRanges !== null) {
            const absStart = visibleStart + relStart;
            while (
              rangeIdx < closedRenderedRanges.length &&
              closedRenderedRanges[rangeIdx].end <= absStart
            ) {
              rangeIdx += 1;
            }
            if (
              rangeIdx < closedRenderedRanges.length &&
              absStart >= closedRenderedRanges[rangeIdx].start
            ) {
              continue;
            }
          }
          definitions.set(def.identifier, { url: def.url, title: def.title });
        }
      }
    }
    const intactEnd = body.rawEnd;
    let fenceSource = parseInput;
    let fenceTree = untrimmedTree;
    if (intactEnd > bodyEnd) {
      const intactRaw = deckSource.slice(visibleStart, intactEnd);
      if (intactRaw.trim()) {
        fenceSource = sliced ? `\n${intactRaw}` : intactRaw;
        fenceTree = bodyParser.parse(fenceSource);
      }
    }
    if (fenceTree && visibleStart < bodyEnd) {
      const maxOpenOffset = parseShift + (bodyEnd - visibleStart);
      const unclosed = trailingUnclosedFence(fenceSource, fenceTree, maxOpenOffset);
      if (unclosed) {
        const closer = findFirstMarkerAtOrAfter(
          closerIndex.get(unclosed.char),
          intactEnd,
          unclosed.len,
        );
        if (closer) skipUntilOffset = closer.end;
      }
    }
  }
  return definitions;
}

function collectImagesWithDefinitions(
  bodies: readonly SlideBodySlice[],
  deckDefinitions: ReadonlyMap<string, ImageDefinition>,
): SlideImageReference[][] {
  const imageParser = slideParser(
    new Set(Array.from(deckDefinitions.keys(), (id) => id.toUpperCase())),
  );
  return bodies.map((body) => {
    const trimmed = body.content.trim();
    if (!trimmed.includes('![')) return [];
    const lead = body.content.length - body.content.trimStart().length;
    const tree = imageParser.parse(trimmed);
    const local = new Map<string, ImageDefinition>();
    for (const definition of collectDefinitionsFromTree(tree)) {
      if (!local.has(definition.identifier)) local.set(definition.identifier, definition);
    }
    const images: SlideImageReference[] = [];
    visit(tree, (node) => {
      if (node.type !== 'image' && node.type !== 'imageReference') return;
      const target =
        node.type === 'image'
          ? node
          : (local.get(node.identifier) ?? deckDefinitions.get(node.identifier));
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (!target || start === undefined || end === undefined)
        throw new SlideImageReferenceError('Slide image reference is unavailable');
      images.push({
        href: target.url,
        start: body.offset + lead + start,
        end: body.offset + lead + end,
        alt: node.alt ?? null,
        title: target.title ?? null,
      });
    });
    return images;
  });
}

export function collectSlideBodyImages(
  bodies: readonly SlideBodySlice[],
  deckSource: string,
): SlideImageReference[][] {
  if (!bodies.some((body) => body.content.includes('!['))) {
    return bodies.map(() => []);
  }
  const deckDefinitions = collectDeckFallbackDefinitions(splitSlideBodies(deckSource), deckSource);
  return collectImagesWithDefinitions(bodies, deckDefinitions);
}

export function slideImageReferences(content: string): SlideImageReference[] {
  if (!content.includes('![')) return [];
  const bodies = splitSlideBodies(content);
  const deckDefinitions = collectDeckFallbackDefinitions(bodies, content);
  return collectImagesWithDefinitions(bodies, deckDefinitions).flat();
}
