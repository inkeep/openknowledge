import { assert, expect } from 'vitest';
import { rgba } from '../../../tests/foundation/theme-contrast.test-helper';

export function highlightStyle(element: Element, name: string): CSSStyleDeclaration {
  return getComputedStyle(element, `::highlight(${name})`);
}

export function markedElements(name: string): Element[] {
  const elements = [...(CSS.highlights.get(name) ?? [])].map(({ startContainer }) => {
    assert(startContainer.parentElement);
    return startContainer.parentElement;
  });
  expect(elements, `${name} marks something`).not.toEqual([]);
  return elements;
}

export function isTinted(element: Element, name: string): boolean {
  return rgba(highlightStyle(element, name).backgroundColor)[3] > 0;
}

export function expectMarksTinted(resting: string, active: string): void {
  const tintsOf = (name: string) =>
    markedElements(name).map((element) => {
      expect(isTinted(element, name), `${name} on "${element.textContent}"`).toBe(true);
      return highlightStyle(element, name).backgroundColor;
    });
  const activeTints = tintsOf(active);
  for (const tint of tintsOf(resting)) expect(activeTints).not.toContain(tint);
}
