import { FileText, Film, FolderOpen, Image, Volume2 } from 'lucide-react';
import { expect, test } from 'vitest';
import { getFileIcon, mentionPathToDescriptor } from './file-icons.ts';

test.each([
  [{ kind: 'folder' }, FolderOpen],
  [{ kind: 'page' }, FileText],
  [{ kind: 'file' }, FileText],
  [{ kind: 'asset', mediaKind: 'image' }, Image],
  [{ kind: 'asset', mediaKind: 'video' }, Film],
  [{ kind: 'asset', mediaKind: 'audio' }, Volume2],
  [{ kind: 'asset', mediaKind: 'pdf' }, FileText],
  [{ kind: 'asset', mediaKind: null, assetExt: 'png' }, FileText],
  [{ kind: 'asset', assetExt: '.PNG' }, Image],
  [{ kind: 'asset', assetExt: 'csv' }, FileText],
] as const)('%j has its own icon', (entry, icon) => {
  expect(getFileIcon(entry)).toBe(icon);
});

test.each([
  ['specs/foo', { kind: 'folder' }, FolderOpen],
  ['a.b/foo', { kind: 'folder' }, FolderOpen],
  ['specs/foo/SPEC.md', { kind: 'page' }, FileText],
  ['doc.mdx', { kind: 'page' }, FileText],
  ['docs/diagram.PNG', { kind: 'asset', assetExt: 'png' }, Image],
  ['clip.mp4', { kind: 'asset', assetExt: 'mp4' }, Film],
  ['song.mp3', { kind: 'asset', assetExt: 'mp3' }, Volume2],
])('a mention of %s is shown as %j', (path, entry, icon) => {
  expect(mentionPathToDescriptor(path)).toEqual(entry);
  expect(getFileIcon(mentionPathToDescriptor(path))).toBe(icon);
});
