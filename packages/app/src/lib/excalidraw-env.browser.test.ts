import { expect, test } from 'vitest';

test('a drawing in a page loads its fonts from this site, not from a public host', async () => {
  expect(window.EXCALIDRAW_ASSET_PATH).toBeUndefined();

  await import('@/editor/components/ExcalidrawEmbed');

  expect(window.EXCALIDRAW_ASSET_PATH).toBe('/excalidraw-assets/');
});
