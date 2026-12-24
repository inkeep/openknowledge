import { expect } from 'vitest';
import { userEvent } from 'vitest/browser';

function paintedFocusFeatures(element: HTMLElement) {
  const style = getComputedStyle(element);
  return {
    outline:
      style.outlineStyle === 'none' || Number.parseFloat(style.outlineWidth) === 0
        ? 'none'
        : `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
    border:
      style.borderTopStyle === 'none' || style.borderTopWidth === '0px'
        ? 'none'
        : `${style.borderTopStyle} ${style.borderTopWidth} ${style.borderTopColor}`,
    shadow: style.boxShadow,
  };
}

function sidesWhereAnAncestorCutsTheOutline(element: HTMLElement): string[] {
  const style = getComputedStyle(element);
  const reach = Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth);
  const box = element.getBoundingClientRect();
  const cut = new Set<string>();
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    const parentStyle = getComputedStyle(parent);
    const clip = parent.getBoundingClientRect();
    if (parentStyle.overflowX !== 'visible') {
      if (box.left - reach < clip.left + Number.parseFloat(parentStyle.borderLeftWidth) - 0.5)
        cut.add('left');
      if (box.right + reach > clip.right - Number.parseFloat(parentStyle.borderRightWidth) + 0.5)
        cut.add('right');
    }
    if (parentStyle.overflowY !== 'visible') {
      if (box.top - reach < clip.top + Number.parseFloat(parentStyle.borderTopWidth) - 0.5)
        cut.add('top');
      if (box.bottom + reach > clip.bottom - Number.parseFloat(parentStyle.borderBottomWidth) + 0.5)
        cut.add('bottom');
    }
  }
  return [...cut];
}

export async function expectFocusMark(
  control: HTMLElement,
  reach: () => Promise<void>,
): Promise<void> {
  const name = control.getAttribute('aria-label') ?? control.textContent ?? '';
  const unfocused = paintedFocusFeatures(control);
  expect(document.activeElement, name).not.toBe(control);
  await reach();
  await expect.element(control).toHaveFocus();
  expect(control.matches(':focus-visible'), name).toBe(true);
  const focused = paintedFocusFeatures(control);
  expect(focused, name).not.toEqual(unfocused);
  if (matchMedia('(forced-colors: active)').matches) {
    expect(unfocused.outline, name).toBe('none');
    expect(focused.outline, name).not.toBe('none');
    expect(sidesWhereAnAncestorCutsTheOutline(control), `${name}: sides cut off`).toEqual([]);
  }
}

export async function expectTabReachesEachWithFocusMark(
  controls: readonly HTMLElement[],
): Promise<void> {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  for (const control of controls) await expectFocusMark(control, () => userEvent.tab());
}
