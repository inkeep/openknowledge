import type { Construct, Extension, State } from 'micromark-util-types';
import { VFileMessage } from 'vfile-message';
import { eachConstruct } from './single-pass-text-syntax.ts';

const SPARE_REREADS = 2 ** 17;
const REREADS_PER_CHARACTER = 8;

function readsAsTextWhenBroken(construct: Construct): Construct {
  let furthest = -1;
  let reread = 0;
  return {
    ...construct,
    tokenize(effects, ok, nok) {
      let settled = false;
      const settle =
        (next: State): State =>
        (code) => {
          settled = true;
          return next(code);
        };
      let state = construct.tokenize.call(this, effects, settle(ok), settle(nok));
      const step: State = (code) => {
        const { offset } = this.now();
        if (offset > furthest) furthest = offset;
        else reread += 1;
        if (reread > SPARE_REREADS + REREADS_PER_CHARACTER * furthest) return nok(code);
        let next: State | undefined;
        try {
          next = state(code);
        } catch (error) {
          if (settled || !(error instanceof VFileMessage)) throw error;
          return nok(code);
        }
        if (settled || next === undefined) return next;
        state = next;
        return step;
      };
      return step;
    },
  };
}

export function forgivingSyntax(syntax: Extension): Extension {
  return {
    ...syntax,
    flow: eachConstruct(syntax.flow, readsAsTextWhenBroken),
    text: eachConstruct(syntax.text, readsAsTextWhenBroken),
  };
}
