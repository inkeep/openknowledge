import { MarkdownManager } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { sharedExtensions } from '../extensions/shared';
import { buildMediaJsxNodeData } from './index.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

test.each([
  ['jsx-img', 'img', '/photo.png'],
  ['jsx-video', 'video', '/clip.mp4'],
  ['jsx-audio', 'audio', '/song.mp3'],
] as const)(
  'a dropped %s is saved as <%s> with its address alone, and reads back as one',
  (kind, tag, src) => {
    const saved = mdManager.serialize({ type: 'doc', content: [buildMediaJsxNodeData(kind, src)] });

    expect(saved.trim()).toBe(`<${tag} src="${src}" />`);
    expect(mdManager.parse(saved).content?.[0]).toMatchObject({
      type: 'jsxComponent',
      attrs: { componentName: tag, props: { src } },
    });
  },
);
