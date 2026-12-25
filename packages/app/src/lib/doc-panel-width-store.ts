import { localItem } from './browser-storage/web-storage';

export const DEFAULT_DOC_PANEL_WIDTH = 320;
export const MIN_DOC_PANEL_WIDTH = 300;
export const MAX_DOC_PANEL_WIDTH = 600;

const widthItem = localItem('ok-doc-panel-width-v1', {
  per: 'app',
  because: 'a personal layout preference that follows the user into every project',
});

function clamp(px: number): number {
  if (!Number.isFinite(px)) return DEFAULT_DOC_PANEL_WIDTH;
  if (px < MIN_DOC_PANEL_WIDTH) return MIN_DOC_PANEL_WIDTH;
  if (px > MAX_DOC_PANEL_WIDTH) return MAX_DOC_PANEL_WIDTH;
  return Math.round(px);
}

export function readDocPanelWidth(): number {
  return clamp(Number.parseInt(widthItem.read() ?? '', 10));
}

export function writeDocPanelWidth(px: number): void {
  widthItem.write(String(clamp(px)));
}
