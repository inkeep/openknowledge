import type { LinkStyle } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import { replaceHtmlTags } from '@inkeep/openknowledge-core/markdown/raw-html';
import type { ResolvedPos } from '@tiptap/pm/model';
import type { EditorState, Selection } from '@tiptap/pm/state';
import type { MarkInfo } from './extensions/mark-identity.ts';

const BARE_ADDRESS: LinkStyle = 'gfm-autolink';

function isInsideHtmlTag({ parent, parentOffset }: ResolvedPos): boolean {
  if (!parent.inlineContent) return false;
  const textUpTo = (end: number) => parent.textBetween(0, end, ' ', ' ');
  const insides = replaceHtmlTags(
    textUpTo(parent.content.size),
    (tag) => `<${'\0'.repeat(tag.length - 1)}`,
  );
  return insides[textUpTo(parentOffset).length] === '\0';
}

export function cutsHtmlTag({ empty, $from, $to }: Selection): boolean {
  return !empty && (isInsideHtmlTag($from) || isInsideHtmlTag($to));
}

export function isHtmlTagAddress({ doc }: EditorState, { attrs, from }: MarkInfo): boolean {
  return attrs.linkStyle === BARE_ADDRESS && isInsideHtmlTag(doc.resolve(from));
}
