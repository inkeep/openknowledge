import type {
  Construct,
  ConstructRecord,
  Extension,
  ParseContext,
  State,
  Token,
  TokenizeContext,
} from 'micromark-util-types';

const DOLLAR = 36;
const RIGHT_BRACKET = 93;
const BACKTICK = 96;
const LONGEST_REFERENCE_LABEL = 999;
const CONSTRUCTS_WITHOUT_CODE = ['attention', 'strikethrough'];
const LABEL_AWARE_CONSTRUCTS: ReadonlySet<string | undefined> = new Set([
  'emailAutolink',
  'protocolAutolink',
  'wwwAutolink',
]);

interface OpenLabels {
  eventsRead: number;
  outsideLinkFrom: number;
  readonly starts: Token[];
}

type LabelsByText = WeakMap<TokenizeContext, OpenLabels>;

function openLabelsAt(context: TokenizeContext, labelsByText: LabelsByText): OpenLabels {
  let labels = labelsByText.get(context);
  if (labels === undefined) {
    labels = { eventsRead: 0, outsideLinkFrom: 0, starts: [] };
    labelsByText.set(context, labels);
  }
  for (; labels.eventsRead < context.events.length; labels.eventsRead += 1) {
    const [kind, token] = context.events[labels.eventsRead];
    const startsLabel = token.type === 'labelLink' || token.type === 'labelImage';
    if (kind === 'enter' && startsLabel) labels.starts.push(token);
  }
  return labels;
}

function seeingOnlyLabel(context: TokenizeContext, start: Token | undefined): TokenizeContext {
  return Object.create(context, {
    events: { value: start === undefined ? [] : [['enter', start, context]] },
    sliceSerialize: {
      value: (label: Pick<Token, 'start' | 'end'>) =>
        label.end.offset - label.start.offset > LONGEST_REFERENCE_LABEL
          ? ''
          : context.sliceSerialize(label),
    },
  });
}

function readsOnlyLabel(
  construct: Construct,
  labelAt: (context: TokenizeContext) => Token | undefined,
): Construct {
  return {
    ...construct,
    tokenize(...states) {
      return construct.tokenize.call(seeingOnlyLabel(this, labelAt(this)), ...states);
    },
  };
}

function indexDefinedLabels({ defined }: ParseContext): void {
  if (Object.hasOwn(defined, 'includes')) return;
  const labels = new Set<string>();
  let indexed = 0;
  defined.includes = (label) => {
    for (; indexed < defined.length; indexed += 1) labels.add(defined[indexed]);
    return labels.has(label);
  };
}

const READ_AS_TEXT: Construct = {
  tokenize(effects, ok) {
    return (code) => {
      effects.enter('data');
      effects.consume(code);
      effects.exit('data');
      return ok;
    };
  },
};

function closesNearestLabel(labelsByText: LabelsByText): Construct {
  return {
    tokenize(effects, ok, nok) {
      indexDefinedLabels(this.parser);
      const labels = openLabelsAt(this, labelsByText);
      const start = labels.starts.pop();
      const depth = labels.starts.length;
      const holdsLink = depth < labels.outsideLinkFrom;
      labels.outsideLinkFrom = Math.min(labels.outsideLinkFrom, depth);

      if (start === undefined || (start.type === 'labelLink' && holdsLink)) return nok;

      const closed: State = (code) => {
        if (start.type === 'labelLink') labels.outsideLinkFrom = depth;
        start.type = start.type === 'labelImage' ? 'image' : 'link';
        start.end = this.now();
        return ok(code);
      };
      const labelEnd = [this.parser.constructs.text[RIGHT_BRACKET] ?? []]
        .flat()
        .filter((construct) => construct.name === 'labelEnd')
        .map(({ name, tokenize }) => readsOnlyLabel({ name, tokenize }, () => start));
      return effects.attempt(labelEnd, closed, nok);
    },
  };
}

type LastRunEnds = Map<number, number>;

function readsUnpairedRunsAsText(marker: number): Construct {
  const lastRunEndsByText = new WeakMap<TokenizeContext, LastRunEnds>();
  const readRuns: Construct = {
    tokenize(effects, ok) {
      const lastRunEnds: LastRunEnds = new Map();
      lastRunEndsByText.set(this, lastRunEnds);
      let length = 0;
      const read: State = (code) => {
        if (code === marker) {
          length += 1;
        } else if (length > 0) {
          lastRunEnds.set(length, this.now().offset);
          length = 0;
        }
        if (code === null) {
          effects.exit('data');
          return ok(code);
        }
        effects.consume(code);
        return read;
      };
      return (code) => {
        effects.enter('data');
        return read(code);
      };
    },
  };
  return {
    tokenize(effects, ok, nok) {
      let length = 0;
      const run: State = (code) => {
        if (code === marker) {
          effects.consume(code);
          length += 1;
          return run;
        }
        effects.exit('data');
        const lastEnd = lastRunEndsByText.get(this)?.get(length) ?? -1;
        return lastEnd > this.now().offset ? nok(code) : ok(code);
      };
      const start: State = (code) => {
        effects.enter('data');
        return run(code);
      };
      return lastRunEndsByText.has(this) ? start : effects.check(readRuns, start, nok);
    },
  };
}

export function eachConstruct(
  record: ConstructRecord | undefined,
  change: (construct: Construct) => Construct,
): ConstructRecord {
  return Object.fromEntries(
    Object.entries(record ?? {}).map(([code, constructs]) => [
      code,
      [constructs ?? []].flat().map(change),
    ]),
  );
}

export function singlePassSyntax(extensions: readonly Extension[]): Extension[] {
  const labelsByText: LabelsByText = new WeakMap();
  return [
    ...extensions.map((extension) => ({
      ...extension,
      text: eachConstruct(extension.text, (construct) =>
        LABEL_AWARE_CONSTRUCTS.has(construct.name)
          ? readsOnlyLabel(construct, (context) =>
              openLabelsAt(context, labelsByText).starts.at(-1),
            )
          : construct,
      ),
    })),
    {
      disable: { null: CONSTRUCTS_WITHOUT_CODE },
      text: {
        [DOLLAR]: readsUnpairedRunsAsText(DOLLAR),
        [RIGHT_BRACKET]: [closesNearestLabel(labelsByText), READ_AS_TEXT],
        [BACKTICK]: readsUnpairedRunsAsText(BACKTICK),
      },
    },
  ];
}
