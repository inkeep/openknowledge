import * as Y from 'yjs';
import { shareWaitingSpelling } from './waiting-spelling.ts';

export type NamedDocument = Y.Doc & { readonly name: string };

export class StageDocument extends Y.Doc {
  readonly name: string;

  constructor(name: string, live: Y.Doc) {
    super();
    this.name = name;
    shareWaitingSpelling(live, this);
  }
}
