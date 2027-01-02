import type {
  Definition,
  Image,
  InlineCode,
  Link,
  ListItem,
  Nodes,
  Parents,
  TableRow,
  Text,
} from 'mdast';
import type { MdxJsxAttribute, MdxJsxExpressionAttribute, MdxJsxFlowElement } from 'mdast-util-mdx';
import { defaultHandlers, type Handle, type Info, type State } from 'mdast-util-to-markdown';
import { toString as mdastToString } from 'mdast-util-to-string';
import { classifyCharacter } from 'micromark-util-classify-character';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import {
  formatAngleDestination,
  formatLinkUrl,
  formatRawDestination,
} from './angle-destination-escapes.ts';
import {
  addressStartsInTags,
  escapeReadableTags,
  GUARD_OPEN_BRACE,
  protectFromMdx,
  restoreFromMdxString,
  scanBraceSpans,
} from './autolink-void-html-guard.ts';
import { widenFenceLength } from './code-fence.ts';
import { containsLineBreak } from './comment-promoter.ts';
import { escapeDollarRuns } from './dollars-in-words.ts';
import { findCode, isInsideFence } from './fence-regions.ts';
import {
  type CommentBlockMdast,
  type CommentMdast,
  type EscapeProvenanceEntry,
  type NoteForm,
  noteLayoutOf,
  type RawMdxFallbackMdast,
  type UserMentionMdast,
  validateEscapeProvenance,
} from './mdast-augmentation.ts';
import { visitMdastNodes } from './mdast-visit.ts';
import { protectParserSource } from './parser-reservations.ts';
import { writeQuote } from './quote-markers.ts';
import { TO_MARKDOWN_EXT } from './remark-mdx-agnostic.ts';
import { memoizedRootHandler, writeRowOnce } from './serialize-block-memo.ts';
import { fitsSingleDollars } from './single-dollar-math-promoter.ts';
import { isValidSourceLiteralRaw } from './source-literal.ts';
import { keepingHash } from './tag-promotion.ts';
import { TYPED_WS_REF_PUA } from './typed-ws-ref-sentinel.ts';
import { isInlineWhitespaceNumericCharRef } from './whitespace-char-ref.ts';
import { escapeDecodedTableCellPipes, escapeTableCellPipes } from './wiki-escape.ts';

declare module 'mdast-util-to-markdown' {
  interface ConstructNameMap {
    mark: 'mark';
    underline: 'underline';
    htmlComment: 'htmlComment';
    strikethrough: 'strikethrough';
    okAtxHeading: 'okAtxHeading';
    okPercentNote: 'okPercentNote';
    okOneLineNote: 'okOneLineNote';
    okSetextHeading: 'okSetextHeading';
  }
  interface Options {
    asVersion?: 'earlier' | undefined;
  }
}

type MdastToMarkdownHandlerFor<N extends Nodes['type']> = (
  node: Extract<Nodes, { type: N }>,
  parent: Parents | undefined,
  state: State,
  info: Info,
) => string;

type MdastToMarkdownHandlers = {
  [K in Nodes['type']]: MdastToMarkdownHandlerFor<K>;
} & {
  mdxJsxFlowElement: (node: Nodes, parent: Parents | undefined, state: State, info: Info) => string;
};

export const inlineMathHandler = Object.assign(serializeInlineMath, { peek: () => '$' });

const deleteHandler = Object.assign(serializeDelete, { peek: () => '~' });

const upstreamMdxJsxFlowHandler: Handle = (() => {
  for (const ext of TO_MARKDOWN_EXT.extensions ?? []) {
    const handler = ext?.handlers?.mdxJsxFlowElement;
    if (typeof handler === 'function') return handler;
  }
  throw new Error(
    'mdast-util-mdx-jsx mdxJsxFlowElement to-markdown handler not found — the ' +
      'dirty MDX JSX serialize path cannot bind. Likely a breaking change in ' +
      'mdast-util-mdx-jsx (pinned in the root overrides); re-run the ' +
      'markdown-pipeline upgrade protocol (test:fidelity).',
  );
})();

const BACKTICK_FENCE_LINE_RE = /^ {0,3}(`{3,})([^`]*)$/;

function escapeUnclosedFence(paragraph: string): string {
  const lines = paragraph.split('\n');
  let opener: { line: number; length: number } | null = null;
  for (const [line, text] of lines.entries()) {
    const fence = BACKTICK_FENCE_LINE_RE.exec(text);
    if (!fence) continue;
    const [, run, info] = fence;
    if (opener === null) opener = { line, length: run.length };
    else if (run.length >= opener.length && /^[ \t]*$/.test(info)) opener = null;
  }
  if (opener === null) return paragraph;
  const { line: firstUnclosed } = opener;
  return lines
    .map((text, line) =>
      line >= firstUnclosed && BACKTICK_FENCE_LINE_RE.test(text)
        ? text.replaceAll('`', '\\`')
        : text,
    )
    .join('\n');
}

const NOTE_MARKS = { percent: ['%%', '%%'], html: ['<!--', '-->'] } as const;

function writeNote(
  state: State,
  { data }: CommentMdast | CommentBlockMdast,
  info: Pick<Info, 'before' | 'after'>,
  padOf: (form: NoteForm) => string,
  writeInside: (form: NoteForm, before: string, after: string) => string,
): string {
  const ownForm: NoteForm = data?.sourceForm ?? 'percent';
  const { stack, bulletLastUsed } = state;
  if (ownForm === 'html' && stack.includes('htmlComment')) {
    return writeInside(ownForm, info.before, info.after);
  }
  const writeAs = (form: NoteForm): string => {
    const [open, close] = NOTE_MARKS[form];
    const pad = padOf(form);
    state.bulletLastUsed = bulletLastUsed;
    const exitForm = state.enter(form === 'html' ? 'htmlComment' : 'okPercentNote');
    const inside = pad + writeInside(form, open + pad, pad + close) + pad;
    exitForm();
    return open + inside + close;
  };
  const isInNote = stack.includes('htmlComment') || stack.includes('okPercentNote');
  const own = writeAs(ownForm);
  if (isInNote || ownForm === 'html') return own;
  const isBesidePercent = /%/.test(info.before + info.after);
  return isBesidePercent || /%%|^%|%$/.test(own.slice(2, -2)) ? writeAs('html') : own;
}

function isOnlySpaces(node: Nodes): boolean {
  return node.type === 'text' && /^ +$/.test(node.value);
}

function withoutLastEmptyLines(blocks: CommentBlockMdast['children']) {
  const last = blocks.findLastIndex(
    (block) => block.type !== 'paragraph' || block.children.length > 0,
  );
  return last === -1 ? blocks : blocks.slice(0, last + 1);
}

function escapeHtmlNoteMarks(state: State, text: string): string {
  const { stack } = state;
  if (stack.includes('htmlComment')) {
    return text.replace(/<!--+|(?<!-)--+!?>/g, (mark) => mark.replace(/-(?=-)/g, '-\\'));
  }
  return stack.includes('okPercentNote') ? text.replaceAll('<!--', '<!-\\-') : text;
}

function writingSource<N>(
  write: (node: N, parent: Parents | undefined, state: State, info: Info) => string,
): typeof write {
  return (node, parent, state, info) => {
    const source = write(node, parent, state, info);
    if (!state.stack.includes('htmlComment') || source.startsWith('$$')) return source;
    const code = findCode(source);
    return source.replace(/-(?=-!?>)/g, (dash, at: number) =>
      code.some((regions) => isInsideFence(at, regions)) ? dash : '-\\',
    );
  };
}

function escapeTypedTags(state: State, text: string): string {
  const written = escapeHtmlNoteMarks(state, text);
  if (!state.stack.includes('htmlComment')) return escapeReadableTags(written);
  return written.replace(/^\\>/gm, '>');
}

type JsxFlowChild = MdxJsxFlowElement['children'][number];

function keepVerbatimChildUnindented(child: JsxFlowChild): JsxFlowChild {
  const fallback = child as unknown as RawMdxFallbackMdast;
  if (fallback.type !== 'rawMdxFallback') return child;
  return {
    type: 'mdxJsxFlowElement',
    name: null,
    attributes: [],
    children: [],
    data: { sourceRaw: fallback.value ?? '' },
  } as unknown as JsxFlowChild;
}

export const toMarkdownHandlers = {
  root: memoizedRootHandler,
  userMention: (node: UserMentionMdast) => `<@${node.userId}>`,
  paragraph(node, parent, state, info) {
    const opensTask =
      parent?.type === 'listItem' &&
      typeof parent.checked === 'boolean' &&
      parent.children[0] === node;
    const checkbox = opensTask ? '[ ] ' : '';
    const [first] = node.children;
    const spaceFollowsBox = opensTask && first?.type === 'text' && /^[ \t]/.test(first.value);
    const writeAfter = (before: string) =>
      defaultHandlers.paragraph(node, parent, state, { ...info, before });
    let text = writeAfter(spaceFollowsBox ? checkbox : info.before);
    if (spaceFollowsBox && /^[ \t]+(?:[\r\n]|$)/.test(text)) text = writeAfter(info.before);
    return escapeUnclosedFence(checkbox + text).slice(checkbox.length);
  },

  text(node, parent, state, info) {
    if (typeof node.data?.sourceRaw === 'string') {
      const { sourceRaw } = node.data;
      if (
        isValidSourceLiteralRaw(sourceRaw, node.value ?? '') &&
        !finalBackslashEscapesNext(sourceRaw, info.after)
      ) {
        return sourceRaw;
      }
    }

    const withHash = (written: string): string =>
      state.options.asVersion === 'earlier' ? written : keepingHash(written, node, parent);

    const onOneLine = writeWithoutLineBreaks(node, parent, state, info);
    if (onOneLine !== undefined) return withHash(onOneLine);

    const escapeProvenance = validateEscapeProvenance(node.data);
    if (
      escapeProvenance.kind === 'malformed' &&
      typeof process !== 'undefined' &&
      process.env?.OK_DEBUG_POSITION_SLICE === '1'
    ) {
      console.warn(
        '[escape-provenance] malformed escapedChars metadata: CommonMark-safe serialization applies',
      );
    }

    if (escapeProvenance.kind === 'valid' && escapeProvenance.data.escapedChars.length > 0) {
      const value: string = node.value ?? '';
      const escaped = escapeProvenance.data.escapedChars;
      let result = '';
      let contextBefore = info.before;
      let lastIdx = 0;
      let previousEscapedChar: string | undefined;
      const emit = (text: string): void => {
        result += text;
        contextBefore += text;
      };
      const appendPlain = (segment: string, after: string): void => {
        if (!segment) return;
        const escapedAngleEnd = previousEscapedChar === '<' ? segment.indexOf('>') : -1;
        if (escapedAngleEnd >= 0) {
          emit(
            safeText(
              state,
              segment.slice(0, escapedAngleEnd + 1),
              {
                ...info,
                before: contextBefore,
                after: segment.slice(escapedAngleEnd + 1, escapedAngleEnd + 2) || after,
              },
              true,
            ),
          );
          segment = segment.slice(escapedAngleEnd + 1);
        }
        if (segment) {
          emit(
            safeText(state, segment, {
              ...info,
              before: contextBefore,
              after,
            }),
          );
        }
      };
      for (const { offset, char } of escaped) {
        if (offset > lastIdx) {
          appendPlain(value.slice(lastIdx, offset), '\\');
        }
        contextBefore = `\\${char}`;
        result += contextBefore;
        lastIdx = offset + 1;
        previousEscapedChar = char;
      }
      if (lastIdx < value.length) {
        appendPlain(value.slice(lastIdx), info.after);
      }
      return withHash(escapeTypedTags(state, result));
    }

    return withHash(escapeTypedTags(state, safeText(state, node.value ?? '', info)));
  },

  emphasis(node, parent, state, info) {
    const marks = node.data?.sourceDelimiter ?? '*';
    return serializeFormat('emphasis', marks, node, parent, state, info);
  },

  strong(node, parent, state, info) {
    const marks = node.data?.sourceDelimiter ?? '**';
    return serializeFormat('strong', marks, node, parent, state, info);
  },

  link(node, parent, state, info) {
    if (node.data?.sourceStyle === 'autolink' && linkTextIsUrl(node)) {
      return `<${node.url}>`;
    }
    if (node.data?.sourceStyle === 'gfm-autolink') {
      if (standsInTag(node, parent)) return addressWithin(state, mdastToString(node));
      const onlyChild = node.children?.length === 1 ? node.children[0] : null;
      if (onlyChild?.type === 'text' && typeof onlyChild.value === 'string') {
        const form = gfmLiteralForm(onlyChild.value, node.url);
        if (form !== undefined) {
          const literal = addressWithin(state, onlyChild.value);
          const before = textBefore(node, parent, info);
          const behind = textBehind(literal, node, parent, state, info);
          if (!literal.endsWith('\\') && standsInBrackets(before, behind)) {
            if (readsBackAsAddress(literal, node.url, before, behind)) return literal;
          } else {
            if (bareGfmLiteralReadsBack(form, before, behind)) return literal;
            if (form === 'protocol' && readsBackAsAngleAutolink(literal)) return `<${literal}>`;
          }
        } else {
          const literal = escapeHtmlNoteMarks(state, onlyChild.value);
          const behind = textBehind(literal, node, parent, state, info);
          const read = info.after.startsWith('<') ? info.after : behind;
          if (
            state.stack.includes('htmlComment') ||
            readsBackAsAddress(literal, node.url, info.before, read)
          ) {
            return literal;
          }
        }
      }
    }
    const tracker = state.createTracker(info);
    const exit = state.enter('link');
    const subexit = state.enter('label');
    let value = tracker.move('[');
    value += tracker.move(
      state.containerPhrasing(node, {
        before: value,
        after: '](',
        ...tracker.current(),
      }),
    );
    value += tracker.move('](');
    subexit();

    value += emitDestination(state, tracker, node);

    if (node.title) {
      const marker = node.data?.sourceTitleMarker ?? 'double';
      value += tracker.move(emitLinkTitle(state, node.title, marker));
    }
    value += tracker.move(')');
    exit();
    return value;
  },

  image(node, _parent, state, info) {
    const tracker = state.createTracker(info);
    const exit = state.enter('image');
    const subexit = state.enter('label');
    let value = tracker.move('![');
    const alt = state.safe(node.alt ?? '', {
      before: value,
      after: '](',
      ...tracker.current(),
    });
    value += tracker.move(
      escapeHtmlNoteMarks(state, node.data?.dollarsPairUp ? escapeDollarRuns(alt) : alt),
    );
    value += tracker.move('](');
    subexit();

    value += emitDestination(state, tracker, node);

    if (node.title) {
      const titleExit = state.enter('titleQuote');
      value += tracker.move(' "');
      value += tracker.move(
        escapeHtmlNoteMarks(
          state,
          state.safe(node.title, { before: value, after: '"', ...tracker.current() }),
        ),
      );
      value += tracker.move('"');
      titleExit();
    }
    value += tracker.move(')');
    exit();
    return value;
  },

  footnoteReference(node, _parent, state) {
    const { stack } = state;
    state.stack = stack.filter((construct) => construct === 'tableCell');
    const exit = state.enter('reference');
    const label = state.safe(state.associationId(node), { before: '^', after: ']' });
    exit();
    state.stack = stack;
    return `[^${label}]`;
  },

  definition(node, _parent, state, info) {
    const layout = node.data?.sourceLayout ?? 'inline';
    const marker = node.data?.sourceTitleMarker ?? 'double';

    const exit = state.enter('definition');
    const tracker = state.createTracker(info);

    const labelExit = state.enter('label');
    let value = tracker.move('[');
    value += tracker.move(
      state.safe(state.associationId(node), {
        before: value,
        after: ']',
        ...tracker.current(),
      }),
    );
    value += tracker.move(']:');
    labelExit();

    const sep1 = layout === 'multiline' ? '\n  ' : ' ';
    value += tracker.move(sep1);

    const urlRaw = String(node.url ?? '');
    value += emitDestination(state, tracker, node, !urlRaw || /[\0- ]/.test(urlRaw));

    if (node.title) {
      const titleSep = layout === 'multiline' ? '\n  ' : ' ';
      value += tracker.move(emitLinkTitle(state, node.title, marker, titleSep));
    }

    exit();
    return value;
  },

  thematicBreak(node) {
    return node.data?.sourceRaw ?? '---';
  },

  break(node, _parent, state) {
    const raw = node.data?.sourceRaw;
    const lineBreak = lineBreakWithin(state);
    if (lineBreak !== ' ' && typeof raw === 'string' && raw.length > 0) return raw;
    if (lineBreak !== undefined) return lineBreak;
    if (node.data?.sourceStyle === 'backslash') return '\\\n';
    return '  \n';
  },

  code(node, parent, { stack }) {
    const value = node.value ?? '';
    const endsHtmlNote = stack.includes('htmlComment') && value.includes('-->');
    if (node.data?.sourceStyle === 'indented' && !endsHtmlNote) {
      const lines = value.split('\n');
      const indents = node.data.sourceIndents;
      if (Array.isArray(indents) && indents.length === lines.length) {
        return lines
          .map((line, i) => `${indents[i] ?? (line.length > 0 ? '    ' : '')}${line}`)
          .join('\n');
      }
      const indented = lines.map((line) => (line.length > 0 ? `    ${line}` : line)).join('\n');
      return indented;
    }
    const fenceChar = node.data?.sourceFenceChar;
    const char = fenceChar === '~' ? '~' : '`';
    const len = widenFenceLength(char, value, node.data?.sourceFenceLength ?? 3);
    const closingCaptured = node.data?.sourceClosingFenceLength;
    const closeLen =
      typeof closingCaptured === 'number' && closingCaptured > len ? closingCaptured : len;
    const indentCount = node.data?.sourceFenceIndent;
    const indent =
      typeof indentCount === 'number' && indentCount >= 1 && indentCount <= 3
        ? ' '.repeat(indentCount)
        : '';
    const infoGap = node.data?.sourceInfoPadding;
    const fence = char.repeat(len);
    const lang = escapeInfoBackslashes(node.lang ?? '');
    const infoPadding = typeof infoGap === 'number' && infoGap >= 1 ? ' '.repeat(infoGap) : '';
    const langGap = lang ? infoPadding : '';
    const meta = node.meta
      ? `${lang ? ' ' : infoPadding || ' '}${escapeInfoBackslashes(node.meta)}`
      : '';
    if (
      node.data?.sourceUnclosedFence === true &&
      parent?.type === 'root' &&
      parent.children[parent.children.length - 1] === node
    ) {
      const open = `${fence}${langGap}${lang}${meta}${value.length > 0 ? `\n${value}` : ''}`;
      if (!indent) return open;
      return open
        .split('\n')
        .map((l) => (l.length > 0 ? `${indent}${l}` : l))
        .join('\n');
    }
    const body = `${fence}${langGap}${lang}${meta}\n${value}\n${char.repeat(closeLen)}`;
    if (!indent) return body;
    return body
      .split('\n')
      .map((l) => (l.length > 0 ? `${indent}${l}` : l))
      .join('\n');
  },

  inlineCode(node, parent, state, info) {
    const onOneLine = writeWithoutLineBreaks(node, parent, state, info);
    if (onOneLine !== undefined) return onOneLine;

    let value = node.value ?? '';
    const requestedChar = node.data?.sourceFenceChar;
    const fenceChar = requestedChar === '~' ? '~' : '`';
    const requestedLen =
      typeof node.data?.sourceFenceLength === 'number' && node.data.sourceFenceLength > 0
        ? node.data.sourceFenceLength
        : 1;

    const fence = fenceChar.repeat(shortestAbsentRunLength(value, fenceChar, requestedLen));

    if (
      /[^ \r\n]/.test(value) &&
      (node.data?.sourcePadded === true ||
        (/^[ \r\n]/.test(value) && /[ \r\n]$/.test(value)) ||
        value.startsWith(fenceChar) ||
        value.endsWith(fenceChar))
    ) {
      value = ` ${value} `;
    }

    const span = `${fence}${value}${fence}`;
    return escapeCellPipes(state, span);
  },

  inlineMath: inlineMathHandler,

  delete: deleteHandler,

  heading(node, _parent, state, info) {
    const style = node.data?.sourceStyle ?? 'atx';
    const depth = node.depth;
    if (style === 'setext' && (depth === 1 || depth === 2)) {
      const setextExit = state.enter('okSetextHeading');
      const content = escapeUnclosedFence(
        state.containerPhrasing(node, { ...info, before: '\n', after: '\n' }),
      ).replace(/[\r\n]+$/, '');
      setextExit();
      const captured = node.data?.sourceUnderlineLength;
      const underlineLength =
        typeof captured === 'number' && captured >= 1 ? captured : Math.max(content.length, 3);
      const underline = (depth === 1 ? '=' : '-').repeat(underlineLength);
      return `${content}\n${underline}`;
    }
    const indentCount = node.data?.sourceLeadingIndent;
    const indent =
      typeof indentCount === 'number' && indentCount >= 1 && indentCount <= 3
        ? ' '.repeat(indentCount)
        : '';
    const interiorCount = node.data?.sourceInteriorSpacing;
    const interior =
      typeof interiorCount === 'number' && interiorCount >= 2 ? ' '.repeat(interiorCount) : ' ';
    const hashes = '#'.repeat(depth);
    const atxExit = state.enter('okAtxHeading');
    const content = state.containerPhrasing(node, {
      ...info,
      before: `${hashes} `,
      after: '\n',
    });
    atxExit();
    const trailingCount = node.data?.sourceTrailingHashes;
    if (typeof trailingCount === 'number' && trailingCount > 0) {
      const trailing = '#'.repeat(trailingCount);
      if (!content) return `${indent}${hashes} ${trailing}`;
      return `${indent}${hashes}${interior}${content} ${trailing}`;
    }
    if (!content) return `${indent}${hashes}`;
    return `${indent}${hashes}${interior}${content}`;
  },

  list(node, _parent, state, info) {
    const bullet = state.options.bullet || '-';
    const ordered = !!node.ordered;
    const savedBullet = state.bulletCurrent;
    const savedBulletLast = state.bulletLastUsed;

    if (!ordered) {
      const m = node.data?.bulletMarker;
      if (m === '-' || m === '*' || m === '+') {
        state.bulletCurrent = m;
      }
    }

    const children = node.children || [];
    const out: string[] = [];
    const delim = ordered ? (node.data?.listMarkerDelimiter ?? '.') : null;
    const counter = node.start ?? 1;
    const capturedOrdinals = children
      .map((child) => child.data?.sourceOrdinal)
      .filter((ordinal): ordinal is number => typeof ordinal === 'number' && ordinal >= 0);
    const countByPosition = capturedOrdinals.every((ordinal, i) => ordinal === counter + i);
    const repeatedOrdinal =
      capturedOrdinals.length >= 2 && capturedOrdinals.every((o) => o === capturedOrdinals[0])
        ? capturedOrdinals[0]
        : undefined;
    let previousOrdinal: number | undefined;

    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const capturedOrdinal = child.data?.sourceOrdinal;
      const ordinal =
        !countByPosition && typeof capturedOrdinal === 'number' && capturedOrdinal >= 0
          ? capturedOrdinal
          : (repeatedOrdinal ??
            (previousOrdinal === undefined ? counter + i : previousOrdinal + 1));
      previousOrdinal = ordinal;
      const baseMarker = ordered ? `${ordinal}${delim}` : (node.data?.bulletMarker ?? bullet);
      const capturedSpacing = child.data?.sourceMarkerSpacing;
      const spacing =
        typeof capturedSpacing === 'number' && capturedSpacing >= 2 && capturedSpacing <= 4
          ? capturedSpacing
          : 1;
      const markerGap = ' '.repeat(spacing);
      let marker = baseMarker;
      if (child.checked === true) {
        marker += `${markerGap}[${child.data?.sourceCheckboxChar === 'X' ? 'X' : 'x'}]`;
      } else if (child.checked === false) {
        marker += `${markerGap}[ ]`;
      }
      const capturedIndent = child.data?.sourceContinuationIndent;
      const contentCol = baseMarker.length + spacing;
      const padWidth =
        typeof capturedIndent === 'number' &&
        capturedIndent >= contentCol &&
        capturedIndent <= contentCol + 3
          ? capturedIndent
          : contentCol;
      const pad = ' '.repeat(padWidth);
      const indentLine = (line: string, blank: boolean) => (blank ? line : `${pad}${line}`);
      const firstGap = child.checked === null || child.checked === undefined ? markerGap : ' ';
      const itemChildren = child.children ?? [];
      const firstBlockIsList = itemChildren[0]?.type === 'list';
      let indented: string;
      if (firstBlockIsList) {
        const isTask = child.checked !== null && child.checked !== undefined;
        const nestedMd = state.containerFlow({ ...child, children: [itemChildren[0]] }, info);
        const trailing = itemChildren.slice(1);
        const trailingMd = trailing.length
          ? state.containerFlow({ ...child, checked: null, children: trailing }, info)
          : '';
        const lead = isTask ? pad : `${marker}${firstGap}`;
        const nestedIndented = state.indentLines(nestedMd, (l, idx, blank) =>
          idx === 0 ? `${lead}${l}` : indentLine(l, blank),
        );
        const parts: string[] = [];
        if (isTask) {
          if (child.spread || capturedIndent === undefined) parts.push(marker + firstGap, '');
          else parts.push(marker);
        }
        parts.push(nestedIndented);
        if (trailingMd) {
          const trailingIndented = state.indentLines(trailingMd, (l, _idx, blank) =>
            indentLine(l, blank),
          );
          parts.push('', trailingIndented);
        }
        indented = parts.join('\n');
      } else {
        const itemContent = writeRowOnce(node, i, info, () =>
          escapeUnmeantTaskMarker(child, state.containerFlow(child, info), state, info),
        );
        indented = state.indentLines(itemContent, (l, idx, blank) =>
          idx === 0 ? `${marker}${firstGap}${l}` : indentLine(l, blank),
        );
      }
      out.push(indented);
    }

    state.bulletCurrent = savedBullet;
    state.bulletLastUsed = savedBulletLast;

    const sep = node.spread ? '\n\n' : '\n';
    return out.join(sep);
  },

  table(node, _parent, state, info) {
    const around = ' ';
    const tableExit = state.enter('table');

    const matrix: string[][] = [];
    const paddingMatrix: Array<Array<{ left: number; right: number } | null>> = [];
    const rows = node.children ?? [];
    const writeRow = (row: TableRow) => {
      const cellNodes = row.children ?? [];
      const cells: string[] = [];
      const cellPaddings: Array<{ left: number; right: number } | null> = [];
      for (const cell of cellNodes) {
        const cellExit = state.enter('tableCell');
        const phrasingExit = state.enter('phrasing');
        const value = state.containerPhrasing(cell, {
          ...info,
          before: around,
          after: around,
        });
        phrasingExit();
        cellExit();
        const column = cell.data?.column ?? cells.length;
        cells[column] = escapeTableCellPipes(value);
        const pad = cell.data?.sourcePadding;
        cellPaddings[column] =
          pad &&
          typeof (pad as { left?: unknown }).left === 'number' &&
          typeof (pad as { right?: unknown }).right === 'number'
            ? { left: (pad as { left: number }).left, right: (pad as { right: number }).right }
            : null;
      }
      return { cells, cellPaddings };
    };
    for (const [index, row] of rows.entries()) {
      const { cells, cellPaddings } = writeRowOnce(node, index, info, () => writeRow(row));
      matrix.push(cells);
      paddingMatrix.push(cellPaddings);
    }
    tableExit();

    const alignArr = node.align ?? [];
    const dashCounts = node.data?.sourceDashCounts;
    const headerWidth = matrix[0]?.length ?? 0;
    const bodyWidth = matrix.slice(1).reduce((m, r) => Math.max(m, r.length), 0);
    const mostCellsPerRow = Math.max(headerWidth, bodyWidth, alignArr.length);

    if (mostCellsPerRow === 0) {
      console.warn(JSON.stringify({ event: 'table-serialize-dropped-empty', rows: rows.length }));
      return '';
    }

    const alignmentCells: string[] = [];
    for (let col = 0; col < mostCellsPerRow; col++) {
      const align = alignArr[col];
      let before = '';
      let after = '';
      if (align === 'center') {
        before = ':';
        after = ':';
      } else if (align === 'left') {
        before = ':';
      } else if (align === 'right') {
        after = ':';
      }
      const userDashCount = dashCounts?.[col];
      const dashCount = typeof userDashCount === 'number' && userDashCount >= 1 ? userDashCount : 1;
      alignmentCells.push(before + '-'.repeat(dashCount) + after);
    }

    const formatRow = (
      cells: string[],
      paddings: Array<{ left: number; right: number } | null>,
    ): string => {
      const out: string[] = [];
      for (let i = 0; i < mostCellsPerRow; i++) {
        const content = cells[i] ?? '';
        const pad = paddings[i] ?? { left: 1, right: 1 };
        const spaceBehind = pad.right || (finalBackslashEscapesNext(content, '|') ? 1 : 0);
        out.push(' '.repeat(pad.left) + content + ' '.repeat(spaceBehind));
      }
      const leading = outerPipesSafe && !outerPipesSafe.leading ? '' : '|';
      const trailing = outerPipesSafe && !outerPipesSafe.trailing ? '' : '|';
      return `${leading}${out.join('|')}${trailing}`;
    };

    const capturedAlignPadding = node.data?.sourceAlignmentPadding;
    const alignmentPaddings: Array<{ left: number; right: number } | null> = Array.from(
      { length: mostCellsPerRow },
      (_, col) => {
        const pad = capturedAlignPadding?.[col];
        return pad && typeof pad.left === 'number' && typeof pad.right === 'number' ? pad : null;
      },
    );

    const outerPipes = node.data?.sourceOuterPipes;
    const outerPipesSafe =
      outerPipes &&
      mostCellsPerRow >= 2 &&
      matrix.every((cells) => {
        const first = (cells[0] ?? '').trim();
        const last = (cells[mostCellsPerRow - 1] ?? '').trim();
        return (
          (outerPipes.leading || first.length > 0) &&
          (outerPipes.trailing || (last.length > 0 && !last.endsWith('\\')))
        );
      })
        ? outerPipes
        : null;

    if (matrix.length === 0) {
      return formatRow(alignmentCells, alignmentPaddings);
    }

    const lines: string[] = [];
    lines.push(formatRow(matrix[0], paddingMatrix[0] ?? []));
    lines.push(formatRow(alignmentCells, alignmentPaddings));
    for (let i = 1; i < matrix.length; i++) {
      lines.push(formatRow(matrix[i], paddingMatrix[i] ?? []));
    }
    return lines.join('\n');
  },

  mdxJsxFlowElement: writingSource((node: Nodes, parent, state, info) => {
    const mdxNode = node as unknown as MdxJsxFlowElement;
    const raw = mdxNode.data?.sourceRaw;
    if (typeof raw === 'string') return raw;

    const boundary = mdxNode.data?.htmlBoundary;
    if (boundary && typeof boundary.opener === 'string' && typeof boundary.closer === 'string') {
      const childContent = state.containerFlow(
        // biome-ignore lint/suspicious/noExplicitAny: safe cast for synthetic root
        { type: 'root', children: mdxNode.children ?? [] } as any,
        info,
      );
      return `${boundary.opener}\n\n${childContent}\n\n${boundary.closer}`;
    }

    const name = mdxNode.name ?? '';
    const attrs = serializeMdxJsxAttrs(mdxNode.attributes ?? []);

    const authoredBody = mdxNode.data?.sourceBody;
    if (authoredBody && name && !attrs.includes('\n')) {
      return `${authoredBody.leading}<${name}${attrs ? ` ${attrs}` : ''}>${authoredBody.afterOpenTag}`;
    }

    if (!mdxNode.children || mdxNode.children.length === 0) {
      if (!name) return '';
      return attrs ? `<${name} ${attrs} />` : `<${name} />`;
    }

    const delegated: MdxJsxFlowElement = {
      ...mdxNode,
      attributes: (mdxNode.attributes ?? []).map(normalizeAttrForUpstream),
      children: (mdxNode.children ?? []).map(keepVerbatimChildUnindented),
    };
    return upstreamMdxJsxFlowHandler(delegated, parent, state, info);
  }),

  mark(node, parent, state, info) {
    const { unsafe } = state;
    if (state.options.asVersion !== 'earlier' && /==\S[\s\S]*==/.test(mdastToString(node)))
      state.unsafe = [...unsafe, { character: '=', after: '=', inConstruct: 'mark' }];
    const written = node.data?.isMisread
      ? writeInTags('mark', 'mark', node as Parents, state, info)
      : serializeFormat('mark', '==', node as Parents, parent, state, info);
    state.unsafe = unsafe;
    return written;
  },

  underline(node, _parent, state, info) {
    const tag = node.data?.sourceForm ?? 'u';
    return writeInTags('underline', tag, node as Parents, state, info);
  },

  comment(node, parent, state, info) {
    return writeNote(
      state,
      node,
      info,
      (form) => (form === 'html' ? ' ' : ''),
      (form, before, close) => {
        if (node.children.every(isOnlySpaces)) return '&#x20;';
        const after = closeContent(close, node, parent, state, info);
        const writeWords = () =>
          state.containerPhrasing(node as Parents, { ...info, before, after });
        if (form === 'html') {
          const inLines = writeWords().trim();
          if (!BLANK_LINE.test(inLines)) return inLines;
        }
        const exit = state.enter('okOneLineNote');
        const onOneLine = writeWords().replace(/(?:\r\n?|\n)[\t ]*(?=[\r\n])/g, '');
        exit();
        return form === 'html' ? onOneLine.trim() : onOneLine;
      },
    );
  },

  commentBlock(node, _parent, state, info) {
    const layout = noteLayoutOf(node.data?.sourceLayout);
    const children = withoutLastEmptyLines(node.children);
    const [paragraph] = children;
    const isOnOneLine =
      layout === 'inline' && children.length === 1 && paragraph.type === 'paragraph';
    const goesOnBelow = isOnOneLine && paragraph.children.some(containsLineBreak);
    return writeNote(
      state,
      node,
      info,
      (form) => {
        const isConverted = form !== (node.data?.sourceForm ?? 'percent');
        if (!isOnOneLine) return layout === 'block' || isConverted ? '\n\n' : '\n';
        return goesOnBelow && form === 'percent' ? '\n' : ' ';
      },
      (_form, before, after) => {
        if (isOnOneLine) {
          return state.containerPhrasing(paragraph as Parents, { ...info, before, after });
        }
        // biome-ignore lint/suspicious/noExplicitAny: containerFlow's FlowParents type narrows to a closed set; commentBlock is a custom block-level promoted type that holds flow children, but its augmented mdast type isn't in the FlowParents union. The runtime call is correct.
        const inside = state.containerFlow({ ...node, children } as any, info);
        if (!inside.trim()) return '&#x20;';
        return layout === 'block' ? inside : inside.replace(/\n+$/, '');
      },
    );
  },

  mdxJsxTextElement: writingSource((node: Extract<Nodes, { type: 'mdxJsxTextElement' }>) => {
    const raw = node.data?.sourceRaw;
    if (typeof raw === 'string') return raw;
    const name = node.name ?? '';
    const attrs = serializeMdxJsxAttrs(node.attributes ?? []);
    const body = (node.children ?? [])
      .map((c) => (c && typeof c === 'object' && 'value' in c ? String(c.value ?? '') : ''))
      .join('');
    if (body) {
      return attrs ? `<${name} ${attrs}>${body}</${name}>` : `<${name}>${body}</${name}>`;
    }
    return attrs ? `<${name} ${attrs} />` : `<${name}/>`;
  }),

  rawMdxFallback: writingSource((node: RawMdxFallbackMdast) => node.value ?? ''),

  blockquote(node, _parent, state, info) {
    const isInsideQuote = state.stack.includes('blockquote');
    const exit = state.enter('blockquote');
    const tracker = state.createTracker(info);
    tracker.move('> ');
    tracker.shift(2);
    const written = writeQuote(node, {
      isInsideQuote,
      writeInner: (quote) => state.containerFlow(quote, tracker.current()),
      mapLines: state.indentLines,
    });
    exit();
    return written;
  },
} satisfies Partial<MdastToMarkdownHandlers>;

const TASK_MARKER = /^\[[ \txX]\](?=[ \t\r\n]|$)/;

function escapeUnmeantTaskMarker(
  item: ListItem,
  content: string,
  state: State,
  info: Info,
): string {
  const [opening, next] = item.children;
  const marker = TASK_MARKER.exec(content)?.[0];
  if (!marker || typeof item.checked === 'boolean' || opening?.type !== 'paragraph') return content;
  const afterMarker = state.handle(opening, item, state, info).slice(marker.length);
  const bare = marker !== '[\t]' && (!next || next.type === 'list');
  return bare || /[^ \t\r\n]/.test(afterMarker) ? `\\${content}` : content;
}

function serializeMdxJsxAttrs(attrs: Array<MdxJsxAttribute | MdxJsxExpressionAttribute>): string {
  const parts: string[] = [];
  for (const attr of attrs) {
    if (attr.type === 'mdxJsxExpressionAttribute') {
      parts.push(`{${attr.value}}`);
      continue;
    }
    const name = attr.name;
    if (attr.data?.sourceRaw !== undefined) {
      parts.push(attr.data.sourceRaw);
      continue;
    }
    if (attr.value === null || attr.value === undefined) {
      parts.push(name);
      continue;
    }
    if (typeof attr.value === 'string') {
      if (attr.value.includes('"')) {
        parts.push(`${name}={${quotedAttrExpressionValue(attr.value)}}`);
      } else {
        parts.push(`${name}="${attr.value}"`);
      }
      continue;
    }
    parts.push(`${name}={${attr.value.value}}`);
  }
  return parts.join(' ');
}

function quotedAttrExpressionValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function normalizeAttrForUpstream(
  attr: MdxJsxAttribute | MdxJsxExpressionAttribute,
): MdxJsxAttribute | MdxJsxExpressionAttribute {
  if (attr.type === 'mdxJsxAttribute' && attr.data?.sourceRaw !== undefined) {
    return { type: 'mdxJsxAttribute', name: attr.data.sourceRaw };
  }
  if (
    attr.type === 'mdxJsxAttribute' &&
    typeof attr.value === 'string' &&
    attr.value.includes('"')
  ) {
    return {
      type: 'mdxJsxAttribute',
      name: attr.name,
      value: {
        type: 'mdxJsxAttributeValueExpression',
        value: quotedAttrExpressionValue(attr.value),
      },
    };
  }
  return attr;
}

const GFM_PROTOCOL_LITERAL_RE = /^https?:\/\//i;

const GFM_WWW_LITERAL_RE = /^www\./i;

const ANGLE_AUTOLINK_PLAIN_URL_RE = /^https?:\/\/[A-Za-z0-9./:?#@+,;()!'-]*$/i;

const WWW_LABEL_RE = /www\./i;

type GfmLiteralForm = 'protocol' | 'www' | 'email';

function gfmLiteralForm(text: string, href: string): GfmLiteralForm | undefined {
  if (text === href && GFM_PROTOCOL_LITERAL_RE.test(text)) return 'protocol';
  if (href === `http://${text}` && GFM_WWW_LITERAL_RE.test(text) && !text.endsWith('>'))
    return 'www';
  if (href === `mailto:${text}`) return 'email';
  return undefined;
}

const addressReader = unified().use(remarkParse).use(remarkGfm);

function readsBackAsAddress(
  literal: string,
  href: string,
  before: string,
  behind: string,
): boolean {
  const page = addressReader.parse(protectParserSource(before + literal + behind));
  const wordsEnd = before.length + literal.length;
  const asTyped = (read: string) => read.replaceAll(GUARD_OPEN_BRACE, '{');
  let readsBack = false;
  visitMdastNodes(page, 'link', (link) => {
    const { start, end } = link.position ?? {};
    const url = asTyped(link.url);
    if (start?.offset === undefined || end?.offset === undefined) {
      readsBack ||= url === href && asTyped(mdastToString(link)) === literal;
      return;
    }
    if (start.offset < before.length || end.offset > wordsEnd) return;
    readsBack ||= url === href || gfmLiteralForm(literal, url) !== undefined;
  });
  return readsBack;
}

export function mayStandBare(words: string, href: string): boolean {
  return gfmLiteralForm(words, href) !== undefined || readsBackAsAddress(words, href, '', '');
}

function linkTextIsUrl(node: Link): boolean {
  let text = '';
  for (const child of node.children) {
    if (child.type !== 'text') return false;
    text += child.value;
  }
  return text === node.url;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiAlphanumeric(code: number): boolean {
  return isAsciiAlpha(code) || (code >= 0x30 && code <= 0x39);
}

function isEmailDomainCode(code: number): boolean {
  return code === 0x2d || code === 0x5f || isAsciiAlphanumeric(code);
}

function isEmailAtextCode(code: number): boolean {
  return code === 0x2b || code === 0x2e || isEmailDomainCode(code);
}

function emailLiteralOpensAfter(code: number): boolean {
  return code !== 0x2f && !isEmailAtextCode(code);
}

const TRAILING_MARKS = `[!"'),.:;?*_~\\]]*`;

const ONLY_TRAILING_MARKS_RE = new RegExp(`^${TRAILING_MARKS}$`);

const ADDRESS_END_RE = new RegExp(`^${TRAILING_MARKS}(?:$|[\\s<]|(?<=\\])[([])`);

interface ContentEnd {
  readonly writeLast: (last: string) => string;
  readonly textBehind: () => string;
}

const contentEnds = new WeakMap<Nodes, ContentEnd>();

function closeContent(
  marks: string,
  node: Nodes,
  parent: Parents | undefined,
  state: State,
  info: Info,
  writeLast = (last: string) => last,
): string {
  contentEnds.set(node, {
    writeLast,
    textBehind: () => marks + textBehind(marks, node, parent, state, info),
  });
  return marks;
}

function writeInTags(
  construct: 'mark' | 'underline',
  tag: string,
  node: Parents,
  state: State,
  info: Info,
): string {
  contentEnds.delete(node);
  const tracker = state.createTracker(info);
  const exit = state.enter(construct);
  const before = tracker.move(`<${tag}>`);
  const after = `</${tag}>`;
  const content = state.containerPhrasing(node, { before, after, ...tracker.current() });
  exit();
  return before + content + after;
}

function serializeFormat(
  construct: 'emphasis' | 'strong' | 'strikethrough' | 'mark',
  marks: string,
  node: Parents,
  parent: Parents | undefined,
  state: State,
  info: Info,
): string {
  const tracker = state.createTracker(info);
  const exit = state.enter(construct);
  const before = tracker.move(marks);
  const after = closeContent(marks, node, parent, state, info, (last) =>
    encodeSpaceAtEnd(last, info, marks),
  );
  const content = state.containerPhrasing(node, { before, after, ...tracker.current() });
  exit();
  return before + encodeAttentionBoundaries(content, info, marks) + after;
}

function textBehind(
  written: string,
  node: Nodes,
  parent: Parents | undefined,
  state: State,
  info: Info,
): string {
  if (parent === undefined || info.after === '') return info.after;
  const siblings: readonly Nodes[] = parent.children;
  const end = contentEnds.get(parent);
  const behind: string[] = [];
  for (let next = siblings.indexOf(node) + 1; next < siblings.length; next++) {
    const before = behind.at(-1) || written;
    const text = state.handle(siblings[next], parent, state, { ...info, before, after: '' });
    behind.push(end && next === siblings.length - 1 ? end.writeLast(text) : text);
    if (!ONLY_TRAILING_MARKS_RE.test(text)) return behind.join('');
  }
  return behind.join('') + (end?.textBehind() ?? '');
}

function withEscapes({ value, data }: Text): string {
  let written = '';
  let end = 0;
  for (const { offset } of data?.escapedChars ?? []) {
    written += `${value.slice(end, offset)}\\`;
    end = offset;
  }
  return written + value.slice(end);
}

function textBefore(node: Link, parent: Parents | undefined, info: Info): string {
  const siblings: readonly Nodes[] = parent?.children ?? [];
  const previous = siblings[siblings.indexOf(node) - 1];
  return previous?.type === 'text' ? withEscapes(previous) : info.before;
}

function standsInBrackets(before: string, behind: string): boolean {
  const open = before.lastIndexOf('[');
  return behind.startsWith(']') && open > before.lastIndexOf(']') && before[open - 1] !== '\\';
}

function textInFile(node: Nodes): string {
  if (node.type === 'break') return '\n';
  if (node.type === 'inlineCode') return `\`${node.value}\``;
  return mdastToString(node);
}

const nodesInTags = new WeakMap<Parents, ReadonlySet<Nodes>>();

function standsInTag(node: Link, parent: Parents | undefined): boolean {
  if (parent === undefined || node.children.some(({ type }) => type !== 'text')) return false;
  let inTags = nodesInTags.get(parent);
  if (inTags === undefined) {
    const starts = addressStartsInTags(parent.children.map(textInFile).join(''));
    const children: readonly Nodes[] = parent.children;
    let end = 0;
    inTags = new Set(
      children.filter((child) => {
        const start = end;
        end += textInFile(child).length;
        return starts.has(start);
      }),
    );
    nodesInTags.set(parent, inTags);
  }
  return inTags.has(node);
}

function emailDomainContinuesAt(after: number, afterNext: number): boolean {
  return isEmailDomainCode(after) || (after === 0x2e && isAsciiAlphanumeric(afterNext));
}

const EQUALS_SIGN = 0x3d;

function bareGfmLiteralReadsBack(form: GfmLiteralForm, before: string, behind: string): boolean {
  const previous = before.charCodeAt(before.length - 1);
  if (form === 'email') {
    return (
      emailLiteralOpensAfter(previous) &&
      !emailDomainContinuesAt(behind.charCodeAt(0), behind.charCodeAt(1))
    );
  }
  const opens =
    form === 'protocol'
      ? !isAsciiAlpha(previous)
      : classifyFlank(previous) !== 'other' && previous !== EQUALS_SIGN;
  return opens && ADDRESS_END_RE.test(protectParserSource(behind));
}

function readsBackAsAngleAutolink(url: string): boolean {
  return ANGLE_AUTOLINK_PLAIN_URL_RE.test(url) && !WWW_LABEL_RE.test(url);
}

const TITLE_ESCAPES = {
  single: /\\(?=[!-/:-@[-`{-~]|$)|'/g,
  double: /\\(?=[!-/:-@[-`{-~]|$)|"/g,
  paren: /\\(?=[!-/:-@[-`{-~]|$)|[()]/g,
} as const;

function escapeCellPipes(state: State, value: string): string {
  return state.stack.includes('tableCell') ? escapeDecodedTableCellPipes(value) : value;
}

function emitLinkTitle(
  state: State,
  title: string,
  marker: keyof typeof TITLE_ESCAPES,
  separator: string = ' ',
): string {
  const marked = escapeHtmlNoteMarks(state, title.replace(TITLE_ESCAPES[marker], '\\$&'));
  const escaped = escapeCellPipes(state, marked);
  if (marker === 'single') return `${separator}'${escaped}'`;
  if (marker === 'paren') return `${separator}(${escaped})`;
  return `${separator}"${escaped}"`;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: CommonMark ends a raw link destination at a space or an ASCII control character.
const RAW_DESTINATION_BREAK = /[\u0000-\u0020\u007f]/;

function isRawDestinationSafe(url: string): boolean {
  return !RAW_DESTINATION_BREAK.test(url);
}

function addressWithin({ stack }: State, address: string): string {
  return stack.includes('htmlComment') ? address.replaceAll('-->', '--%3E') : address;
}

function emitDestination(
  state: State,
  tracker: ReturnType<State['createTracker']>,
  node: Link | Image | Definition,
  forceAngles = false,
): string {
  const urlRaw = addressWithin(state, String(node.url ?? ''));
  const alreadyAngled = urlRaw.startsWith('<') && urlRaw.endsWith('>');
  const wantAngles =
    !alreadyAngled &&
    (node.data?.sourceUrlForm === 'angle-bracketed' || !isRawDestinationSafe(urlRaw));
  if (wantAngles || forceAngles) {
    const destExit = state.enter('destinationLiteral');
    const inAngles = state.stack.includes('htmlComment') ? urlRaw.replace(/-$/, '%2D') : urlRaw;
    const out = tracker.move(formatAngleDestination(inAngles, state.stack.includes('tableCell')));
    destExit();
    return out;
  }
  const destExit = state.enter('destinationRaw');
  const raw = alreadyAngled ? formatLinkUrl(urlRaw) : formatRawDestination(urlRaw);
  const out = tracker.move(
    alreadyAngled && state.stack.includes('tableCell')
      ? escapeTableCellPipes(raw)
      : escapeCellPipes(state, raw),
  );
  destExit();
  return out;
}

function escapeEntityAmpersands(s: string): string {
  return s.replace(
    /(?<!\\)&(?=(#[0-9]+|#[xX][0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]*);)/g,
    (match, body: string) => (isWhitespaceNumericCharRef(body) ? match : `\\${match}`),
  );
}

function isWhitespaceNumericCharRef(body: string): boolean {
  if (body.charCodeAt(0) !== 0x23) return false;
  const code =
    body[1] === 'x' || body[1] === 'X'
      ? Number.parseInt(body.slice(2), 16)
      : Number.parseInt(body.slice(1), 10);
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20 ||
    code === 0xa0
  );
}

const NUMERIC_CHAR_REF_TOKEN_RE = /&#(?:x[0-9A-Fa-f]+|X[0-9A-Fa-f]+|[0-9]+);/g;

function markTypedInlineWhitespaceRefs(value: string): string {
  return value.replace(NUMERIC_CHAR_REF_TOKEN_RE, (ref) =>
    isInlineWhitespaceNumericCharRef(ref) ? TYPED_WS_REF_PUA + ref.slice(1) : ref,
  );
}

function emitsAtLineStart(emittedPrefix: string): boolean {
  return /[\r\n][\t ]*$/.test(emittedPrefix);
}

function finalBackslashEscapesNext(raw: string, after: string): boolean {
  return /(?<!\\)(?:\\\\)*\\$/.test(raw) && /^[!-/:-@[-`{-~]/.test(after);
}

const BLANK_LINE = /\n[\t ]*\r?\n|\r[\t ]*\r/;

function standsOnOneLine({ stack }: State): boolean {
  return stack.includes('tableCell') || stack.includes('okAtxHeading');
}

function lineBreakWithin(state: State, text = ''): ' ' | '<br />' | undefined {
  const { stack } = state;
  if (stack.includes('okOneLineNote')) return ' ';
  if (standsOnOneLine(state) || (stack.includes('okSetextHeading') && BLANK_LINE.test(text))) {
    return stack.includes('htmlComment') ? ' ' : '<br />';
  }
}

function writeWithoutLineBreaks(
  node: Text | InlineCode,
  parent: Parents | undefined,
  state: State,
  info: Info,
): string | undefined {
  const { value } = node;
  const lineBreak = lineBreakWithin(state, value);
  if (lineBreak === undefined || !/[\r\n]/.test(value)) return undefined;
  const provenance = validateEscapeProvenance(node.data);
  const escapes = provenance.kind === 'valid' ? provenance.data.escapedChars : [];
  let nextEscape = 0;
  let written = '';
  let end = 0;
  for (const part of value.split(/(\r\n?|\n)/)) {
    const start = end;
    end += part.length;
    if (/[\r\n]/.test(part)) {
      written += lineBreak;
      continue;
    }
    const escapedChars: EscapeProvenanceEntry[] = [];
    while (nextEscape < escapes.length && escapes[nextEscape].offset < end) {
      const { offset, char } = escapes[nextEscape++];
      escapedChars.push({ offset: offset - start, char });
    }
    if (!part) continue;
    const line =
      node.type === 'text'
        ? { type: node.type, value: part, data: { escapedChars } }
        : { ...node, value: part };
    written += state.handle(line, parent, state, {
      ...info,
      before: start === 0 ? info.before : lineBreak.slice(-1),
      after: end === value.length ? info.after : lineBreak.slice(0, 1),
    });
  }
  return written;
}

function safeText(
  state: State,
  value: string,
  info: Info,
  suppressGfmAutolinkLiteral: boolean = false,
): string {
  const { matched } = scanBraceSpans(value, { escapeAware: false });
  if (matched.length === 0) {
    return safeTextSegment(state, value, info, suppressGfmAutolinkLiteral);
  }

  let result = '';
  let pending = 0;
  let contextBefore = info.before;
  let atLineStart = emitsAtLineStart(contextBefore);

  const flushNormal = (end: number): void => {
    if (end > pending) {
      const emitted = safeTextSegment(
        state,
        value.slice(pending, end),
        {
          ...info,
          before: contextBefore,
          after: value.slice(end, end + 1) || info.after,
        },
        suppressGfmAutolinkLiteral,
      );
      result += emitted;
      if (/[^\t ]/.test(emitted)) atLineStart = emitsAtLineStart(emitted);
      if (atLineStart && emitted) {
        const last = emitted.slice(-1);
        contextBefore = last === ' ' || last === '\t' ? `\n${last}` : last;
      }
    }
    pending = end;
  };

  for (const span of matched) {
    flushNormal(span.start);
    if (atLineStart) continue;
    result += value.slice(span.start, span.end);
    contextBefore = '}';
    pending = span.end;
  }
  flushNormal(value.length);
  return result;
}

const textSegmentUnsafeCache = new WeakMap<State['unsafe'], Map<string, State['unsafe']>>();

function textSegmentUnsafe(
  unsafe: State['unsafe'],
  suppressGfmAutolinkLiteral: boolean,
  inLinkLabel: boolean,
): State['unsafe'] {
  let byVariant = textSegmentUnsafeCache.get(unsafe);
  if (byVariant === undefined) {
    byVariant = new Map();
    textSegmentUnsafeCache.set(unsafe, byVariant);
  }
  const variant = `${suppressGfmAutolinkLiteral}:${inLinkLabel}`;
  const cached = byVariant.get(variant);
  if (cached !== undefined) return cached;
  const narrowed = narrowTextSegmentUnsafe(unsafe, suppressGfmAutolinkLiteral, inLinkLabel);
  byVariant.set(variant, narrowed);
  return narrowed;
}

function narrowTextSegmentUnsafe(
  unsafe: State['unsafe'],
  suppressGfmAutolinkLiteral: boolean,
  inLinkLabel: boolean,
): State['unsafe'] {
  return unsafe
    .filter((u) => {
      if (u.inConstruct === 'image') return false;
      if (u.character === '&' && u.after === '[#A-Za-z]') return false;
      if (u.character === '<') return false;
      if (u.character === '[' && !inLinkLabel) return false;
      if (u.character === '(') return false;
      if (u.character === '!' && u.after === '\\[' && u.inConstruct === 'phrasing') return false;
      if (u.character === '@' && u.before === '[+\\-.\\w]') return false;
      if (
        suppressGfmAutolinkLiteral &&
        u.character === ':' &&
        u.before === '[ps]' &&
        u.after === '\\/'
      ) {
        return false;
      }
      if (
        u.character === '{' &&
        Array.isArray(u.inConstruct) &&
        u.inConstruct.includes('phrasing')
      ) {
        return false;
      }
      if (u.character === '`') return false;
      if (
        (u.character === '*' || u.character === '_' || u.character === '~') &&
        u.inConstruct === 'phrasing'
      ) {
        return false;
      }
      if ((u.character === '=' || u.character === '-') && u.atBreak) return false;
      if (u.character === ' ' && u.inConstruct === 'phrasing' && u.after === '[\\r\\n]') {
        return false;
      }
      if (u.character === '\t' && u.inConstruct === 'phrasing' && u.after === '[\\r\\n]') {
        return false;
      }
      return true;
    })
    .map((u) => {
      if (
        u.character !== ')' ||
        u.atBreak !== true ||
        u.before !== '\\d+' ||
        u.after !== undefined
      ) {
        return u;
      }
      const narrowed: typeof u & { _compiled?: RegExp | null } = {
        ...u,
        after: '(?:[ \t\r\n]|$)',
      };
      delete narrowed._compiled;
      return narrowed;
    });
}

function safeTextSegment(
  state: State,
  value: string,
  info: Info,
  suppressGfmAutolinkLiteral: boolean = false,
): string {
  const originalUnsafe = state.unsafe;
  const inLinkLabel = state.stack.includes('label');
  state.unsafe = textSegmentUnsafe(originalUnsafe, suppressGfmAutolinkLiteral, inLinkLabel);
  let result: string;
  try {
    result = state.safe(markTypedInlineWhitespaceRefs(value), info);
  } finally {
    state.unsafe = originalUnsafe;
  }
  result = result.replaceAll(TYPED_WS_REF_PUA, '\\&').replace(/^\\-->/gm, '-->');
  const isAsEarlier = state.options.asVersion === 'earlier';
  if (!isAsEarlier)
    result = result.replace(/(?<!\\)\$(?=[A-Z_][A-Z0-9_]*(?:\/[\w.-]+)*:\$[A-Z_])/g, '\\$&');
  return escapeEntityAmpersands(escapeActiveDelimiterRuns(result, info, isAsEarlier));
}

const CHARACTER_GROUP_WHITESPACE = 1;

const CHARACTER_GROUP_PUNCTUATION = 2;

type FlankClass = 'ws' | 'punct' | 'other';

export function classifyFlank(code: number): FlankClass {
  if (Number.isNaN(code)) return 'ws';
  const group = classifyCharacter(code);
  if (group === CHARACTER_GROUP_WHITESPACE) return 'ws';
  if (group === CHARACTER_GROUP_PUNCTUATION) return 'punct';
  return 'other';
}

function isActiveDelimiterRun(
  marker: '*' | '_' | '~',
  beforeCode: number,
  afterCode: number,
): boolean {
  const before = classifyFlank(beforeCode);
  const after = classifyFlank(afterCode);
  const leftFlanking = after !== 'ws' && (after === 'other' || before !== 'other');
  const rightFlanking = before !== 'ws' && (before === 'other' || after !== 'other');
  if (marker === '_') {
    const canOpen = leftFlanking && (!rightFlanking || before === 'punct');
    const canClose = rightFlanking && (!leftFlanking || after === 'punct');
    return canOpen || canClose;
  }
  return leftFlanking || rightFlanking;
}

function isAtLineStart(value: string, position: number, info: Info): boolean {
  let start = position;
  while (start > 0 && /[ \t]/.test(value.charAt(start - 1))) start--;
  if (start > 0) return /[\r\n]/.test(value.charAt(start - 1));
  return info.before === '' || /[\r\n][ \t]*$/.test(info.before);
}

function isBlockMarker(value: string, start: number, runEnd: number, info: Info): boolean {
  const dash = value[start] === '-';
  if (dash && runEnd === start + 1) {
    const next = value.charAt(runEnd) || info.after.charAt(0);
    return next === '' || /[ \t\r\n:|-]/.test(next);
  }
  const allowed = dash ? /[ \t:|-]/ : /[ \t]/;
  let k = runEnd;
  while (k < value.length && allowed.test(value.charAt(k))) k++;
  if (k < value.length) return value[k] === '\n' || value[k] === '\r';
  const next = info.after.charAt(0);
  return next === '' || next === '\n' || next === '\r' || (dash && /[ \t:|-]/.test(next));
}

function escapeActiveDelimiterRuns(value: string, info: Info, isAsEarlier: boolean): string {
  let comparesValues = false;
  let isHighlightOpen = false;
  let result = '';
  let i = 0;
  while (i < value.length) {
    const ch = value.charAt(i);
    if (ch === '\\') {
      result += value.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '*' || ch === '_' || ch === '~' || ch === '=' || ch === '-') {
      let j = i + 1;
      while (j < value.length && value.charAt(j) === ch) j++;
      const beforeCode =
        i === 0 ? info.before.charCodeAt(info.before.length - 1) : value.charCodeAt(i - 1);
      if (ch === '=' || ch === '-') {
        const equals = !isAsEarlier && ch === '=' && j - i === 2;
        const canClose = equals && /\S/.test(value.charAt(i - 1));
        const startsBlock = isAtLineStart(value, i, info) && isBlockMarker(value, i, j, info);
        if (startsBlock || (canClose && comparesValues)) result += '\\';
        else if (canClose && isHighlightOpen) isHighlightOpen = false;
        else if (equals && /\S/.test(value.charAt(j))) {
          const isBehindWord = /[\w)\]]["'`]?!?$/.test(value.slice(Math.max(0, i - 3), i));
          const isInQuotes = /^(["'`])==\1$/.test(value.slice(Math.max(0, i - 1), j + 1));
          if (isBehindWord || isInQuotes) comparesValues = true;
          else isHighlightOpen = true;
        }
        result += value.slice(i, j);
      } else {
        const afterCode = j < value.length ? value.charCodeAt(j) : info.after.charCodeAt(0);
        result += isActiveDelimiterRun(ch, beforeCode, afterCode)
          ? `\\${ch}`.repeat(j - i)
          : value.slice(i, j);
      }
      i = j;
      continue;
    }
    if (ch === '\n') comparesValues = isHighlightOpen = false;
    result += ch;
    i += 1;
  }
  return result;
}

function attentionMarker(marks: string): '*' | '_' {
  return marks.startsWith('_') ? '_' : '*';
}

function encodeAttentionBoundaries(between: string, info: Info, marks: string): string {
  const before = info.before ?? '';
  const outside = before.charCodeAt(before.length - 1);
  const head = between.charCodeAt(0);
  const content = shouldEncodeAttentionBoundary(outside, head, attentionMarker(marks))
    ? encodeCharacterReference(head) + between.slice(1)
    : between;
  return encodeSpaceAtEnd(content, info, marks);
}

function encodeSpaceAtEnd(content: string, info: Info, marks: string): string {
  const outside = (info.after ?? '').charCodeAt(0);
  const tail = content.charCodeAt(content.length - 1);
  return shouldEncodeAttentionBoundary(outside, tail, attentionMarker(marks))
    ? content.slice(0, -1) + encodeCharacterReference(tail)
    : content;
}

function shouldEncodeAttentionBoundary(
  outside: number,
  inside: number,
  marker: '*' | '_',
): boolean {
  if (classifyCharacter(inside) !== CHARACTER_GROUP_WHITESPACE) return false;
  if (marker === '_' && classifyCharacter(outside) === undefined) return false;
  return true;
}

function encodeCharacterReference(code: number): string {
  return `&#x${code.toString(16).toUpperCase()};`;
}

function escapeInfoBackslashes(info: string): string {
  return restoreFromMdxString(protectFromMdx(info).replace(/\\(?=[!-/:;=>?@[-`{-~])/g, '\\\\'));
}

function shortestAbsentRunLength(value: string, char: string, minimum: number): number {
  const runLengths = new Set<number>();
  let run = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === char) {
      run += 1;
    } else {
      runLengths.add(run);
      run = 0;
    }
  }
  runLengths.add(run);
  let length = minimum;
  while (runLengths.has(Math.trunc(length))) length += 1;
  return length;
}

function serializeInlineMath(
  node: Extract<Nodes, { type: 'inlineMath' }>,
  _parent: Parents | undefined,
  state: State,
  info: Info,
): string {
  let value = node.value ?? '';
  if (standsOnOneLine(state)) value = value.replace(/\r\n?|\n/g, ' ');
  const captured = node.data?.sourceDelimiter;
  let size = typeof captured === 'string' && /^\$+$/.test(captured) ? captured.length : 2;
  const isInCell = state.stack.includes('tableCell');
  const hasDoubleBarInCell = isInCell && /(?<!\\)(?:\\\\)*\\\|/.test(value);
  if (size === 1 && (hasDoubleBarInCell || !singleDollarMathReparses(value, info))) size = 2;
  if (isInCell) {
    value = value.replace(/(?<!\\)((?:\\\\)*)\|/g, size === 1 ? '$1\\|' : '$1\\vert ');
  }
  const sequence = '$'.repeat(shortestAbsentRunLength(value, '$', size));
  if (
    /[^ \r\n]/.test(value) &&
    ((/^[ \r\n]/.test(value) && /[ \r\n]$/.test(value)) || /^\$|\$$/.test(value))
  ) {
    value = ` ${value} `;
  }
  let index = -1;
  while (++index < state.unsafe.length) {
    const pattern = state.unsafe[index];
    if (!pattern.atBreak) continue;
    const expression = state.compilePattern(pattern);
    let match: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex iteration
    while ((match = expression.exec(value)) !== null) {
      let position = match.index;
      if (value.codePointAt(position) === 10 && value.codePointAt(position - 1) === 13) {
        position--;
      }
      value = `${value.slice(0, position)} ${value.slice(match.index + 1)}`;
    }
  }
  return sequence + value + sequence;
}

function serializeDelete(
  node: Extract<Nodes, { type: 'delete' }>,
  parent: Parents | undefined,
  state: State,
  info: Info,
): string {
  const marks = node.data?.sourceDelimiter === '~' ? '~' : '~~';
  return serializeFormat('strikethrough', marks, node, parent, state, info);
}

function singleDollarMathReparses(value: string, info: Info): boolean {
  if (!fitsSingleDollars(value)) return false;
  if (/^\d/.test(info.after)) return false;
  if (info.before.endsWith('\\')) return false;
  return true;
}
