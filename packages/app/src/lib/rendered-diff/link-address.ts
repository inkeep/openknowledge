import { getWikiLinkText } from '@inkeep/openknowledge-core/extensions/wiki-link';
import type { Node as PMNode } from '@tiptap/pm/model';

export function inlineText(node: PMNode): string {
  if (node.type.name !== 'wikiLink') return node.text ?? '';
  const { target, anchor, alias } = node.attrs;
  return getWikiLinkText({ target, anchor, alias });
}

export function linkAddress(node: PMNode): string | undefined {
  if (node.type.name !== 'wikiLink')
    return node.marks.find((mark) => mark.type.name === 'link')?.attrs.href;
  const { target, anchor } = node.attrs;
  return anchor ? `${target}#${anchor}` : target;
}
