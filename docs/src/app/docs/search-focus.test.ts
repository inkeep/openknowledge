import { afterEach, expect, test, vi } from 'vitest';
import { focusOpener } from './search-focus';

class LegacyElement {
  shadowRoot = null;
  constructor(
    private readonly page: { activeElement: unknown },
    private readonly boxes: number,
  ) {}
  getClientRects() {
    return Array.from({ length: this.boxes });
  }
  closest() {
    return null;
  }
  matches() {
    return false;
  }
  focus() {
    this.page.activeElement = this;
  }
}

function legacyPage() {
  const page = {
    activeElement: null as unknown,
    body: {},
    querySelectorAll: () => [],
  };
  vi.stubGlobal('document', page);
  vi.stubGlobal('HTMLElement', LegacyElement);
  vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible' }));
  return page;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test('focus returns to the opener in a browser without checkVisibility', () => {
  const page = legacyPage();
  const opener = new LegacyElement(page, 1);
  expect('checkVisibility' in opener).toBe(false);

  focusOpener(opener as unknown as HTMLElement, null);

  expect(page.activeElement).toBe(opener);
});

test('an opener with no rendered box falls back to Ask AI in a browser without checkVisibility', () => {
  const page = legacyPage();
  const hidden = new LegacyElement(page, 0);
  const ask = new LegacyElement(page, 1);

  focusOpener(hidden as unknown as HTMLElement, ask as unknown as HTMLButtonElement);

  expect(page.activeElement).toBe(ask);
});
