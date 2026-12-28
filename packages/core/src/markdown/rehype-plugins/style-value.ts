import type { Element } from 'hast';

export function styleValue(el: Element, property: string): string | undefined {
  const { style } = el.properties;
  if (typeof style !== 'string') return undefined;
  const declarations = style.matchAll(new RegExp(`(?:^|;)\\s*${property}\\s*:([^;]*)`, 'gi'));
  return [...declarations].at(-1)?.[1]?.trim().toLowerCase();
}

export function styleKeyword(el: Element, property: string): string | undefined {
  const value = styleValue(el, property);
  return value?.endsWith('!important') ? value.slice(0, -'!important'.length).trimEnd() : value;
}
