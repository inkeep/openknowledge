const MAX_PREVIEW_HEIGHT_PX = 5000;
const WIDTH_ROUNDING_PX = 1;

interface ReservedFrame {
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly style: { minHeight: string };
}

export function reserveMeasuredHeight(
  frame: ReservedFrame,
): (measured: { readonly width?: unknown; readonly height?: unknown }) => void {
  let width = frame.clientWidth;
  let closestOffset = Number.POSITIVE_INFINITY;

  return ({ height, width: measuredWidth }) => {
    if (
      typeof measuredWidth !== 'number' ||
      Math.abs(measuredWidth - frame.clientWidth) > WIDTH_ROUNDING_PX ||
      typeof height !== 'number' ||
      !Number.isFinite(height) ||
      height <= 0
    )
      return;
    if (width !== frame.clientWidth) {
      width = frame.clientWidth;
      closestOffset = Number.POSITIVE_INFINITY;
      frame.style.minHeight = '';
    }
    const offset = Math.abs(measuredWidth - width);
    if (offset > closestOffset) return;
    if (offset < closestOffset) {
      closestOffset = offset;
      frame.style.minHeight = '';
    }
    const measured = Math.min(Math.ceil(height), MAX_PREVIEW_HEIGHT_PX);
    if (measured > frame.clientHeight) frame.style.minHeight = `${measured}px`;
  };
}
