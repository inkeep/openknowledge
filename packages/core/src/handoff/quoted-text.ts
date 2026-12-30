import { randomUUID } from '../utils/random-uuid.ts';

const REWRITTEN = [
  { found: /\B@/g, written: '&#64;', means: '`@`' },
  { found: /\$(?=\d*[A-Za-z_:\]-])/g, written: '&#36;', means: '`$`' },
  { found: /!(?=`)/g, written: '&#33;', means: 'an exclamation mark' },
  { found: /<(?=\/context)/gi, written: '&lt;', means: '`<`' },
] as const;

interface RewrittenText {
  readonly text: string;
  readonly standsFor: string | undefined;
}

export interface QuotedText {
  readonly marker: string;
  readonly block: string;
  readonly standsFor: string | undefined;
}

export function rewriteForAgent(text: string): RewrittenText {
  const standsFor: string[] = [];
  let rewritten = text;
  for (const { found, written, means } of REWRITTEN) {
    const next = rewritten.replace(found, written);
    if (next !== rewritten) standsFor.push(`\`${written}\` stands for ${means}`);
    rewritten = next;
  }
  return {
    text: rewritten,
    standsFor: standsFor.length === 0 ? undefined : standsFor.join(', '),
  };
}

export function nameForAgent(name: string): string {
  const { text, standsFor } = rewriteForAgent(name);
  return standsFor === undefined ? text : `${text} (where ${standsFor})`;
}

export function quoteForAgent(text: string, kind: string): QuotedText {
  const marker = `${kind}-${randomUUID().slice(0, 8)}`;
  const { text: quoted, standsFor } = rewriteForAgent(text);
  return { marker, block: `${marker}\n${quoted}\n${marker}`, standsFor };
}
