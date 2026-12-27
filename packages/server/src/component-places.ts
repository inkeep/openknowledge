export function sourceAsWritten({ attrs }: { readonly attrs?: Record<string, unknown> }): string {
  const { sourceDirty, sourceRaw } = attrs ?? {};
  return sourceDirty === false && typeof sourceRaw === 'string' ? sourceRaw : '';
}

const BEFORE_WORDS = /^(?:[\s>]|[-*+]\s|\d+[.)]\s|\[[ xX]\]\s)*/;

const wordsIn = (line: string): string => line.replace(BEFORE_WORDS, '').trimEnd();

interface LinesRead {
  readonly next: Map<string, LinesRead>;
  shorter: LinesRead | undefined;
  longestComponent: number;
}

const linesRead = (): LinesRead => ({ next: new Map(), shorter: undefined, longestComponent: 0 });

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
    read.longestComponent = lines.length;
  }
  const reads = [start];
  for (const { next, shorter } of reads) {
    for (const [line, read] of next) {
      read.shorter = readOn(shorter, line) ?? start;
      read.longestComponent ||= read.shorter.longestComponent;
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
  const lineStarts: number[] = [];
  let read = start;
  let lineStart = 0;
  for (const line of text.split('\n')) {
    lineStarts.push(lineStart);
    lineStart += line.length + 1;
    read = readOn(read, wordsIn(line)) ?? start;
    if (read.longestComponent > 0)
      furthestEnds[lineStarts[lineStarts.length - read.longestComponent]] = lineStart;
  }
  for (let at = 1; at < furthestEnds.length; at += 1)
    furthestEnds[at] = Math.max(furthestEnds[at - 1], furthestEnds[at]);
  return (from, to) => furthestEnds[Math.min(to, furthestEnds.length) - 1] > from;
}
