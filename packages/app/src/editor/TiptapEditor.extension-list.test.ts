import { expect, onTestFinished, test } from 'vitest';
import { buildSeededPatternDProvider, fakeClipboard } from './pattern-d-provider.test-helper';
import { buildExtensionList } from './TiptapEditor';

test('links, images, components and sidebar drops resolve from the page they are on', () => {
  const { documentPath, provider, cleanup } = buildSeededPatternDProvider('nested/folder/page');
  onTestFinished(cleanup);

  const extensions = buildExtensionList({ provider, clipboard: fakeClipboard, ctorStart: 0 });
  const pathOf = (name: string): unknown =>
    extensions.find((extension) => extension.name === name)?.options.documentPath;

  for (const name of [
    'link',
    'wikiLink',
    'jsxComponent',
    'jsxInline',
    'imageReference',
    'sidebarDropInsert',
  ])
    expect(pathOf(name), name).toBe(documentPath);
});
