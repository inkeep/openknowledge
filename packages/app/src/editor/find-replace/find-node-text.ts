import { getWikiLinkText } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { componentTexts } from '../component-texts';
import { getCachedMentionPerson } from '../mentions/mention-discovery';
import { MENTION_TRIGGER_CHARS } from '../mentions/mention-trigger-chars';
import type { FindNodeText } from './find-types';

export const findRenderedNodeText: FindNodeText = (node) => {
  if (node.type.name === 'wikiLink') {
    const { alias, target, anchor } = node.attrs;
    return [{ target: 'atom', text: getWikiLinkText({ alias, target, anchor }) }];
  }
  if (node.type.name === 'tag' && node.attrs.value) {
    return [{ target: 'atom', text: `#${node.attrs.value}` }];
  }
  if (node.type.name === 'hardBreak') return [{ target: 'atom', text: ' ' }];
  if (node.type.name === 'userMention') {
    const name = getCachedMentionPerson(String(node.attrs.userId))?.displayName;
    return name ? [{ target: 'atom', text: name, searchPrefixes: MENTION_TRIGGER_CHARS }] : [];
  }
  if (node.type.name !== 'jsxComponent') return [];
  return componentTexts(node).map((shown) => ({ target: 'prop', ...shown }));
};
