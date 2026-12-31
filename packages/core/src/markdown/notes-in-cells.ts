import { Fragment, type Mark, type Node as PmNode, type Schema } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';

const SIGNS_IN_A_COMMENT = /([{}`[\]<$]+|%{2,})/;
const SIGNS_IN_A_NOTE = /([{}`[\]<$]+|%{2,}|(?<=--!?)>)/;
const LONE_SIGNS =
  /([`$]+|\{(?![^{}]*\})|(?<!\{[^{}]*)\}|\[(?![^[\]]*\])|(?<!\[[^[\]]*)\]|<(?!!--|[^<>]*>))/g;
const COMMENTS_IN_BRACES = /\{\s*\/\*.*?\*\/\s*\}/gs;

function withEscapedSigns(text: string, marks: readonly Mark[], signs: RegExp, schema: Schema) {
  const escaped = schema.marks.escapeMark.create().addToSet(marks);
  return text
    .split(signs)
    .flatMap((run, i) => (run ? [schema.text(run, i % 2 ? escaped : marks)] : []));
}

function isHtmlComment(note: Mark): boolean {
  return note.attrs.sourceForm === 'html';
}

function signsIn(note: Mark | undefined): RegExp {
  if (!note) return LONE_SIGNS;
  return isHtmlComment(note) ? SIGNS_IN_A_COMMENT : SIGNS_IN_A_NOTE;
}

function isWrittenAsItStands({ attrs, type }: Mark): boolean {
  const isAddress = attrs.linkStyle === 'autolink' || attrs.linkStyle === 'gfm-autolink';
  return type.spec.code === true || type.name === 'sourceLiteral' || isAddress;
}

function textInLines({ marks: own, text = '', type }: PmNode, note: Mark): PmNode[] {
  const { schema } = type;
  const marks = note.addToSet(own);
  const wordsOf = (line: string) =>
    line && own.some(isWrittenAsItStands)
      ? [schema.text(line, marks)]
      : withEscapedSigns(line, marks, signsIn(note), schema);
  return text
    .split('\n')
    .flatMap((line, i) =>
      i > 0 ? [schema.nodes.hardBreak.create(), ...wordsOf(line)] : wordsOf(line),
    );
}

function isLineEnd(node: PmNode | null | undefined): boolean {
  return !node || node.type.name === 'hardBreak';
}

function apartFromSigns(words: readonly PmNode[], note: Mark): PmNode[] {
  if (isHtmlComment(note)) return [...words];
  const blank = note.type.schema.text(' ', [note]);
  return words.flatMap((node, i) => {
    if (isLineEnd(node)) return [node];
    const start = isLineEnd(words[i - 1]) ? [blank] : [];
    return [...start, node, ...(isLineEnd(words[i + 1]) ? [blank] : [])];
  });
}

function sourceInLines(source: string, schema: Schema, note?: Mark): PmNode[] {
  return source.split('\n').map((line) => {
    if (!line.trim()) return schema.nodes.paragraph.create();
    const words = note && isHtmlComment(note) ? line.trimStart() : line;
    const indent = line.slice(0, line.length - words.length);
    const written = withEscapedSigns(words, note ? [note] : [], signsIn(note), schema);
    return schema.nodes.paragraph.create(null, [
      ...(indent ? [schema.text(indent)] : []),
      ...(note ? apartFromSigns(written, note) : written),
    ]);
  });
}

function wordsInLines(content: Fragment, note: Mark): PmNode[] {
  const isLineOfBlanks = (node: PmNode, i: number) =>
    node.isText &&
    !node.text?.trim() &&
    isLineEnd(content.maybeChild(i - 1)) &&
    isLineEnd(content.maybeChild(i + 1));
  const words = content.content.flatMap((node, i) => {
    if (isLineEnd(node)) return [node];
    if (isLineOfBlanks(node, i)) return [];
    return node.isText ? textInLines(node, note) : [node.mark(note.addToSet(node.marks))];
  });
  return apartFromSigns(words, note);
}

function blocksInLines(content: Fragment, notes: Iterator<Mark>, note?: Mark): PmNode[] {
  return content.content.flatMap((block) => {
    const { attrs, type } = block;
    const isNote = type.name === 'commentBlock';
    if (isNote) return blocksInLines(block.content, notes, note ?? notes.next().value);
    if (type.spec.code) return sourceInLines(block.textContent, type.schema, note);
    if (note && type.name === 'thematicBreak') {
      return sourceInLines(attrs.sourceRaw ?? '---', type.schema, note);
    }
    if (note && type.name === 'jsxComponent') {
      return sourceInLines(attrs.sourceRaw, type.schema, note);
    }
    if (block.inlineContent) {
      return [note ? block.copy(Fragment.fromArray(wordsInLines(block.content, note))) : block];
    }
    return [block.copy(Fragment.fromArray(blocksInLines(block.content, notes, note)))];
  });
}

interface CellWords {
  readonly all: string;
  readonly texts: readonly { node: PmNode; pos: number; at: number }[];
  readonly notes: readonly { sourceForm: string; at: number }[];
}

function wordsBesideNotes(cell: PmNode): CellWords {
  const texts: { node: PmNode; pos: number; at: number }[] = [];
  const notes: { sourceForm: string; at: number }[] = [];
  let all = '';
  cell.descendants((node, pos) => {
    if (node.type.name === 'commentBlock') {
      notes.push({ sourceForm: node.attrs.sourceForm, at: all.length });
      return false;
    }
    if (node.isText) texts.push({ node, pos, at: all.length });
    all += node.text ?? '';
    return true;
  });
  return { all, texts, notes };
}

function withLoneSignsEscaped(cell: PmNode, { all, texts }: CellWords): PmNode {
  const escaped = cell.type.schema.marks.escapeMark.create();
  const comments = [...all.matchAll(COMMENTS_IN_BRACES)];
  const isInComment = (at: number) =>
    comments.some(({ 0: { length }, index }) => at >= index && at < index + length);
  const change = new Transform(cell);
  for (const { node, pos, at } of texts) {
    if (node.marks.some(isWrittenAsItStands)) continue;
    for (const { 0: sign, index } of node.text?.matchAll(LONE_SIGNS) ?? []) {
      if (!isInComment(at + index)) {
        change.addMark(pos + index, pos + index + sign.length, escaped);
      }
    }
  }
  return change.doc;
}

function notesAsWritten({ all, notes }: CellWords, { marks: { comment } }: Schema): Mark[] {
  const besidePercentSigns = all.includes('%%');
  const isBehindOpenComment = (at: number) => {
    const before = all.slice(0, at);
    const isOpen = before.lastIndexOf('<!--') > before.lastIndexOf('-->');
    return isOpen && (!besidePercentSigns || all.includes('-->', at));
  };
  return notes.map(({ sourceForm, at }) => {
    if (isBehindOpenComment(at)) return comment.create({ sourceForm: 'percent' });
    return comment.create({ sourceForm: besidePercentSigns ? 'html' : sourceForm });
  });
}

export function withNotesInLines(cell: PmNode): PmNode {
  const words = wordsBesideNotes(cell);
  if (words.notes.length === 0) return cell;
  const notes = notesAsWritten(words, cell.type.schema).values();
  const { content } = withLoneSignsEscaped(cell, words);
  return cell.copy(Fragment.fromArray(blocksInLines(content, notes)));
}
