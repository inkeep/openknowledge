export const CASCADE_OFFSET_PX = 28;

interface CascadeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CascadeInput {
  anchor: { x: number; y: number } | null;
  size: { width: number; height: number };
  workArea: CascadeRect;
}

export function fitIntoWorkArea(rect: CascadeRect, workArea: CascadeRect): CascadeRect {
  const width = Math.min(rect.width, workArea.width);
  const height = Math.min(rect.height, workArea.height);
  return {
    x: Math.min(Math.max(rect.x, workArea.x), workArea.x + workArea.width - width),
    y: Math.min(Math.max(rect.y, workArea.y), workArea.y + workArea.height - height),
    width,
    height,
  };
}

export function cascadeBounds(input: CascadeInput): CascadeRect | null {
  const { anchor, size, workArea } = input;
  if (anchor === null) return null;

  const next = { ...size, x: anchor.x + CASCADE_OFFSET_PX, y: anchor.y + CASCADE_OFFSET_PX };
  const fitted = fitIntoWorkArea(next, workArea);
  if (fitted.x === next.x && fitted.y === next.y) return fitted;

  const corner = { x: workArea.x + CASCADE_OFFSET_PX, y: workArea.y + CASCADE_OFFSET_PX };
  return fitIntoWorkArea({ ...size, ...corner }, workArea);
}
