import type { Root as MdastRoot, Paragraph } from 'mdast';

const LINE_BREAKS_ONLY = /^(?:\r?\n)+$/;

function blankLineOffsets(gap: string): number[] {
  if (!LINE_BREAKS_ONLY.test(gap)) return [];
  return Array.from(gap.matchAll(/\n/g), ({ index }) => index + 1).slice(1, -1);
}

export function blankLineParagraphCount(gap: string): number {
  return blankLineOffsets(gap).length;
}

interface InteriorBlankRun {
  beforeChildIndex: number;
  lines: number[];
  offsets: number[];
}

function findInteriorBlankRuns(root: MdastRoot, source: string): InteriorBlankRun[] {
  const runs: InteriorBlankRun[] = [];
  const children = root.children;
  for (let i = 1; i < children.length; i++) {
    const prev = children[i - 1];
    const next = children[i];
    const prevEnd = prev?.position?.end?.offset;
    const prevEndLine = prev?.position?.end?.line;
    const nextStart = next?.position?.start?.offset;
    if (typeof prevEnd !== 'number' || typeof nextStart !== 'number') continue;
    if (typeof prevEndLine !== 'number' || nextStart < prevEnd) continue;
    const offsets = blankLineOffsets(source.slice(prevEnd, nextStart));
    if (offsets.length === 0) continue;
    runs.push({
      beforeChildIndex: i,
      lines: offsets.map((_, j) => prevEndLine + 2 + j),
      offsets: offsets.map((offset) => prevEnd + offset),
    });
  }
  return runs;
}

export function insertInteriorBlankRunParagraphs(root: MdastRoot, source: string): void {
  const runs = findInteriorBlankRuns(root, source);
  if (runs.length === 0) return;
  const out: MdastRoot['children'] = [];
  let runIndex = 0;
  for (let i = 0; i < root.children.length; i++) {
    const run = runs[runIndex];
    if (run && run.beforeChildIndex === i) {
      for (let j = 0; j < run.lines.length; j++) {
        out.push(blankLineParagraph(run.lines[j] as number, run.offsets[j] as number));
      }
      runIndex += 1;
    }
    out.push(root.children[i] as MdastRoot['children'][number]);
  }
  root.children = out;
}

function blankLineParagraph(line: number, offset: number): Paragraph {
  const point = { line, column: 1, offset };
  return { type: 'paragraph', children: [], position: { start: point, end: { ...point } } };
}
