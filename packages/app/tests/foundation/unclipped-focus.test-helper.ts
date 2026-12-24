import { expect } from 'vitest';
import { settleAnimations } from './theme-contrast.test-helper';

type Bounds = Pick<DOMRectReadOnly, 'top' | 'right' | 'bottom' | 'left'>;
type Paint = ReturnType<typeof readPaint>;
type PaintBoundary = { bounds: Bounds; clipX: boolean; clipY: boolean };

function readPaint(element: Element) {
  const style = getComputedStyle(element);
  return {
    shadow: style.boxShadow,
    outline: [style.outlineStyle, style.outlineWidth, style.outlineOffset, style.outlineColor].join(
      ' ',
    ),
  };
}

function ancestors(element: Element): Element[] {
  const elements: Element[] = [];
  for (let current: Element | null = element; current !== null; current = current.parentElement) {
    elements.push(current);
  }
  return elements;
}

function hasInk(color: string): boolean {
  const context = new OffscreenCanvas(1, 1).getContext('2d');
  if (context === null) throw new Error('The browser did not supply a color reader');
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  return context.getImageData(0, 0, 1, 1).data.some((value, index) => index === 3 && value > 0);
}

function shadowBounds(element: Element, shadow: string): Bounds[] {
  if (shadow === 'none') return [];
  const rect = element.getBoundingClientRect();
  return shadow.split(/,(?![^()]*\))/).flatMap((layer) => {
    const color = layer
      .replace(/-?(?:\d*\.)?\d+px/g, '')
      .replace(/\binset\b/g, '')
      .trim();
    if (!hasInk(color)) return [];
    if (layer.includes('inset')) return [rect];
    const [x = 0, y = 0, blur = 0, spread = 0] = Array.from(
      layer.matchAll(/(-?(?:\d*\.)?\d+)px/g),
      (match) => Number(match[1]),
    );
    const extent = Math.max(0, spread + blur);
    return [
      {
        left: rect.left + x - extent,
        right: rect.right + x + extent,
        top: rect.top + y - extent,
        bottom: rect.bottom + y + extent,
      },
    ];
  });
}

function focusBounds(element: Element, before: Paint): Bounds[] {
  const style = getComputedStyle(element);
  const current = readPaint(element);
  const bounds = current.shadow === before.shadow ? [] : shadowBounds(element, current.shadow);
  if (
    current.outline !== before.outline &&
    style.outlineStyle !== 'none' &&
    style.outlineStyle !== 'hidden' &&
    Number.parseFloat(style.outlineWidth) > 0 &&
    hasInk(style.outlineColor)
  ) {
    const rect = element.getBoundingClientRect();
    const extent = Math.max(
      0,
      Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset),
    );
    bounds.push({
      left: rect.left - extent,
      right: rect.right + extent,
      top: rect.top - extent,
      bottom: rect.bottom + extent,
    });
  }
  return bounds;
}

function paintBoundary(element: Element): PaintBoundary | null {
  const style = getComputedStyle(element);
  const containsPaint =
    style.contentVisibility !== 'visible' ||
    style.contain.split(' ').some((value) => ['paint', 'strict', 'content'].includes(value));
  const clipX = containsPaint || style.overflowX !== 'visible';
  const clipY = containsPaint || style.overflowY !== 'visible';
  if (!clipX && !clipY) return null;
  const rect = element.getBoundingClientRect();
  const clipMargin = style.overflowClipMargin.split(' ');
  const marginLength = clipMargin.find((value) => value.endsWith('px'));
  const margin = marginLength === undefined ? 0 : Number.parseFloat(marginLength);
  const borderBox = clipMargin.includes('border-box');
  const contentBox = clipMargin.includes('content-box');
  const inset = (side: string, overflow: string) => {
    const clipsAtPadding = !['visible', 'clip'].includes(overflow);
    return (
      (borderBox && !clipsAtPadding
        ? 0
        : Number.parseFloat(style.getPropertyValue(`border-${side}-width`))) +
      (contentBox && !clipsAtPadding
        ? Number.parseFloat(style.getPropertyValue(`padding-${side}`))
        : 0) -
      (clipsAtPadding ? 0 : margin)
    );
  };
  return {
    bounds: {
      left: rect.left + inset('left', style.overflowX),
      right: rect.right - inset('right', style.overflowX),
      top: rect.top + inset('top', style.overflowY),
      bottom: rect.bottom - inset('bottom', style.overflowY),
    },
    clipX,
    clipY,
  };
}

function clippedEdges(ink: Bounds, { bounds, clipX, clipY }: PaintBoundary): string[] {
  return [
    ...(clipX && ink.left < bounds.left ? ['left'] : []),
    ...(clipX && ink.right > bounds.right ? ['right'] : []),
    ...(clipY && ink.top < bounds.top ? ['top'] : []),
    ...(clipY && ink.bottom > bounds.bottom ? ['bottom'] : []),
  ];
}

export async function expectUnclippedFocus(target: HTMLElement, focus: () => Promise<void>) {
  await document.fonts.ready;
  await expect.poll(() => target.checkVisibility({ contentVisibilityAuto: true })).toBe(true);
  const before = ancestors(target).map((element) => ({ element, paint: readPaint(element) }));
  await focus();
  await expect.element(target).toHaveFocus();
  expect(target.matches(':focus-visible')).toBe(true);
  await settleAnimations();

  const cues = before.flatMap(({ element, paint }) =>
    focusBounds(element, paint).map((bounds) => ({ element, bounds })),
  );
  expect(cues.length, 'Keyboard focus produces a nontransparent shadow or outline').toBeGreaterThan(
    0,
  );
  const clipped = cues.flatMap(({ element, bounds }) =>
    ancestors(element)
      .slice(1)
      .flatMap((ancestor) => {
        const boundary = paintBoundary(ancestor);
        if (boundary === null) return [];
        const edges = clippedEdges(bounds, boundary);
        return edges.length === 0
          ? []
          : [
              {
                owner: element.getAttribute('data-testid') ?? element.tagName,
                ancestor: ancestor.getAttribute('data-sidebar') ?? ancestor.tagName,
                edges,
              },
            ];
      }),
  );
  expect(clipped, 'Every edge of the keyboard focus cue clears ancestor paint clipping').toEqual(
    [],
  );
}
