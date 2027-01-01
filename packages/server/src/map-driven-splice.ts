import { isDeepStrictEqual } from 'node:util';
import {
  documentBodyLineEnding,
  extensionOf,
  IMAGE_EXTENSIONS,
  type LfProjection,
  type LineEnding,
  type MarkdownManager,
  normalizeBridge,
  type ParserContextLayers,
  parsedBodyOf,
  projectToLf,
  type SerializeCallOptions,
  spellLineEndings,
  splitDocumentHeadBom,
} from '@inkeep/openknowledge-core';
import { trimTrailingSpacesAndTabs } from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import type { JSONContent } from '@tiptap/core';
import { diffChars } from 'diff';
import type { Nodes, RootContent } from 'mdast';
import { copyDetachedFromSource } from './detached-string.ts';
import { EMPTY_TASK_LINE } from './line-forms.ts';
import type { MapDrivenSpliceMemoSkipReason } from './metrics.ts';

export interface MapDrivenSplice {
  readonly spliceStart: number;
  readonly spliceEnd: number;
  readonly newSlice: string;
  readonly keepsOtherBlockSpelling?: true;
}

export function computeCapturedSourceSplice(
  currentText: string,
  edit: { block: number; child: number; start: number; removed: number; inserted: string },
  ordinary: MapDrivenSplice | null,
  incoming: JSONContent,
  canonicalWitness: string | undefined,
  mdManager: MarkdownManager,
  parseEditor: (body: string) => JSONContent,
  onTrialParseRejected: () => void,
): MapDrivenSplice | null {
  const parsed = <T>(parse: () => T): T | undefined => {
    try {
      return parse();
    } catch {
      onTrialParseRejected();
      return undefined;
    }
  };
  const rawBody = parsedBodyOf(currentText);
  const offset = currentText.length - rawBody.length;
  const projection = projectToLf(rawBody);
  const { source, hadBom } = splitDocumentHeadBom(projection.text);
  const rawOffset = (lfOffset: number) =>
    offset + projection.toRawOffset(Number(hadBom) + lfOffset);
  const blocks = parsed(() => mdManager.parseToEditorMdast(source))?.children;
  if (!blocks) return null;
  const editorBlockOf = matchFilledBlocks(blocks, incoming.content ?? []);
  if (!editorBlockOf) return null;
  const target = locateTextEdit(incoming.content?.[edit.block]?.content ?? [], edit);
  if (!target) return null;
  const paragraph = blocks[editorBlockOf.indexOf(edit.block)];
  if (paragraph?.type !== 'paragraph') return null;
  let textAt = 0;
  const leaf = paragraph.children.find((node) => {
    const startsAtTarget = node.type === 'text' && textAt === target.textOffset;
    textAt += inlineTextLength(node);
    return startsAtTarget;
  });
  if (leaf?.type !== 'text' || /[\r\n]/.test(leaf.value)) return null;
  const start = leaf.position?.start.offset;
  const end = leaf.position?.end.offset;
  if (start === undefined || end === undefined || source.slice(start, end) !== leaf.value)
    return null;
  const nextText =
    leaf.value.slice(0, target.start) +
    edit.inserted +
    leaf.value.slice(target.start + edit.removed);
  const editedLeaf = incoming.content?.[edit.block]?.content?.[target.child];
  if (
    target.start + edit.removed > leaf.value.length ||
    editedLeaf?.type !== 'text' ||
    editedLeaf.text !== nextText
  )
    return null;

  const ending = documentBodyLineEnding(currentText);
  const respells = (s: string) => spellLineEndings(s, ending) !== s;
  let last = offset;
  let atRisk = false;
  for (const [i, block] of blocks.entries()) {
    if (block.type !== 'paragraph') continue;
    const atoms = (incoming.content?.[editorBlockOf[i] ?? -1]?.content ?? []).filter(
      (node) => node.type !== 'text',
    );
    const elements = block.children.filter((node) => inlineTextLength(node) === 0);
    if (atoms.length !== elements.length) continue;
    for (const [j, node] of elements.entries()) {
      const atom = atoms[j];
      if (
        node.type !== 'mdxJsxTextElement' ||
        atom?.type !== 'jsxInline' ||
        atom.attrs?.sourceDirty !== false ||
        !atom.attrs.componentName
      )
        continue;
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from === undefined || to === undefined) return null;
      const left = rawOffset(from);
      const right = rawOffset(to);
      const captured = currentText.slice(left, right);
      if (atom.attrs.sourceRaw !== captured || !respells(captured)) continue;
      if (respells(currentText.slice(last, left))) return null;
      last = right;
      if (!ordinary || (ordinary.spliceStart < right && left < ordinary.spliceEnd)) atRisk = true;
    }
  }
  if (!atRisk || respells(currentText.slice(last))) return null;

  const before = parsed(() => parseEditor(rawBody));
  if (!before) return null;
  if (canonicalWitness !== undefined && mdManager.serialize(before) !== canonicalWitness)
    return null;
  const beforeLeaf = before.content?.[edit.block]?.content?.[target.child];
  if (
    beforeLeaf?.type !== 'text' ||
    trimTrailingSpacesAndTabs(beforeLeaf.text ?? '') !== trimTrailingSpacesAndTabs(leaf.value)
  )
    return null;
  beforeLeaf.text = nextText;
  const incomingContent = stringifyIgnorePosition(incoming.content);
  const matchesIncoming = (model: JSONContent) =>
    stringifyIgnorePosition(model.content) === incomingContent;
  if (!matchesIncoming(before)) return null;

  const spliceStart = rawOffset(start + target.start);
  const spliceEnd = rawOffset(start + target.start + edit.removed);
  const body =
    currentText.slice(offset, spliceStart) + edit.inserted + currentText.slice(spliceEnd);
  if (parsedBodyOf(currentText.slice(0, offset) + body) !== body) return null;
  const after = parsed(() => parseEditor(body));
  if (!after || !matchesIncoming(after)) return null;
  return { spliceStart, spliceEnd, newSlice: edit.inserted };
}

export function computePublicationLeafSplices(
  rawBody: string,
  baselineBody: string,
  fragmentBody: string,
  mdManager: MarkdownManager,
): { readonly body: string; readonly splices: readonly MapDrivenSplice[] } | null {
  const projection = projectToLf(rawBody);
  const { source, hadBom } = splitDocumentHeadBom(projection.text);
  const current = mdManager.parseToEditorMdast(source);
  const baseline = mdManager.parseToEditorMdast(spellLineEndings(baselineBody, '\n'));
  const print = spellLineEndings(fragmentBody, '\n');
  const fragment = mdManager.parseToEditorMdast(print);
  const splices: MapDrivenSplice[] = [];
  const shell = (node: Nodes) =>
    JSON.stringify(node, (key, value) =>
      key === 'position' || key === 'data' || key === 'children' ? undefined : value,
    );
  const content = (tree: Nodes) =>
    JSON.stringify(tree, (key, value) =>
      key === 'position' || key === 'data' ? undefined : value,
    );
  const addInlineEdits = (start: number, before: string, after: string) => {
    const changes = diffChars(before, after, {
      maxEditLength: Math.ceil(1_000_000 / Math.max(1, before.length + after.length)),
    });
    if (!changes) return false;
    let offset = start + Number(hadBom);
    for (const change of changes) {
      if (change.added || change.removed) {
        splices.push({
          spliceStart: projection.toRawOffset(offset),
          spliceEnd: projection.toRawOffset(offset + (change.removed ? change.value.length : 0)),
          newSlice: change.added ? change.value : '',
        });
      }
      if (!change.added) offset += change.value.length;
    }
    return true;
  };
  const visit = (old: Nodes, live: Nodes, edited: Nodes): boolean => {
    if (old.type === 'text' && live.type === 'text' && edited.type === 'text') {
      if (edited.value === old.value || edited.value === live.value) return true;
      const start = live.position?.start.offset;
      const end = live.position?.end.offset;
      if (
        live.value !== old.value ||
        start === undefined ||
        end === undefined ||
        source.slice(start, end) !== live.value ||
        /[\r\n]/.test(live.value) ||
        /[\r\n]/.test(edited.value)
      )
        return false;
      if (!addInlineEdits(start, live.value, edited.value)) return false;
      live.value = edited.value;
      return true;
    }
    if (
      old.type === 'paragraph' &&
      live.type === 'paragraph' &&
      edited.type === 'paragraph' &&
      (old.children.length !== edited.children.length ||
        old.children.some((child, i) => child.type !== edited.children[i]?.type)) &&
      content(old) === content(live)
    ) {
      const start = live.position?.start.offset;
      const end = live.position?.end.offset;
      const from = edited.position?.start.offset;
      const to = edited.position?.end.offset;
      if (start === undefined || end === undefined || from === undefined || to === undefined)
        return false;
      const before = source.slice(start, end);
      const after = print.slice(from, to);
      if (/[\r\n]/.test(before) || /[\r\n]/.test(after) || !addInlineEdits(start, before, after))
        return false;
      live.children = edited.children;
      return true;
    }
    const oldShell = shell(old);
    if (oldShell !== shell(edited) || oldShell !== shell(live)) return false;
    if ('children' in old && 'children' in live && 'children' in edited) {
      const liveChildren: readonly Nodes[] = live.children;
      const editedChildren: readonly Nodes[] = edited.children;
      return (
        old.children.length === liveChildren.length &&
        old.children.length === editedChildren.length &&
        old.children.every((child, index) =>
          visit(child, liveChildren[index], editedChildren[index]),
        )
      );
    }
    return !('children' in old || 'children' in live || 'children' in edited);
  };

  if (!visit(baseline, current, fragment)) return null;
  const parts: string[] = [];
  let offset = 0;
  for (const splice of splices) {
    if (splice.spliceStart < offset) return null;
    parts.push(rawBody.slice(offset, splice.spliceStart), splice.newSlice);
    offset = splice.spliceEnd;
  }
  parts.push(rawBody.slice(offset));
  const body = parts.join('');
  return content(mdManager.parseToEditorMdast(spellLineEndings(body, '\n'))) === content(current)
    ? { body, splices }
    : null;
}

export interface SerializedEditorBody {
  readonly json: JSONContent;
  readonly body: string;
  readonly opts: SerializeCallOptions | undefined;
}

export function serializeEditorBody(
  mdManager: MarkdownManager,
  json: JSONContent,
  opts?: SerializeCallOptions,
): SerializedEditorBody {
  return { json, body: mdManager.serialize(json, opts), opts };
}

function reusableBodyFrom(
  serializedNewPm: SerializedEditorBody | undefined,
  newPmJson: JSONContent,
): string | undefined {
  if (serializedNewPm === undefined) return undefined;
  if (serializedNewPm.json !== newPmJson) return undefined;
  if (serializedNewPm.opts?.skipFreshnessDerive === true) return undefined;
  return serializedNewPm.body;
}

type IncrementalReparseOutcome = 'incremental' | 'rejected';

interface IncrementalReparseOptions {
  readonly accept: (splice: MapDrivenSplice) => boolean;
  readonly onOutcome?: (outcome: IncrementalReparseOutcome) => void;
}

export interface MapDrivenSpliceOptions {
  readonly editorHolds?: (body: string) => boolean;
  readonly onFallback?: (reason: 'parse-error' | 'missing-position', err?: unknown) => void;
  readonly onMemoHit?: () => void;
  readonly onMemoSkip?: (reason: MapDrivenSpliceMemoSkipReason, err?: unknown) => void;
  readonly memo?: EditorMdastMemo;
  readonly serializedNewPm?: SerializedEditorBody;
  readonly reparse?: IncrementalReparseOptions;
  readonly lineEnding?: LineEnding;
}

export interface ParsedEditorBody {
  readonly body: string;
  readonly children: readonly RootContent[];
}

export interface EditorMdastMemo {
  entry: ParsedEditorBody | null;
  serialized?: ParsedEditorBody | null;
  read?: (ParsedEditorBody & { readonly isReparsed: boolean }) | null;
  contextLayers?: ReadonlyArray<{ readonly body: string; readonly layers: ParserContextLayers }>;
}

export function createEditorMdastMemo(): EditorMdastMemo {
  return { entry: null, serialized: null };
}

interface ReparseTally {
  used: boolean;
}

export function readEditorBlocks(
  mdManager: MarkdownManager,
  body: string,
  memo: EditorMdastMemo,
): readonly RootContent[] {
  const reparsed = reparseFromMemo(mdManager, memo, body);
  const children = reparsed ?? parseDetachedEditorMdast(mdManager, body);
  memo.read = { body, children, isReparsed: reparsed !== null };
  return children;
}

function editorMdastChildren(
  mdManager: MarkdownManager,
  body: string,
  memo: EditorMdastMemo | undefined,
  onHit?: () => void,
  tally?: ReparseTally,
): readonly RootContent[] {
  if (memo?.entry?.body === body) {
    onHit?.();
    return memo.entry.children;
  }
  if (tally !== undefined && memo?.serialized?.body === body) {
    onHit?.();
    return memo.serialized.children;
  }
  if (tally !== undefined && memo?.read?.body === body) {
    const { read } = memo;
    memo.entry = read;
    memo.read = null;
    if (read.isReparsed) tally.used = true;
    return read.children;
  }
  const reparsed =
    tally !== undefined && memo !== undefined ? reparseFromMemo(mdManager, memo, body) : null;
  if (reparsed !== null && tally !== undefined) tally.used = true;
  const children = reparsed ?? parseDetachedEditorMdast(mdManager, body);
  if (memo !== undefined) memo.entry = { body, children };
  return children;
}

export function computeMapDrivenBodySplice(
  rawOldBody: string,
  newPmJson: JSONContent,
  mdManager: MarkdownManager,
  options: MapDrivenSpliceOptions = {},
): MapDrivenSplice | null {
  const { memo, reparse } = options;
  if (memo === undefined || reparse === undefined) {
    return computeRawSplice(rawOldBody, newPmJson, mdManager, options);
  }
  const tally: ReparseTally = { used: false };
  const splice = computeRawSplice(rawOldBody, newPmJson, mdManager, options, tally);
  if (!tally.used) return splice;
  if (splice !== null && reparse.accept(splice)) {
    reparse.onOutcome?.('incremental');
    return splice;
  }
  reparse.onOutcome?.('rejected');
  memo.entry = null;
  memo.serialized = null;
  memo.read = null;
  return computeRawSplice(rawOldBody, newPmJson, mdManager, options);
}

function computeRawSplice(
  rawOldBody: string,
  newPmJson: JSONContent,
  mdManager: MarkdownManager,
  options: MapDrivenSpliceOptions,
  tally?: ReparseTally,
): MapDrivenSplice | null {
  const projection = projectToLf(rawOldBody);
  const splice = computeLfBodySplice(projection.text, newPmJson, mdManager, options, tally);
  if (splice === null) return null;
  return toRawSplice(splice, projection, options.lineEnding ?? projection.lineEnding);
}

function toRawSplice(
  splice: MapDrivenSplice,
  projection: LfProjection,
  lineEnding: LineEnding,
): MapDrivenSplice {
  return {
    ...splice,
    spliceStart: projection.toRawOffset(splice.spliceStart),
    spliceEnd: projection.toRawOffset(splice.spliceEnd),
    newSlice: splice.newSlice.replaceAll('\n', lineEnding),
  };
}

function computeLfBodySplice(
  oldBody: string,
  newPmJson: JSONContent,
  mdManager: MarkdownManager,
  options: MapDrivenSpliceOptions,
  tally?: ReparseTally,
): MapDrivenSplice | null {
  const { onFallback, onMemoHit, onMemoSkip, memo, serializedNewPm } = options;
  let oldChildren: readonly RootContent[];
  let newBody: string;
  let newChildren: readonly RootContent[];
  let inLetters: ReadonlySet<RootContent> | undefined;
  const takesPageSpelling = (oldBlock: RootContent, newBlock: RootContent): boolean => {
    if (newBlock.type !== 'commentBlock') return false;
    const inFile = sliceOf(oldBody, oldBlock);
    const printed = sliceOf(newBody, newBlock);
    if (inFile === printed || normalizeBridge(inFile) === normalizeBridge(printed)) return false;
    inLetters ??= notesInLetters(newBody, newChildren, newPmJson, mdManager);
    return inLetters.has(newBlock);
  };
  const printsTheSame = (oldBlock: RootContent, newBlock: RootContent): boolean =>
    !takesPageSpelling(oldBlock, newBlock) &&
    (structurallyEqual(oldBlock, newBlock) ||
      (plainTextOf(oldBlock) === plainTextOf(newBlock) &&
        mdManager.serialize(mdManager.parse(sliceOf(oldBody, oldBlock))) ===
          mdManager.serialize(mdManager.parse(sliceOf(newBody, newBlock)))));
  try {
    oldChildren = editorMdastChildren(mdManager, oldBody, memo, onMemoHit, tally);
    newBody = spellLineEndings(
      reusableBodyFrom(serializedNewPm, newPmJson) ?? mdManager.serialize(newPmJson),
      '\n',
    );
    newChildren = editorMdastChildren(mdManager, newBody, memo, undefined, tally);
    if (options.editorHolds && /<mark\s/.test(oldBody)) {
      const oldBlocks = textBlocks(oldChildren);
      const newBlocks = textBlocks(newChildren);
      const { prefixLen, suffixLen } = unchangedEnds(oldBlocks, newBlocks, printsTheSame);
      const before = oldBlocks.slice(prefixLen, oldBlocks.length - suffixLen);
      const after = newBlocks.slice(prefixLen, newBlocks.length - suffixLen);
      const isInHighlightedText =
        after.length > 0 && before.some((block) => /<mark\s/.test(sliceOf(oldBody, block)));
      for (const boundary of isInHighlightedText ? ['text', 'mark', 'format'] : []) {
        const splice = spellingKeptSplice(
          { body: oldBody, children: inlineParts(before, boundary !== 'text') },
          { body: newBody, children: inlineParts(after, boundary !== 'text') },
          undefined,
          boundary === 'format' ? structurallyEqual : (a, b) => plainTextOf(a) === plainTextOf(b),
          options.editorHolds,
        );
        if (!splice) continue;
        if (splice.spliceStart === splice.spliceEnd && !splice.newSlice) break;
        if (boundary === 'text' && spliceHoldsTag(oldBody, splice)) continue;
        return splice;
      }
    }
  } catch (err) {
    onFallback?.('parse-error', err);
    return null;
  }
  if (memo !== undefined && options.reparse !== undefined) {
    memo.serialized = { body: newBody, children: newChildren };
  }

  if (!allBlocksCarryPositions(oldChildren) || !allBlocksCarryPositions(newChildren)) {
    onFallback?.('missing-position');
    return null;
  }

  const readsAsPage = (splice: MapDrivenSplice, sameBlock = structurallyEqual): boolean => {
    try {
      return readsAs(mdManager, spliced(oldBody, splice), newChildren, memo, tally, sameBlock);
    } catch (err) {
      onFallback?.('parse-error', err);
      return false;
    }
  };
  const walk = (keepsTaskLines: boolean) =>
    computeChildrenSplice(
      oldChildren,
      newChildren,
      {
        start: oldChildren.length > 0 ? blockStartOffset(oldChildren[0]) : 0,
        end: oldBody.length,
      },
      {
        start: newChildren.length > 0 ? blockStartOffset(newChildren[0]) : 0,
        end: newBody.length,
      },
      oldBody,
      newBody,
      keepsTaskLines,
      (oldBlock, newBlock) =>
        !takesPageSpelling(oldBlock, newBlock) && structurallyEqual(oldBlock, newBlock),
    );
  let walked: ChildrenSplice;
  try {
    walked = walk(true);
    if (walked.narrowed && walked.keepsTaskLines && !readsAsPage(walked.splice, looksEqual)) {
      walked = walk(false);
    }
  } catch (err) {
    onFallback?.('missing-position', err);
    return null;
  }

  if (walked.narrowed && walked.printedSlice !== undefined) {
    const { splice, printedSlice } = walked;
    walked = {
      narrowed: true,
      splice: readsAsPage(splice) ? splice : { ...splice, newSlice: printedSlice },
    };
  }
  if (walked.narrowed && emptiesItemUnderWords(oldBody, walked.splice)) {
    const { splice } = walked;
    const spellings = [splice, withLineAbove(oldBody, splice)];
    const read = spellings.find((spelling) => readsAsPage(spelling));
    walked = { narrowed: true, splice: read ?? splice };
  }

  if (options.editorHolds && !walked.narrowed) {
    try {
      const splice = spellingKeptSplice(
        { body: oldBody, children: oldChildren },
        { body: newBody, children: newChildren },
        walked,
        printsTheSame,
        options.editorHolds,
      );
      if (splice) walked = { narrowed: true, splice };
    } catch (err) {
      onFallback?.('parse-error', err);
    }
  }
  if (memo !== undefined) {
    try {
      memoizeSplicedBody(memo, { oldBody, oldChildren, newBody, newChildren, walked }, onMemoSkip);
    } catch (err) {
      onMemoSkip?.('compose-failed', err);
    }
  }
  return walked.splice;
}

function notesInLetters(
  body: string,
  blocks: readonly RootContent[],
  page: JSONContent,
  mdManager: MarkdownManager,
): ReadonlySet<RootContent> {
  const notes = blocks.filter(({ type }) => type === 'commentBlock');
  const shown = (page.content ?? []).filter(showsNote);
  const notShown = new Map<string, number>();
  const count = (note: string, by: number) => notShown.set(note, (notShown.get(note) ?? 0) + by);
  for (const note of notes) count(sliceOf(body, note), 1);
  for (const node of shown) {
    const print = mdManager.serialize({ type: 'doc', content: [node] });
    count(spellLineEndings(print, '\n').trimEnd(), -1);
  }
  return new Set(notes.filter((note) => (notShown.get(sliceOf(body, note)) ?? 0) > 0));
}

function showsNote({ type, content }: JSONContent): boolean {
  return (
    type === 'commentBlock' ||
    (content ?? []).some(({ marks }) => marks?.some((mark) => mark.type === 'comment'))
  );
}

function spliceHoldsTag(body: string, { spliceStart, spliceEnd }: MapDrivenSplice): boolean {
  return /<\/?[a-z]/i.test(body.slice(spliceStart, spliceEnd));
}

function spliced(body: string, { spliceStart, spliceEnd, newSlice }: MapDrivenSplice): string {
  return body.slice(0, spliceStart) + newSlice + body.slice(spliceEnd);
}

const BARE_LIST_MARKER = /^(?:> ?)*(?:[-+*]|\d{1,9}[.)])[ \t]*$/;

function emptiesItemUnderWords(
  body: string,
  { spliceStart, spliceEnd, newSlice }: MapDrivenSplice,
): boolean {
  const start = lineStartBefore(body, spliceStart);
  if (start === 0 || WHITESPACE_LINE.test(body.slice(lineStartBefore(body, start - 1), start - 1)))
    return false;
  const end = body.indexOf('\n', spliceEnd);
  const rest = body.slice(spliceEnd, end < 0 ? body.length : end);
  const [line] = `${body.slice(start, spliceStart)}${newSlice}${rest}`.split('\n', 1);
  return BARE_LIST_MARKER.test(line);
}

function withLineAbove(body: string, splice: MapDrivenSplice): MapDrivenSplice {
  const start = lineStartBefore(body, splice.spliceStart);
  const line = `${body.slice(start, splice.spliceStart)}${splice.newSlice}`;
  const quote = line.slice(0, line.search(/[^> ]/)).trimEnd();
  return { ...splice, spliceStart: start - 1, newSlice: `\n${quote}\n${line}` };
}

function readsAs(
  mdManager: MarkdownManager,
  body: string,
  expected: readonly RootContent[],
  memo: EditorMdastMemo | undefined,
  tally: ReparseTally | undefined,
  sameBlock: (read: RootContent, wanted: RootContent) => boolean,
): boolean {
  const children = editorMdastChildren(mdManager, body, memo, undefined, tally);
  return (
    children.length === expected.length &&
    children.every((block, index) => sameBlock(block, expected[index]))
  );
}

const holdsText = ({ type }: RootContent): boolean =>
  type === 'paragraph' || type === 'heading' || type === 'tableCell';

function textBlocks(nodes: readonly RootContent[]): RootContent[] {
  return nodes.flatMap((node): RootContent[] =>
    'children' in node && !holdsText(node) && node.children.every(({ position }) => position)
      ? textBlocks(node.children)
      : [node],
  );
}

function inlineParts(nodes: readonly RootContent[], keepMarks: boolean): RootContent[] {
  return nodes.flatMap((node): RootContent[] => {
    if (node.type === 'text' || node.type === 'inlineCode') return [node];
    if (!('children' in node)) return [];
    if (!node.children.every(({ position }) => position)) return [node];
    return keepMarks && holdsText(node) ? node.children : inlineParts(node.children, keepMarks);
  });
}

function plainTextOf(node: Nodes): string {
  if ('value' in node) return node.value;
  if (!('children' in node)) return '';
  let text = '';
  for (const child of node.children) text += plainTextOf(child);
  return text;
}

function sliceOf(body: string, block: RootContent): string {
  return body.slice(blockStartOffset(block), blockEndOffset(block));
}

interface UnchangedEnds {
  readonly prefixLen: number;
  readonly suffixLen: number;
}

function unchangedEnds(
  old: readonly RootContent[],
  next: readonly RootContent[],
  same: (oldNode: RootContent, newNode: RootContent) => boolean,
): UnchangedEnds {
  let prefixLen = 0;
  while (
    prefixLen < old.length &&
    prefixLen < next.length &&
    same(old[prefixLen], next[prefixLen])
  ) {
    prefixLen++;
  }
  let suffixLen = 0;
  while (
    suffixLen < old.length - prefixLen &&
    suffixLen < next.length - prefixLen &&
    same(old[old.length - 1 - suffixLen], next[next.length - 1 - suffixLen])
  ) {
    suffixLen++;
  }
  return { prefixLen, suffixLen };
}

function spellingKeptSplice(
  old: ParsedEditorBody,
  next: ParsedEditorBody,
  walked: UnchangedEnds | undefined,
  sameBlock: (oldBlock: RootContent, newBlock: RootContent) => boolean,
  editorHolds: (body: string) => boolean,
): MapDrivenSplice | null {
  const { prefixLen, suffixLen } = unchangedEnds(old.children, next.children, sameBlock);
  if (walked && prefixLen === walked.prefixLen && suffixLen === walked.suffixLen) return null;
  const oldEnd = old.children.length - suffixLen;
  const newEnd = next.children.length - suffixLen;
  const blockBounded = prefixLen < oldEnd && prefixLen < newEnd;
  const oldRegion = changedRegion(old.children, prefixLen, oldEnd, blockBounded);
  const newRegion = changedRegion(next.children, prefixLen, newEnd, blockBounded);
  if (oldRegion === null || newRegion === null) return null;
  const newSlice = next.body.slice(newRegion.start, newRegion.end);
  if (!editorHolds(old.body.slice(0, oldRegion.start) + newSlice + old.body.slice(oldRegion.end))) {
    return null;
  }
  return {
    spliceStart: oldRegion.start,
    spliceEnd: oldRegion.end,
    newSlice: copyDetachedFromSource(newSlice),
    keepsOtherBlockSpelling: true,
  };
}

function changedRegion(
  children: readonly RootContent[],
  from: number,
  to: number,
  blockBounded: boolean,
): ByteRegion | null {
  if (blockBounded) {
    return { start: blockStartOffset(children[from]), end: blockEndOffset(children[to - 1]) };
  }
  if (from > 0) {
    const start = blockEndOffset(children[from - 1]);
    return { start, end: to > from ? blockEndOffset(children[to - 1]) : start };
  }
  if (to < children.length) {
    return { start: blockStartOffset(children[0]), end: blockStartOffset(children[to]) };
  }
  return null;
}

interface ByteRegion {
  readonly start: number;
  readonly end: number;
}

type ChildrenSplice =
  | {
      readonly narrowed: true;
      readonly splice: MapDrivenSplice;
      readonly printedSlice?: string;
      readonly keepsTaskLines?: true;
    }
  | {
      readonly narrowed: false;
      readonly splice: MapDrivenSplice;
      readonly prefixLen: number;
      readonly suffixLen: number;
      readonly newSliceStart: number;
    };

const NARROWABLE_CONTAINER_TYPES = new Set(['blockquote', 'list', 'listItem']);

function computeChildrenSplice(
  oldChildren: readonly RootContent[],
  newChildren: readonly RootContent[],
  oldRegion: ByteRegion,
  newRegion: ByteRegion,
  oldBody: string,
  newBody: string,
  keepsTaskLines: boolean,
  sameBlock: (oldBlock: RootContent, newBlock: RootContent) => boolean,
  isAtLeftEdge?: boolean,
): ChildrenSplice {
  const { prefixLen, suffixLen } = unchangedEnds(oldChildren, newChildren, sameBlock);

  if (
    oldChildren.length - prefixLen - suffixLen === 1 &&
    newChildren.length - prefixLen - suffixLen === 1
  ) {
    const oldChanged = oldChildren[prefixLen];
    const newChanged = newChildren[prefixLen];
    const narrowed = tryNarrowIntoContainer(
      oldChanged,
      newChanged,
      oldBody,
      newBody,
      keepsTaskLines,
      isAtLeftEdge ?? standsAtLeftEdge(oldChanged, oldBody),
    );
    if (narrowed) return narrowed;
  }

  const spliceStart = prefixLen > 0 ? blockEndOffset(oldChildren[prefixLen - 1]) : oldRegion.start;
  const spliceEnd =
    suffixLen > 0 ? blockStartOffset(oldChildren[oldChildren.length - suffixLen]) : oldRegion.end;

  const newSliceStart =
    prefixLen > 0 ? blockEndOffset(newChildren[prefixLen - 1]) : newRegion.start;
  const newSliceEnd =
    suffixLen > 0 ? blockStartOffset(newChildren[newChildren.length - suffixLen]) : newRegion.end;

  return {
    splice: {
      spliceStart,
      spliceEnd,
      newSlice: copyDetachedFromSource(newBody.slice(newSliceStart, newSliceEnd)),
    },
    prefixLen,
    suffixLen,
    newSliceStart,
    narrowed: false,
  };
}

function standsAtLeftEdge(block: RootContent, body: string): boolean {
  const start = blockStartOffset(block);
  return !/[ \t]/.test(body.slice(lineStartBefore(body, start), start));
}

const TICKED_LINE = /^([ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)+\[)([ xX])(\].*)$/s;

function isTaskCallout(node: RootContent): boolean {
  return (
    node.type === 'mdxJsxFlowElement' &&
    node.name === 'GFMCallout' &&
    node.position?.start.column === 1 &&
    node.children.some(
      (child) =>
        child.type === 'list' && child.children.some((item) => typeof item.checked === 'boolean'),
    )
  );
}

function opensWithEmptyLineAndBlock([label, block]: readonly RootContent[]): boolean {
  return (
    label.type === 'paragraph' &&
    label.children.length === 0 &&
    block !== undefined &&
    block.type !== 'list'
  );
}

function tryNarrowIntoContainer(
  oldNode: RootContent,
  newNode: RootContent,
  oldBody: string,
  newBody: string,
  keepsTaskLines: boolean,
  isAtLeftEdge: boolean,
): Extract<ChildrenSplice, { narrowed: true }> | null {
  const callout = keepsTaskLines && isTaskCallout(oldNode);
  if (oldNode.type !== newNode.type || !(callout || NARROWABLE_CONTAINER_TYPES.has(oldNode.type)))
    return null;
  if (!('children' in oldNode) || !('children' in newNode)) return null;
  const oldKids = oldNode.children as readonly RootContent[];
  const newKids = newNode.children as readonly RootContent[];
  if (oldKids.length === 0 || newKids.length === 0) return null;
  if (!allBlocksCarryPositions(oldKids) || !allBlocksCarryPositions(newKids)) return null;
  if (
    keepsTaskLines &&
    oldNode.type === 'listItem' &&
    newNode.type === 'listItem' &&
    typeof oldNode.checked === 'boolean' &&
    typeof newNode.checked === 'boolean' &&
    oldKids[0].type === 'paragraph' &&
    newKids[0].type === 'paragraph' &&
    oldKids.length === newKids.length
  ) {
    const spliceStart = blockStartOffset(oldNode);
    const before = sliceOf(oldBody, oldNode);
    const after = sliceOf(newBody, newNode);
    if (oldNode.checked !== newNode.checked && EMPTY_TASK_LINE.test(before)) {
      const lines = before.split('\n');
      const printed = after.split('\n');
      if (lines.length === printed.length) {
        const hasNewWords = !structurallyEqual(oldKids[0], newKids[0]);
        for (const [i, line] of lines.entries()) {
          const was = TICKED_LINE.exec(line);
          const now = TICKED_LINE.exec(printed[i]);
          if (!was || !now || was[2] === now[2]) continue;
          let words = was[3];
          if (i === 0 && hasNewWords) words = now[3];
          else if (words === '] &#x20;' && now[3] !== words) words = '] ';
          lines[i] = was[1] + now[2] + words;
        }
        const splice = {
          spliceStart,
          spliceEnd: blockEndOffset(oldNode),
          newSlice: copyDetachedFromSource(lines.join('\n')),
        };
        return { narrowed: true, splice, keepsTaskLines };
      }
    }
    if (
      oldKids[1]?.type === 'list' &&
      (EMPTY_TASK_LINE.test(before) || (!newNode.spread && newKids[0].children.length === 0)) &&
      oldKids.slice(1).every((child, i) => structurallyEqual(child, newKids[i + 1]))
    ) {
      const head = newBody.slice(blockStartOffset(newNode), blockEndOffset(newKids[0]));
      const newSlice = newKids[0].children.length === 0 ? `${head.trimEnd()} ` : head;
      return {
        narrowed: true,
        splice: {
          spliceStart,
          spliceEnd: blockEndOffset(oldKids[0]),
          newSlice: copyDetachedFromSource(newSlice),
        },
        keepsTaskLines,
      };
    }
  }
  if (
    newNode.type === 'listItem' &&
    typeof newNode.checked === 'boolean' &&
    opensWithEmptyLineAndBlock(newKids) &&
    !opensWithEmptyLineAndBlock(oldKids) &&
    structurallyEqual(oldKids[0], newKids[0])
  ) {
    return null;
  }
  const shell = (node: RootContent) =>
    stringifyIgnorePosition({
      ...node,
      ...(callout && { data: { ...node.data, sourceRaw: undefined } }),
      children: [],
    });
  if (shell(oldNode) !== shell(newNode)) return null;
  if (isAtLeftEdge && hasOnlySublists(newNode) && !hasOnlySublists(oldNode)) return null;
  const result = computeChildrenSplice(
    oldKids,
    newKids,
    { start: blockStartOffset(oldNode), end: blockEndOffset(oldNode) },
    { start: blockStartOffset(newNode), end: blockEndOffset(newNode) },
    oldBody,
    newBody,
    keepsTaskLines,
    structurallyEqual,
    isAtLeftEdge,
  );
  if (result.narrowed) return callout ? { ...result, keepsTaskLines: true } : result;
  if (callout) return null;
  const { splice } = result;
  if (oldNode.type === 'blockquote' || !isAtLeftEdge) return { narrowed: true, splice };
  const keptBelow = oldKids[oldKids.length - result.suffixLen];
  const newSlice = listSliceIndentedAsInFile(result, oldNode, newNode, oldBody, newBody, keptBelow);
  return newSlice === splice.newSlice
    ? { narrowed: true, splice }
    : { narrowed: true, splice: { ...splice, newSlice }, printedSlice: splice.newSlice };
}

function listSliceIndentedAsInFile(
  { splice, newSliceStart }: Extract<ChildrenSplice, { narrowed: false }>,
  oldNode: RootContent,
  newNode: RootContent,
  oldBody: string,
  newBody: string,
  keptBelow: RootContent | undefined,
): string {
  const printed = { start: newSliceStart, end: newSliceStart + splice.newSlice.length };
  const indents = listIndents(oldNode, oldBody, splice);
  const oldStart = blockStartOffset(oldNode);
  const keepsItsMarker = oldNode.type === 'listItem' && oldStart < splice.spliceStart;
  const keptTextColumn = keepsItsMarker
    ? listItemTextColumn(indents[0] ?? '', oldBody.slice(oldStart, blockEndOffset(oldNode)))
    : undefined;
  const indented = withListIndents(newNode, newBody, printed, indents, keptTextColumn);
  if (keptBelow === undefined) return copyDetachedFromSource(indented);
  const nextIndent = indentOfKeptBlock(oldBody, keptBelow);
  const lastLine = lineStartBefore(indented, indented.length);
  const nextStartsItsLine = lastLine > 0 && WHITESPACE_LINE.test(indented.slice(lastLine));
  return copyDetachedFromSource(
    nextStartsItsLine && nextIndent !== undefined
      ? indented.slice(0, lastLine) + nextIndent
      : indented,
  );
}

function indentOfKeptBlock(body: string, block: RootContent): string | undefined {
  const start = blockStartOffset(block);
  const startsItsLine = WHITESPACE_LINE.test(body.slice(lineStartBefore(body, start), start));
  return startsItsLine || block.type === 'list' || block.type === 'listItem'
    ? indentUpTo(body, start)
    : undefined;
}

function hasOnlySublists(node: RootContent): boolean {
  if (node.type !== 'listItem') return false;
  const [first, second] = node.children;
  if (first?.type !== 'paragraph') return first?.type === 'list';
  return first.children.length === 0 && second?.type === 'list';
}

function listIndents(
  root: RootContent,
  body: string,
  replaced: MapDrivenSplice,
): (string | undefined)[] {
  const { spliceStart, spliceEnd } = replaced;
  const indents: (string | undefined)[] = [];
  function read(node: RootContent, depth: number, neighbors: boolean): void {
    if (node.type !== 'list' && node.type !== 'listItem') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined || start > spliceEnd || end < spliceStart) return;
    if (node.type === 'list') {
      for (const item of node.children) read(item, depth, neighbors);
      return;
    }
    const isReplaced = start >= spliceStart && start < spliceEnd;
    if (isReplaced || neighbors) indents[depth] ??= indentUpTo(body, start);
    for (const child of node.children) read(child, depth + 1, neighbors);
  }
  read(root, 0, false);
  read(root, 0, true);
  return indents;
}

const ONLY_LIST_MARKERS = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*$/;

function indentUpTo(body: string, start: number): string | undefined {
  const before = body.slice(lineStartBefore(body, start), start);
  return ONLY_LIST_MARKERS.test(before) ? before.replace(/[^\t]/g, ' ') : undefined;
}

interface ParentItem {
  readonly indent: string;
  readonly printedIndent: string;
  readonly textColumn: number;
}

const LIST_ITEM_START = /^((?:[-+*]|\d{1,9}[.)]))([ \t]*)/;

function withListIndents(
  root: RootContent,
  body: string,
  { start: sliceStart, end: sliceEnd }: ByteRegion,
  indentsInFile: readonly (string | undefined)[],
  keptTextColumn: number | undefined,
): string {
  const parts: string[] = [];
  let cursor = sliceStart;
  function write(
    node: RootContent,
    depth: number,
    parent?: ParentItem,
    indentBelowNoWords?: string,
  ): void {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined || start > sliceEnd || end < sliceStart) return;
    const line = lineStartBefore(body, start);
    if (node.type === 'list') {
      for (const item of node.children) write(item, depth, parent, indentBelowNoWords);
      return;
    }
    if (node.type !== 'listItem') {
      const from = Math.max(line - 1, cursor);
      const to = Math.min(end, sliceEnd);
      if (parent === undefined || from >= to) return;
      const printedLine = new RegExp(`\\n${parent.printedIndent}(?=[^\\n])`, 'g');
      parts.push(
        body.slice(cursor, from),
        body.slice(from, to).replace(printedLine, `\n${parent.indent}`),
      );
      cursor = to;
      return;
    }
    const printed = body.slice(line, start);
    const indent =
      indentBelowNoWords ??
      (parent ? indentBelow(parent, indentsInFile[depth], printed.length) : indentsInFile[depth]);
    if (indent !== undefined && start > cursor && WHITESPACE_LINE.test(printed)) {
      parts.push(body.slice(cursor, line), indent);
      cursor = start;
    }
    const below =
      indent === undefined
        ? undefined
        : {
            indent,
            printedIndent: ' '.repeat(printed.length),
            textColumn:
              (node === root ? keptTextColumn : undefined) ??
              listItemTextColumn(indent, body.slice(start, end)),
          };
    const sublistIndent = below && hasOnlySublists(node) ? indentToTextOf(below) : undefined;
    for (const child of node.children) write(child, depth + 1, below, sublistIndent);
  }
  write(root, 0);
  return parts.join('') + body.slice(cursor, sliceEnd);
}

function listItemTextColumn(indent: string, item: string): number {
  const [, marker = '', gap = ''] = LIST_ITEM_START.exec(item) ?? [];
  return columnAfter(indent + marker + (gap || ' '));
}

function indentToTextOf({ indent, textColumn }: ParentItem): string {
  return indent + ' '.repeat(textColumn - columnAfter(indent));
}

function indentBelow(
  parent: ParentItem,
  inFile: string | undefined,
  printedColumn: number,
): string {
  const holdsItem = (indent: string): boolean => {
    const column = columnAfter(indent);
    return column >= parent.textColumn && column <= parent.textColumn + 3;
  };
  if (inFile !== undefined && holdsItem(inFile)) return inFile;
  const tabbed = `${parent.indent}\t`;
  return parent.indent.endsWith('\t') && holdsItem(tabbed)
    ? tabbed
    : parent.indent + ' '.repeat(printedColumn - parent.printedIndent.length);
}

function columnAfter(text: string): number {
  let column = 0;
  for (const char of text) column += char === '\t' ? 4 - (column % 4) : 1;
  return column;
}

interface SplicedBodyInputs {
  readonly oldBody: string;
  readonly oldChildren: readonly RootContent[];
  readonly newBody: string;
  readonly newChildren: readonly RootContent[];
  readonly walked: ChildrenSplice;
}

function memoizeSplicedBody(
  memo: EditorMdastMemo,
  inputs: SplicedBodyInputs,
  onSkip: ((reason: MapDrivenSpliceMemoSkipReason, err?: unknown) => void) | undefined,
): void {
  const { oldBody, oldChildren, newBody, newChildren, walked } = inputs;
  if (walked.narrowed) {
    onSkip?.('narrowed');
    return;
  }
  if (oldChildren.length === 0 || newChildren.length === 0) {
    onSkip?.('empty-children');
    return;
  }

  const { splice, prefixLen, suffixLen, newSliceStart } = walked;
  const applied =
    oldBody.slice(0, splice.spliceStart) + splice.newSlice + oldBody.slice(splice.spliceEnd);
  if (applied === newBody) {
    onSkip?.('entry-already-current');
    return;
  }

  const mid = cloneShifted(
    newChildren.slice(prefixLen, newChildren.length - suffixLen),
    splice.spliceStart - newSliceStart,
    countNewlines(oldBody, 0, splice.spliceStart) - countNewlines(newBody, 0, newSliceStart),
  );
  if (mid === null) {
    onSkip?.('position-not-numeric');
    return;
  }

  const tail = cloneShifted(
    oldChildren.slice(oldChildren.length - suffixLen),
    applied.length - oldBody.length,
    countNewlines(splice.newSlice, 0, splice.newSlice.length) -
      countNewlines(oldBody, splice.spliceStart, splice.spliceEnd),
  );
  if (tail === null) {
    onSkip?.('position-not-numeric');
    return;
  }

  const composed = [...oldChildren.slice(0, prefixLen), ...mid, ...tail];
  const share =
    memo.serialized?.children === newChildren && isDeepStrictEqual(composed, newChildren);
  memo.entry = { body: applied, children: share ? newChildren : composed };
}

const shiftedOrigins = new WeakMap<RootContent, symbol>();

export function shiftedOrigin(source: RootContent): symbol {
  const existing = shiftedOrigins.get(source);
  if (existing !== undefined) return existing;
  const origin = Symbol();
  shiftedOrigins.set(source, origin);
  return origin;
}

const UNSHIFTABLE = Symbol('unshiftable');

function copyShifted(value: unknown, byteDelta: number, lineDelta: number): unknown {
  if (Array.isArray(value)) {
    const copy: unknown[] = new Array(value.length);
    for (let index = 0; index < value.length; index++) {
      const entry = copyShifted(value[index], byteDelta, lineDelta);
      if (entry === UNSHIFTABLE) return UNSHIFTABLE;
      copy[index] = entry;
    }
    return copy;
  }
  if (typeof value === 'function' || typeof value === 'symbol') return structuredClone(value);
  if (value === null || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return structuredClone(value);
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const copied =
      key === 'position'
        ? shiftedPosition(entry, byteDelta, lineDelta)
        : copyShifted(entry, byteDelta, lineDelta);
    if (copied === UNSHIFTABLE) return UNSHIFTABLE;
    copy[key] = copied;
  }
  return copy;
}

function shiftedPosition(position: unknown, byteDelta: number, lineDelta: number): unknown {
  if (position === null || typeof position !== 'object') return position;
  const copy: Record<string, unknown> = { ...position };
  for (const edge of ['start', 'end'] as const) {
    const point = copy[edge] as { offset?: unknown; line?: unknown } | undefined;
    if (point === undefined) continue;
    if (typeof point.offset !== 'number' || typeof point.line !== 'number') return UNSHIFTABLE;
    copy[edge] = { ...point, offset: point.offset + byteDelta, line: point.line + lineDelta };
  }
  return copy;
}

function keepOrigin(copy: RootContent, source: RootContent): void {
  shiftedOrigins.set(copy, shiftedOrigin(source));
  for (const [index, row] of rowsIn(copy).entries()) {
    const sourceRow = rowsIn(source)[index];
    if (sourceRow !== undefined) shiftedOrigins.set(row, shiftedOrigin(sourceRow));
  }
}

function cloneShifted(
  nodes: readonly RootContent[],
  byteDelta: number,
  lineDelta: number,
): RootContent[] | null {
  const cloned = copyShifted(nodes, byteDelta, lineDelta);
  if (cloned === UNSHIFTABLE) return null;
  const shifted = cloned as RootContent[];
  shifted.forEach((node, index) => {
    const source = nodes[index];
    if (source !== undefined) keepOrigin(node, source);
  });
  return shifted;
}

const DOCUMENT_SCOPED_SYNTAX = /\]:/;

const PAIRED_SYNTAX = /%%|-->|[{}]|<(?=[A-Za-z!/?>]|$)/;

const LINE_BREAK_TAG = /<br ?\/?>/gi;

function holdsPairedSyntax(text: string): boolean {
  return PAIRED_SYNTAX.test(text.replace(LINE_BREAK_TAG, ''));
}

const PROTECTED_SYNTAX = /[<{}]/;

type ContextLayersOf = (text: string) => ParserContextLayers;

interface ReparseWindow {
  readonly start: number;
  readonly end: number;
  readonly previousEnd: number;
  readonly pieces: readonly WindowPiece[];
}

interface WindowPiece {
  readonly start: number;
  readonly end: number;
}

interface RowCut {
  readonly rows: readonly RootContent[];
  readonly rowAbove: number;
  readonly from: number;
  readonly to: number;
  readonly isBelowEdit: boolean;
}

const MIN_CUT_ROWS = 4;
const MOST_CUTS = 100;

const ROW_WITH_OUTER_PIPES = /^ {0,3}\|.*(?:^|[^\\])(?:\\\\)*\|[ \t]*$/;

export function rowsIn(block: RootContent): readonly RootContent[] {
  return block.type === 'list' || block.type === 'table' ? block.children : [];
}

function cuttableRows(block: RootContent, text: string): readonly RootContent[] {
  const rows = rowsIn(block);
  if (rows.length < MIN_CUT_ROWS || !allNodesCarryPositions(rows)) return [];
  const source = sliceOf(text, block);
  if (holdsPairedSyntax(source)) return [];
  if (block.type === 'table' && !source.split('\n').every((row) => ROW_WITH_OUTER_PIPES.test(row)))
    return [];
  return rows;
}

function rowCuts(
  block: RootContent,
  text: string,
  { prefix, changedEnd, byteDelta }: { prefix: number; changedEnd: number; byteDelta: number },
): RowCut[] {
  const rows = cuttableRows(block, text);
  const firstBelow = rows.findIndex((row) => blockStartOffset(row) > changedEnd);
  const firstTouched = rows.findIndex((row) => blockEndOffset(row) >= prefix);
  const lastAbove = (firstTouched === -1 ? rows.length : firstTouched) - 1;
  const cut = (above: number, below: number, isBelowEdit: boolean): RowCut[] => {
    if (above < 0 || below - above <= MIN_CUT_ROWS) return [];
    const delta = isBelowEdit ? byteDelta : 0;
    return [
      {
        rows: rows.slice(above + 1, below),
        rowAbove: blockStartOffset(rows[above]) + delta,
        from: lineStartBefore(text, blockStartOffset(rows[above + 1])) + delta,
        to: lineStartBefore(text, blockStartOffset(rows[below])) + delta,
        isBelowEdit,
      },
    ];
  };
  return [...cut(0, lastAbove, false), ...cut(firstBelow, rows.length - 1, true)];
}

function piecesBetween(start: number, end: number, cuts: readonly RowCut[]): WindowPiece[] {
  const pieces: WindowPiece[] = [];
  let from = start;
  for (const cut of cuts) {
    pieces.push({ start: from, end: cut.from });
    from = cut.to;
  }
  pieces.push({ start: from, end });
  return pieces;
}

function withCutRows(
  blocks: readonly RootContent[],
  cut: RowCut,
  body: string,
  byteDelta: number,
  lineDelta: number,
): RootContent[] | null {
  const rows = cut.isBelowEdit ? cloneShifted(cut.rows, byteDelta, lineDelta) : cut.rows;
  if (rows === null) return null;
  for (const [index, block] of blocks.entries()) {
    if (block.type !== 'list' && block.type !== 'table') continue;
    const kept: readonly RootContent[] = block.children;
    const above = kept.findIndex((row) => row.position?.start.offset === cut.rowAbove);
    const below = kept[above + 1];
    if (above === -1 || below === undefined) continue;
    if (
      blockEndOffset(kept[above]) > cut.from ||
      lineStartBefore(body, blockStartOffset(below)) !== cut.to
    )
      return null;
    const children = [...kept.slice(0, above + 1), ...rows, ...kept.slice(above + 1)];
    const whole = { ...block, children } as RootContent;
    if (whole.type === 'list' && !whole.spread)
      whole.spread = hasBlankLineBetween(rows, below, body);
    return blocks.with(index, whole);
  }
  return null;
}

function hasBlankLineBetween(
  rows: readonly RootContent[],
  below: RootContent,
  body: string,
): boolean {
  return rows.some((row, index) => {
    const next = rows[index + 1] ?? below;
    return /\n[ \t]*\n/.test(body.slice(blockEndOffset(row), blockStartOffset(next)));
  });
}

function contextLayerAgreesOutsideWindow(
  previous: { readonly text: string; readonly layer: string },
  current: { readonly text: string; readonly layer: string },
  windowLayer: string,
  window: ReparseWindow,
): boolean {
  return (
    previous.layer.length === previous.text.length &&
    current.layer.length === current.text.length &&
    previous.layer.slice(0, window.start) === current.layer.slice(0, window.start) &&
    previous.layer.slice(window.previousEnd) === current.layer.slice(window.end) &&
    windowLayer === window.pieces.map(({ start, end }) => current.layer.slice(start, end)).join('')
  );
}

function parserContextAgreesOutsideWindow(
  mdManager: MarkdownManager,
  layersOf: ContextLayersOf,
  previous: string,
  body: string,
  window: ReparseWindow,
): boolean {
  const [previousTokens, previousMask] = layersOf(previous);
  const [tokens, mask] = layersOf(body);
  const [windowTokens, windowMask] = mdManager.parserContextLayers(
    window.pieces.map(({ start, end }) => body.slice(start, end)).join(''),
  );
  return (
    contextLayerAgreesOutsideWindow(
      { text: previous, layer: previousTokens },
      { text: body, layer: tokens },
      windowTokens,
      window,
    ) &&
    contextLayerAgreesOutsideWindow(
      { text: previous, layer: previousMask },
      { text: body, layer: mask },
      windowMask,
      window,
    )
  );
}

function commonEdges(a: string, b: string): { readonly prefix: number; readonly suffix: number } {
  const limit = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < limit && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  ) {
    suffix++;
  }
  return { prefix, suffix };
}

function memoizedContextLayers(
  mdManager: MarkdownManager,
  memo: EditorMdastMemo,
  text: string,
): ParserContextLayers {
  const cached = memo.contextLayers?.find((entry) => entry.body === text);
  if (cached !== undefined) return cached.layers;
  const layers = mdManager.parserContextLayers(text);
  memo.contextLayers = [{ body: text, layers }, ...(memo.contextLayers ?? [])].slice(0, 2);
  return layers;
}

function reparseFromMemo(
  mdManager: MarkdownManager,
  memo: EditorMdastMemo,
  body: string,
): readonly RootContent[] | null {
  let best: { base: ParsedEditorBody; prefix: number; suffix: number } | null = null;
  for (const base of [memo.serialized, memo.entry, memo.read]) {
    if (!base || base.body === best?.base.body) continue;
    const edges = commonEdges(base.body, body);
    if (best === null || edges.prefix + edges.suffix > best.prefix + best.suffix) {
      best = { base, ...edges };
    }
  }
  if (best === null) return null;
  try {
    return reparseEditorMdast(mdManager, best.base, body, best, (text) =>
      memoizedContextLayers(mdManager, memo, text),
    );
  } catch {
    return null;
  }
}

function isBlankRunParagraph(node: RootContent): boolean {
  return (
    node.type === 'paragraph' &&
    node.children.length === 0 &&
    node.position?.start.offset === node.position?.end.offset
  );
}

function lineStartBefore(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

const WHITESPACE_LINE = /^[ \t]*$/;

function followsBlankLine(text: string, node: RootContent | undefined, shift = 0): boolean {
  if (node === undefined) return true;
  const lineStart = lineStartBefore(text, blockStartOffset(node) + shift);
  if (lineStart === 0) return true;
  return WHITESPACE_LINE.test(text.slice(lineStartBefore(text, lineStart - 1), lineStart - 1));
}

function precedesBlankLine(text: string, node: RootContent | undefined): boolean {
  if (node === undefined) return true;
  const lineEnd = text.indexOf('\n', blockEndOffset(node));
  if (lineEnd === -1) return true;
  if (!WHITESPACE_LINE.test(text.slice(blockEndOffset(node), lineEnd))) return false;
  const nextEnd = text.indexOf('\n', lineEnd + 1);
  return WHITESPACE_LINE.test(text.slice(lineEnd + 1, nextEnd === -1 ? text.length : nextEnd));
}

export function reparseEditorMdast(
  mdManager: MarkdownManager,
  base: ParsedEditorBody,
  body: string,
  edges: { readonly prefix: number; readonly suffix: number } = commonEdges(base.body, body),
  layersOf: ContextLayersOf = (text) => mdManager.parserContextLayers(text),
): readonly RootContent[] | null {
  const previous = base.body;
  const children = base.children;
  if (children.length === 0 || !allNodesCarryPositions(children)) return null;
  if (splitDocumentHeadBom(previous).hadBom || splitDocumentHeadBom(body).hadBom) return null;
  if (DOCUMENT_SCOPED_SYNTAX.test(previous) || DOCUMENT_SCOPED_SYNTAX.test(body)) return null;
  const { prefix, suffix } = edges;
  const changedEnd = previous.length - suffix;
  const byteDelta = body.length - previous.length;

  const blocks: number[] = [];
  children.forEach((node, index) => {
    if (!isBlankRunParagraph(node)) blocks.push(index);
  });
  const blockAt = (slot: number): RootContent | undefined => {
    const index = blocks[slot];
    return index === undefined ? undefined : children[index];
  };
  let leadSlot = -1;
  let anchorSlot = blocks.length;
  for (let slot = 0; slot < blocks.length; slot++) {
    const node = blockAt(slot);
    if (node === undefined) return null;
    if (blockEndOffset(node) < prefix) {
      leadSlot = slot;
    } else if (blockStartOffset(node) > changedEnd) {
      anchorSlot = slot;
      break;
    }
  }
  while (leadSlot >= 0 && !followsBlankLine(previous, blockAt(leadSlot))) leadSlot--;
  while (anchorSlot < blocks.length && !precedesBlankLine(previous, blockAt(anchorSlot)))
    anchorSlot++;

  const lead = blockAt(leadSlot);
  const anchor = blockAt(anchorSlot);
  const leadIndex = blocks[leadSlot] ?? 0;
  const anchorIndex = blocks[anchorSlot] ?? children.length;
  const windowStart = lead === undefined ? 0 : lineStartBefore(previous, blockStartOffset(lead));
  const windowEnd = anchor === undefined ? body.length : blockEndOffset(anchor) + byteDelta;
  if (windowStart > prefix || windowEnd < windowStart) return null;
  const previousWindowEnd = windowEnd - byteDelta;
  const pairedFrom = lead === undefined ? windowStart : blockEndOffset(lead);
  const pairedTo = anchor === undefined ? previous.length : blockStartOffset(anchor);
  if (
    holdsPairedSyntax(previous.slice(pairedFrom, pairedTo)) ||
    holdsPairedSyntax(body.slice(pairedFrom, pairedTo + byteDelta))
  ) {
    return null;
  }
  const isPaired = (node: RootContent | undefined, from: number): boolean =>
    node !== undefined && PAIRED_SYNTAX.test(previous.slice(from, blockEndOffset(node)));
  const leadIsPaired = isPaired(lead, windowStart);
  if (
    (leadIsPaired && precedesBlankLine(previous, lead) !== precedesBlankLine(body, lead)) ||
    (isPaired(anchor, pairedTo) &&
      followsBlankLine(previous, anchor) !== followsBlankLine(body, anchor, byteDelta))
  ) {
    return null;
  }
  const possibleCuts = children
    .slice(lead === undefined ? 0 : leadIndex, anchorIndex + 1)
    .flatMap((block) => rowCuts(block, previous, { prefix, changedEnd, byteDelta }));
  const cuts = possibleCuts.length > MOST_CUTS ? [] : possibleCuts;
  const pieces = piecesBetween(windowStart, windowEnd, cuts);
  if (
    (PROTECTED_SYNTAX.test(previous) || PROTECTED_SYNTAX.test(body)) &&
    !parserContextAgreesOutsideWindow(mdManager, layersOf, previous, body, {
      start: windowStart,
      end: windowEnd,
      previousEnd: previousWindowEnd,
      pieces,
    })
  ) {
    return null;
  }

  const lineDelta =
    countNewlines(body, prefix, changedEnd + byteDelta) -
    countNewlines(previous, prefix, changedEnd);
  let parsed = parseDetachedEditorMdast(
    mdManager,
    pieces.map(({ start, end }) => body.slice(start, end)).join(''),
  );
  if (!shiftPositions(parsed, shiftsOf(pieces, body))) return null;
  if (!allNodesCarryPositions(parsed)) return null;
  for (const cut of cuts) {
    const whole = withCutRows(parsed, cut, body, byteDelta, lineDelta);
    if (whole === null) return null;
    parsed = whole;
  }
  if (lead !== undefined) {
    const reparsedLead = parsed.find((node) => !isBlankRunParagraph(node));
    if (reparsedLead === undefined || blockStartOffset(reparsedLead) !== blockStartOffset(lead)) {
      return null;
    }
    if (
      leadIsPaired &&
      (blockEndOffset(reparsedLead) !== blockEndOffset(lead) ||
        !structurallyEqual(reparsedLead, lead))
    ) {
      return null;
    }
  }

  let tail: RootContent[] = [];
  if (anchor !== undefined) {
    const reparsedAnchor = parsed.at(-1);
    if (
      reparsedAnchor === undefined ||
      blockStartOffset(reparsedAnchor) !== blockStartOffset(anchor) + byteDelta ||
      blockEndOffset(reparsedAnchor) !== blockEndOffset(anchor) + byteDelta ||
      reparsedAnchor.position?.start.line !== (anchor.position?.start.line ?? 0) + lineDelta ||
      !structurallyEqual(reparsedAnchor, anchor)
    ) {
      return null;
    }
    const shifted = cloneShifted(children.slice(anchorIndex + 1), byteDelta, lineDelta);
    if (shifted === null) return null;
    tail = shifted;
  }
  return [...children.slice(0, lead === undefined ? 0 : leadIndex), ...parsed, ...tail];
}

function parseDetachedEditorMdast(mdManager: MarkdownManager, text: string): RootContent[] {
  const children = [...mdManager.parseToEditorMdast(text).children];
  const headWidth = text.length - splitDocumentHeadBom(text).source.length;
  if (headWidth > 0) shiftPositions(children, [{ from: 0, bytes: headWidth, lines: 0 }]);
  detachStrings(children);
  return children;
}

function detachStrings(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const entry = record[key];
    if (typeof entry === 'string') {
      record[key] = copyDetachedFromSource(entry);
    } else {
      detachStrings(entry);
    }
  }
}

function allNodesCarryPositions(children: readonly RootContent[]): boolean {
  for (const child of children) {
    const start = child.position?.start;
    const end = child.position?.end;
    if (
      typeof start?.offset !== 'number' ||
      typeof end?.offset !== 'number' ||
      typeof start.line !== 'number' ||
      typeof end.line !== 'number'
    ) {
      return false;
    }
  }
  return true;
}

interface PositionShift {
  readonly from: number;
  readonly bytes: number;
  readonly lines: number;
}

function shiftsOf(pieces: readonly WindowPiece[], body: string): PositionShift[] {
  let from = 0;
  let previousEnd = 0;
  let lines = 0;
  return pieces.map(({ start, end }) => {
    lines += countNewlines(body, previousEnd, start);
    const shift = { from, bytes: start - from, lines };
    from += end - start;
    previousEnd = end;
    return shift;
  });
}

function shiftPositions(value: unknown, shifts: readonly PositionShift[]): boolean {
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!shiftPositions(entry, shifts)) return false;
    }
    return true;
  }
  if (value === null || typeof value !== 'object') return true;
  const node = value as Record<string, unknown>;
  const position = node.position as
    | { start?: { offset?: number; line?: number }; end?: { offset?: number; line?: number } }
    | undefined;
  if (position !== undefined) {
    for (const edge of ['start', 'end'] as const) {
      const point = position[edge];
      if (point === undefined) continue;
      const { offset, line } = point;
      if (typeof offset !== 'number' || typeof line !== 'number') return false;
      const reached = edge === 'start' ? offset : Math.max(0, offset - 1);
      const shift = shifts.findLast(({ from }) => from <= reached);
      if (shift === undefined) return false;
      point.offset = offset + shift.bytes;
      point.line = line + shift.lines;
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'position') continue;
    if (!shiftPositions(node[key], shifts)) return false;
  }
  return true;
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (let index = from; index < to; index++) {
    if (text.charCodeAt(index) === 10) count++;
  }
  return count;
}

function allBlocksCarryPositions(children: readonly RootContent[]): boolean {
  for (const child of children) {
    const start = child.position?.start?.offset;
    const end = child.position?.end?.offset;
    if (typeof start !== 'number' || typeof end !== 'number') return false;
  }
  return true;
}

function blockStartOffset(node: RootContent): number {
  const offset = node.position?.start?.offset;
  if (typeof offset !== 'number') {
    throw new Error('mdast node missing position.start.offset');
  }
  return offset;
}

function blockEndOffset(node: RootContent): number {
  const offset = node.position?.end?.offset;
  if (typeof offset !== 'number') {
    throw new Error('mdast node missing position.end.offset');
  }
  return offset;
}

function structurallyEqual(a: RootContent, b: RootContent): boolean {
  if (a === b) return true;
  const origin = shiftedOrigins.get(a);
  if (origin !== undefined && origin === shiftedOrigins.get(b)) return true;
  if ((a.type === 'list' && b.type === 'list') || (a.type === 'table' && b.type === 'table')) {
    const rows: readonly RootContent[] = b.children;
    return (
      a.children.length === rows.length &&
      a.children.every((row, index) => structurallyEqual(row, rows[index])) &&
      stringifyIgnorePosition({ ...a, children: [] }) ===
        stringifyIgnorePosition({ ...b, children: [] })
    );
  }
  if (stringifyIgnorePosition(a) === stringifyIgnorePosition(b)) return true;
  return isTaskCallout(a) && isTaskCallout(b) && looksEqual(a, b);
}

const LAYOUT_KEYS = new Set(['position', 'spread', 'sourceContinuationIndent']);

function looksEqual(a: RootContent, b: RootContent): boolean {
  const look = (node: RootContent) =>
    JSON.stringify(node, (key, value) => {
      if (LAYOUT_KEYS.has(key)) return undefined;
      return key === 'sourceRaw' && typeof value === 'string' ? normalizeBridge(value) : value;
    });
  return look(a) === look(b);
}

function stringifyIgnorePosition(node: unknown): string {
  return JSON.stringify(node, (key, value) => (key === 'position' ? undefined : value));
}

const isFilled = (node: { type?: string; children?: unknown[]; content?: unknown[] }) =>
  node.type !== 'paragraph' || (node.children ?? node.content ?? []).length > 0;

function matchFilledBlocks(
  blocks: readonly RootContent[],
  editorBlocks: readonly JSONContent[],
): number[] | null {
  const filled = editorBlocks.flatMap((node, index) => (isFilled(node) ? [index] : []));
  let next = 0;
  const editorBlockOf = blocks.map((node) => (isFilled(node) ? (filled[next++] ?? -1) : -1));
  return next === filled.length ? editorBlockOf : null;
}

function inlineTextLength(node: Nodes): number {
  const isPicture =
    node.type === 'wikiLinkEmbed' && IMAGE_EXTENSIONS.has(extensionOf(node.data.target));
  return isPicture || node.type === 'mdxJsxTextElement' ? 0 : plainTextOf(node).length;
}

function locateTextEdit(
  inline: readonly JSONContent[],
  edit: { child: number; start: number; inserted: string },
): { child: number; start: number; textOffset: number } | null {
  let yChild = -1;
  let cursor = 0;
  let textOffset = 0;
  for (const [child, node] of inline.entries()) {
    const joinsRun = node.type === 'text' && inline[child - 1]?.type === 'text';
    if (!joinsRun) {
      yChild += 1;
      cursor = 0;
    }
    if (node.type !== 'text') continue;
    const length = node.text?.length ?? 0;
    if (
      yChild === edit.child &&
      !node.marks?.length &&
      cursor <= edit.start &&
      edit.start + edit.inserted.length <= cursor + length
    )
      return { child, start: edit.start - cursor, textOffset };
    cursor += length;
    textOffset += length;
  }
  return null;
}
