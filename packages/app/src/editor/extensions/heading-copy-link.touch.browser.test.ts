import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { expect, onTestFinished, test } from 'vitest';
import { HeadingAnchors } from './heading-anchors';
import { HeadingCopyLink } from './heading-copy-link';

test('on a device without hover the # of a heading takes no space and no taps', () => {
  expect(matchMedia('(hover: none)').matches).toBe(true);
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [StarterKit, HeadingAnchors, HeadingCopyLink.configure({ documentPath: 'a.md' })],
    content: '<h2>Intro</h2>',
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  const link = host.querySelector('h2 .ok-heading-link');
  expect(link).not.toBeNull();
  expect(link?.getClientRects()).toHaveLength(0);
});
