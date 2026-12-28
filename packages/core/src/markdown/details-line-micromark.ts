import type { Code, Construct, Extension, State } from 'micromark-util-types';
import { GUARD_CLOSE, GUARD_OPEN } from './autolink-void-html-guard.ts';
import type { NoteMarks } from './note-line-micromark.ts';

const OPENING_LINE = new RegExp(`^[<${GUARD_OPEN}]details(?:[\\s>${GUARD_CLOSE}]|$)`);
const TAG_START = GUARD_OPEN.charCodeAt(0);
const CLOSING_LINE = new RegExp(`^[<${GUARD_OPEN}]/details[>${GUARD_CLOSE}]\\s*$`);

export function detailsLineSyntax({ noteInWordsAt }: Pick<NoteMarks, 'noteInWordsAt'>): Extension {
  const detailsLine: Construct = {
    name: 'detailsLine',
    tokenize(effects, ok, nok) {
      const { interrupt } = this;
      if (noteInWordsAt(this.now().offset)) return nok;
      let line = '';
      return (code) => {
        effects.enter('content');
        effects.enter('chunkContent', { contentType: 'content' });
        return inLine(code);
      };
      function inLine(code: Code): State | undefined {
        if (code !== null && code >= -2) {
          line += code < 0 ? ' ' : String.fromCodePoint(code);
          effects.consume(code);
          return inLine;
        }
        effects.exit('chunkContent');
        effects.exit('content');
        const endsBlockAbove = CLOSING_LINE.test(line) || (interrupt && OPENING_LINE.test(line));
        return endsBlockAbove ? ok(code) : nok(code);
      }
    },
  };
  return { flow: { [TAG_START]: detailsLine, ['<'.charCodeAt(0)]: detailsLine } };
}
