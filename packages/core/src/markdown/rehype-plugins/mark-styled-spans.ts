import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { styleValue } from './style-value.ts';

const MARK_TAGS = ['strong', 'em', 'del', 'u'] as const;

type MarkTag = (typeof MARK_TAGS)[number];

const TAGS_SHOWING: Readonly<Record<MarkTag, ReadonlySet<string>>> = {
  strong: new Set(['b', 'button', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'th']),
  em: new Set(['button', 'em', 'i', 'mark']),
  del: new Set(['button', 'del', 's', 'strike']),
  u: new Set(['a', 'button', 'ins', 'u']),
};

export const rehypeMarkStyledSpans: Plugin<[], Root> = () => {
  return (tree) => {
    markText(tree, new Set(), new Set());
  };
};

function markText(
  parent: Root | Element,
  styled: ReadonlySet<MarkTag>,
  shown: ReadonlySet<MarkTag>,
): void {
  parent.children = (parent.children as ElementContent[]).map((child) => {
    if (child.type === 'element') {
      const shownInside = new Set(
        MARK_TAGS.filter((tag) => shown.has(tag) || TAGS_SHOWING[tag].has(child.tagName)),
      );
      markText(child, marksOfSpan(child, styled), shownInside);
      return child;
    }
    if (child.type !== 'text' || child.value.trim() === '') return child;
    return MARK_TAGS.filter(
      (tag) => styled.has(tag) && !shown.has(tag),
    ).reduceRight<ElementContent>(
      (content, tagName) => ({ type: 'element', tagName, properties: {}, children: [content] }),
      child,
    );
  });
}

export function marksOfSpan(el: Element, outer: ReadonlySet<MarkTag>): ReadonlySet<MarkTag> {
  if (el.tagName !== 'span' || el.properties.style === undefined) return outer;
  if (styleValue(el, 'display') === 'inline !important') return outer;
  const marks = new Set(outer);
  const set = (mark: MarkTag, isOn: boolean) => (isOn ? marks.add(mark) : marks.delete(mark));
  const weight = styleValue(el, 'font-weight');
  if (weight && weight !== 'inherit') set('strong', /^(?:bold|bolder|[7-9]\d\d)\b/.test(weight));
  const slant = styleValue(el, 'font-style');
  if (slant && slant !== 'inherit') set('em', /^(?:italic|oblique)\b/.test(slant));
  const lines = styleValue(el, 'text-decoration-line') ?? styleValue(el, 'text-decoration') ?? '';
  if (/\bline-through\b/.test(lines)) marks.add('del');
  if (/\bunderline\b/.test(lines)) marks.add('u');
  return marks;
}
