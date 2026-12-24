export type DroppedTokenAdjudication =
  | {
      kind: 'structural-only';
      rationale: string;
    }
  | {
      kind: 'retained-by-capture';
      witness: string;
      rationale: string;
    }
  | {
      kind: 'documented-residual';
      witnesses: ReadonlyArray<{ input: string; roundTrip: string }>;
      rationale: string;
    };

export const DROPPED_TOKEN_ADJUDICATIONS: Record<string, DroppedTokenAdjudication> = {
  atxHeadingText: {
    kind: 'structural-only',
    rationale: 'heading-text container; bytes ride inside its phrasing children',
  },
  autolinkMarker: {
    kind: 'retained-by-capture',
    witness: '<https://example.com>',
    rationale: 'the < > wrapper of an autolink',
  },
  blockQuoteMarker: {
    kind: 'retained-by-capture',
    witness: '>  quote',
    rationale: 'the > marker byte',
  },
  blockQuotePrefix: {
    kind: 'retained-by-capture',
    witness: '>  quote',
    rationale: 'the > marker and the whitespace after it',
  },
  blockQuotePrefixWhitespace: {
    kind: 'retained-by-capture',
    witness: '>  quote',
    rationale: 'the whitespace after the > marker',
  },
  characterReferenceMarker: {
    kind: 'retained-by-capture',
    witness: 'a &amp; b',
    rationale: 'the & and ; of an entity reference; preserved by the entity-ref guard',
  },
  chunkContent: {
    kind: 'structural-only',
    rationale: 'tokenizer re-chunking artifact; spans only bytes owned by nested tokens',
  },
  chunkDocument: {
    kind: 'structural-only',
    rationale: 'tokenizer re-chunking artifact; spans only bytes owned by nested tokens',
  },
  chunkFlow: {
    kind: 'structural-only',
    rationale: 'tokenizer re-chunking artifact; spans only bytes owned by nested tokens',
  },
  chunkString: {
    kind: 'structural-only',
    rationale: 'tokenizer re-chunking artifact; spans only bytes owned by nested tokens',
  },
  chunkText: {
    kind: 'structural-only',
    rationale: 'tokenizer re-chunking artifact; spans only bytes owned by nested tokens',
  },
  codeFencedFenceSequence: {
    kind: 'retained-by-capture',
    witness: '~~~~\ncode\n~~~~~',
    rationale: 'the fence run itself: its character, its length and a longer closing run',
  },
  codeTextPadding: {
    kind: 'retained-by-capture',
    witness: '` x `',
    rationale: 'inline-code pad space; retained via the inlineCode sourcePadded capture',
  },
  codeTextSequence: {
    kind: 'retained-by-capture',
    witness: '``x``',
    rationale: 'inline-code fence run; retained via the inlineCode fence-length capture',
  },
  content: {
    kind: 'structural-only',
    rationale: 'flow-content container; spans only bytes owned by nested tokens',
  },
  definitionDestination: {
    kind: 'structural-only',
    rationale:
      'destination container; bytes ride in its literal/raw child tokens into mdast definition.url',
  },
  definitionDestinationLiteral: {
    kind: 'retained-by-capture',
    witness: '[a]: </u v>',
    rationale: 'angle-bracketed definition destination; the angle form round-trips',
  },
  definitionDestinationLiteralMarker: {
    kind: 'retained-by-capture',
    witness: '[a]: </u v>',
    rationale: 'the < > of an angle-bracketed definition destination; round-trips with the literal',
  },
  definitionDestinationRaw: {
    kind: 'retained-by-capture',
    witness: '[a]: /u',
    rationale: 'raw definition destination; bytes land in mdast definition.url and re-emit',
  },
  definitionLabel: {
    kind: 'retained-by-capture',
    witness: '[A]: /u\n\n[a]',
    rationale: 'definition label with authored casing; the label byte form re-emits',
  },
  definitionLabelMarker: {
    kind: 'structural-only',
    rationale: 'fixed [ ] bytes around the definition label; no source-form freedom',
  },
  definitionMarker: {
    kind: 'structural-only',
    rationale: 'the fixed : byte after the definition label; no source-form freedom',
  },
  definitionTitle: {
    kind: 'retained-by-capture',
    witness: "[a]: /u 'ti'",
    rationale: 'definition title with authored quote style; the quote form re-emits',
  },
  definitionTitleMarker: {
    kind: 'retained-by-capture',
    witness: "[a]: /u 'ti'",
    rationale: 'the quote bytes of a definition title; round-trip with the title',
  },
  emphasisSequence: {
    kind: 'retained-by-capture',
    witness: '_x_ y',
    rationale: 'the * or _ run',
  },
  emphasisText: {
    kind: 'structural-only',
    rationale: 'emphasis-content container; bytes ride inside its phrasing children',
  },
  escapeMarker: {
    kind: 'retained-by-capture',
    witness: 'a \\* b',
    rationale: 'the backslash of an escape',
  },
  labelEnd: {
    kind: 'structural-only',
    rationale: 'fixed ] byte; the reference-form freedom is retained via mdast referenceType',
  },
  labelImage: {
    kind: 'structural-only',
    rationale: 'image-label container; fixed ![ ] bytes plus child phrasing',
  },
  labelImageMarker: {
    kind: 'structural-only',
    rationale: 'the fixed ! byte of an image label; no source-form freedom',
  },
  labelLink: {
    kind: 'structural-only',
    rationale: 'link-label container; fixed [ ] bytes plus child phrasing',
  },
  labelMarker: {
    kind: 'structural-only',
    rationale: 'fixed [ or ] byte; no source-form freedom',
  },
  lineEndingBlank: {
    kind: 'retained-by-capture',
    witness: '\n\na\n\n\n\nb\n\n',
    rationale: 'blank-line newlines at the start, between blocks and at the end',
  },
  linePrefix: {
    kind: 'retained-by-capture',
    witness: '\tfoo\n\n   # Heading\n\n  ```\n  code\n  ```',
    rationale: 'leading line indent (tabs or spaces)',
  },
  lineSuffix: {
    kind: 'documented-residual',
    witnesses: [
      { input: 'a \nb', roundTrip: 'a\nb\n' },
      { input: 'a   \nb', roundTrip: 'a  \nb\n' },
    ],
    rationale:
      'trailing intra-line whitespace: a single trailing space is stripped (CommonMark soft line ' +
      'breaks treat it as presentational) and a hard-break space run beyond two normalizes to two. ' +
      'Not captured today; pinned here so any shift is loud.',
  },
  listItemIndent: {
    kind: 'retained-by-capture',
    witness: '- a\n    - b',
    rationale: 'continuation indent of a list item',
  },
  listItemMarker: {
    kind: 'retained-by-capture',
    witness: '+ a\n\n1. b\n1. c\n\n5) d',
    rationale: 'the bullet or ordinal marker',
  },
  listItemPrefix: {
    kind: 'retained-by-capture',
    witness: '-  item',
    rationale: 'the marker and the whitespace after it',
  },
  listItemPrefixWhitespace: {
    kind: 'retained-by-capture',
    witness: '-  item',
    rationale: 'the whitespace after a list marker',
  },
  referenceMarker: {
    kind: 'structural-only',
    rationale:
      'fixed [ ] bytes of a reference; the form freedom is retained via mdast referenceType',
  },
  resourceDestination: {
    kind: 'structural-only',
    rationale: 'destination container; bytes ride in its literal/raw child tokens into mdast url',
  },
  resourceDestinationLiteral: {
    kind: 'retained-by-capture',
    witness: '[t](<u>)',
    rationale: 'angle-bracketed resource destination',
  },
  resourceDestinationLiteralMarker: {
    kind: 'retained-by-capture',
    witness: '[t](<u>)',
    rationale: 'the < > of an angle-bracketed destination',
  },
  resourceDestinationRaw: {
    kind: 'retained-by-capture',
    witness: '[t](/u)',
    rationale: 'raw resource destination; bytes land in mdast url and re-emit via the link handler',
  },
  resourceMarker: {
    kind: 'structural-only',
    rationale: 'fixed ( ) bytes of a resource; no source-form freedom',
  },
  resourceTitle: {
    kind: 'structural-only',
    rationale:
      'title container; the title value rides into mdast title, quote style is `resourceTitleMarker`',
  },
  resourceTitleMarker: {
    kind: 'retained-by-capture',
    witness: "[t](/u 'ti')",
    rationale: 'the quote bytes of a resource title',
  },
  setextHeadingLine: {
    kind: 'retained-by-capture',
    witness: 'Title\n===',
    rationale: 'the setext underline run',
  },
  strongSequence: {
    kind: 'retained-by-capture',
    witness: '__x__ y',
    rationale: 'the ** or __ run',
  },
  strongText: {
    kind: 'structural-only',
    rationale: 'strong-content container; bytes ride inside its phrasing children',
  },
  thematicBreakSequence: {
    kind: 'retained-by-capture',
    witness: '---\n\na\n\n___\n\nb',
    rationale: 'the thematic-break marker run, at the start of the page and below',
  },
  whitespace: {
    kind: 'documented-residual',
    witnesses: [{ input: '[a]:   /u', roundTrip: '[a]: /u\n' }],
    rationale:
      'inter-part whitespace inside definition/resource constructs collapses to a single space on ' +
      'serialize. Not captured today; pinned here so any shift is loud.',
  },
};

export type PreprocessTransformAdjudication =
  | { kind: 'retained-by-capture'; witness: string; rationale: string }
  | { kind: 'structural-only'; rationale: string }
  | {
      kind: 'spec-mandated-replacement';
      witness: { input: string; roundTrip: string };
      rationale: string;
    };

export const PREPROCESS_TRANSFORM_ADJUDICATIONS: Record<string, PreprocessTransformAdjudication> = {
  '\0': {
    kind: 'spec-mandated-replacement',
    witness: { input: 'a\0b', roundTrip: 'a�b\n' },
    rationale:
      'CommonMark 2.3 (insecure characters): U+0000 must be replaced with U+FFFD. A divergence no ' +
      'fix may close.',
  },
  '\t': {
    kind: 'retained-by-capture',
    witness: '\tfoo\tbar\n',
    rationale: 'tabs encode as virtual spaces in preprocess',
  },
  '\n': {
    kind: 'structural-only',
    rationale:
      'LF chunk encoding; LF is the canonical line ending and round-trips byte-identically',
  },
  '\r': {
    kind: 'retained-by-capture',
    witness: 'a\r\nb\n',
    rationale: 'CR / CRLF encoding; OK retains interior CRLF',
  },
  'bom-head-check': {
    kind: 'retained-by-capture',
    witness: '\uFEFFhello\n',
    rationale:
      'preprocess strips a document-head U+FEFF before any event exists; OK captures it with its ' +
      'own pre-parse head check',
  },
};

export const PINNED_PREPROCESS_SOURCE_SHA256 =
  'b582f16d9bc04d93d388004544be9c5293fda614eb86f8d02b97c3e57b9409e1';

export function extractFromMarkdownHandlerKeys(libSource: string): string[] {
  const keys = new Set<string>();
  for (const label of ['enter', 'exit']) {
    const start = libSource.indexOf(`${label}: {`);
    if (start < 0) throw new Error(`from-markdown source lost its "${label}" handler block`);
    let index = libSource.indexOf('{', start);
    let depth = 0;
    const lines: string[] = [];
    let lineStart = index + 1;
    for (; index < libSource.length; index++) {
      const ch = libSource[index];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) break;
      } else if (ch === '\n') {
        if (depth === 1) lines.push(libSource.slice(lineStart, index));
        lineStart = index + 1;
      }
    }
    if (depth !== 0) throw new Error(`unbalanced "${label}" handler block`);
    for (const line of lines) {
      const match = /^\s*([a-zA-Z][\w]*):/.exec(line);
      if (match?.[1]) keys.add(match[1]);
    }
  }
  if (keys.size === 0) throw new Error('extracted zero from-markdown handler keys');
  return [...keys].sort();
}

export function extractPreprocessTransforms(preprocessSource: string): {
  transformChars: string[];
  hasBomHeadCheck: boolean;
} {
  const match = /const search = \/\[(.+?)\]\/g/.exec(preprocessSource);
  if (!match?.[1]) throw new Error('preprocess source lost its search regex');
  const chars: string[] = [];
  const body = match[1];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\') {
      const next = body[i + 1];
      i++;
      if (next === '0') chars.push('\0');
      else if (next === 't') chars.push('\t');
      else if (next === 'n') chars.push('\n');
      else if (next === 'r') chars.push('\r');
      else if (next !== undefined) chars.push(next);
    } else if (ch !== undefined) {
      chars.push(ch);
    }
  }
  return {
    transformChars: chars,
    hasBomHeadCheck: /65279|byteOrderMarker/.test(preprocessSource),
  };
}

export interface ClosureCheckResult {
  unadjudicated: string[];
  stale: string[];
}

export function checkClosure(
  computed: readonly string[],
  adjudicated: Readonly<Record<string, unknown>>,
): ClosureCheckResult {
  const computedSet = new Set(computed);
  return {
    unadjudicated: computed.filter((key) => !(key in adjudicated)).sort(),
    stale: Object.keys(adjudicated)
      .filter((key) => !computedSet.has(key))
      .sort(),
  };
}
