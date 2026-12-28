import { tokenizePropertyInlineLinks } from '@inkeep/openknowledge-core/rename-links';

export {
  type PropertyInlineSegment,
  tokenizePropertyInlineLinks,
} from '@inkeep/openknowledge-core/rename-links';

export function hasInlineLinks(text: string): boolean {
  if (!text) return false;
  if (!text.includes('[[') && !text.includes('](') && !/https?:\/\//i.test(text)) return false;
  return tokenizePropertyInlineLinks(text).some((seg) => seg.type !== 'text');
}
