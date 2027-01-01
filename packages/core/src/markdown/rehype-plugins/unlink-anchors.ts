import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { decodeHrefAnchor } from '../../utils/resolve-internal-href.ts';
import { INLINE_TAG_VALUE_RE } from '../tag-promotion.ts';
import { isBlank, textOf } from './text-of.ts';

export function tagIn({ properties: { dataTag, href }, children }: Element): string | null {
  if (typeof dataTag !== 'string' || !INLINE_TAG_VALUE_RE.test(dataTag)) return null;
  if (typeof href === 'string' && !decodeHrefAnchor(href).endsWith(`#tag/${dataTag}`)) return null;
  const [name] = children;
  const isNameOnly = children.length === 1 && name.type === 'text' && name.value === `#${dataTag}`;
  return isNameOnly ? name.value : null;
}

export const rehypeUnlinkAnchors: Plugin<[], Root> = () => {
  return (tree) => walk(tree);
};

function walk(parent: Root | Element, heading?: Element): void {
  let previous: Element | undefined;
  for (const child of parent.children) {
    if (isBlank(child)) continue;
    if (child.type === 'element') {
      if (/^h[1-6]$/.test(child.tagName)) {
        walk(child, child);
        previous = child;
        continue;
      }
      if (child.tagName === 'a' && (child.properties.href === undefined || tagIn(child)))
        child.tagName = 'span';
      const target = heading ?? previous;
      if (target && child.tagName === 'a' && isPermalink(child, target)) {
        child.tagName = 'span';
        child.properties = {};
        child.children = [];
      } else walk(child, heading);
    }
    previous = undefined;
  }
}

function isPermalink(link: Element, heading: Element): boolean {
  return (
    leadsTo(heading, link) &&
    link.children.every(isDecoration) &&
    /^(?:#|¶|§|🔗|[\ue000-\uf8ff])?$/.test(textOf(link).replace(/[\s\u200b]/g, ''))
  );
}

function leadsTo(heading: Element, link: Element): boolean {
  const { href, className, title, ariaLabel } = link.properties;
  if (typeof href !== 'string') return false;
  const written = href.includes('#') ? href.slice(href.indexOf('#') + 1) : '';
  if (written === '') return false;
  const { id } = heading.properties;
  if (id) {
    return [written, decodeHrefAnchor(written)].some(
      (anchor) => anchor === id || `user-content-${anchor}` === id,
    );
  }
  return (
    href.startsWith('#') ||
    /permalink|headerlink|hash-link|anchor|link to this heading/i.test(
      `${className} ${title} ${ariaLabel}`,
    )
  );
}

function isDecoration(node: ElementContent): boolean {
  if (node.type === 'text') return true;
  return (
    node.type === 'element' &&
    (node.tagName === 'svg' || (node.tagName === 'span' && node.children.every(isDecoration)))
  );
}
