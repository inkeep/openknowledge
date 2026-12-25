import { expect, test } from 'vitest';
import { pickInsertShape } from './index';

test.each([
  ['jsx-img', ['photo.png', 'diagram.svg', 'snap.jpg', 'avatar.webp', 'PHOTO.PNG']],
  ['jsx-video', ['clip.mp4', 'reel.webm', 'demo.mov', 'preview.m4v', 'master.mkv', 'Clip.MP4']],
  [
    'jsx-audio',
    ['song.mp3', 'voice.wav', 'pod.ogg', 'clip.m4a', 'master.flac', 'jingle.aac', 'vox.opus'],
  ],
  ['jsx-file', ['draft.pdf', 'archive.zip', 'report.docx', 'data.csv', 'budget.xlsx', 'A.PDF']],
  ['wiki-link', ['notes.md', 'notes.mdx', 'NOTES.MD']],
  ['markdown-link', ['mystery.xyz', 'README']],
])('is %s for %j', (kind, names) => {
  expect(names.map((name) => [name, pickInsertShape(name).kind])).toEqual(
    names.map((name) => [name, kind]),
  );
});
