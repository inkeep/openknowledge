export function sourceAsWritten({ attrs }: { readonly attrs?: Record<string, unknown> }): string {
  const { sourceDirty, sourceRaw } = attrs ?? {};
  return sourceDirty === false && typeof sourceRaw === 'string' ? sourceRaw : '';
}

const BEFORE_WORDS = /^(?:[\s>]|[-*+]\s|\d+[.)]\s|\[[ xX]\]\s)*/;

const wordsIn = (line: string): string => line.replace(BEFORE_WORDS, '').trimEnd();

const lengthBeforeWords = (line: string): number => BEFORE_WORDS.exec(line)?.[0].length ?? 0;

interface LinesRead {
  readonly next: Map<string, LinesRead>;
  shorter: LinesRead | undefined;
  longest: { readonly lines: number; readonly beforeWords: number } | undefined;
}

const linesRead = (): LinesRead => ({ next: new Map(), shorter: undefined, longest: undefined });

function readOn(read: LinesRead | undefined, line: string): LinesRead | undefined {
  for (let from = read; from !== undefined; from = from.shorter) {
    const next = from.next.get(line);
    if (next !== undefined) return next;
  }
  return undefined;
}

function readerOf(components: readonly string[]): LinesRead {
  const start = linesRead();
  for (const component of components) {
    const lines = component.split('\n');
    let read = start;
    for (const line of lines.map(wordsIn)) {
      const next = read.next.get(line) ?? linesRead();
      read.next.set(line, next);
      read = next;
    }
    const beforeWords = Math.max(lengthBeforeWords(component), read.longest?.beforeWords ?? 0);
    read.longest = { lines: lines.length, beforeWords };
  }
  const reads = [start];
  for (const { next, shorter } of reads) {
    for (const [line, read] of next) {
      read.shorter = readOn(shorter, line) ?? start;
      read.longest ??= read.shorter.longest;
      reads.push(read);
    }
  }
  return start;
}

export function placesOfComponents(
  text: string,
  components: readonly string[],
): (from: number, to: number) => boolean {
  const start = readerOf(components);
  const furthestEnds = new Uint32Array(text.length + 1);
  const lines: { readonly start: number; readonly words: number }[] = [];
  let read = start;
  let lineStart = 0;
  for (const line of text.split('\n')) {
    lines.push({ start: lineStart, words: lineStart + lengthBeforeWords(line) });
    lineStart += line.length + 1;
    read = readOn(read, wordsIn(line)) ?? start;
    if (read.longest === undefined) continue;
    const first = lines[lines.length - read.longest.lines];
    furthestEnds[Math.max(first.start, first.words - read.longest.beforeWords)] = lineStart;
  }
  for (let at = 1; at < furthestEnds.length; at += 1)
    furthestEnds[at] = Math.max(furthestEnds[at - 1], furthestEnds[at]);
  return (from, to) => furthestEnds[Math.min(to, furthestEnds.length) - 1] > from;
}
