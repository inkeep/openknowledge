import { expect, test } from 'vitest';
import {
  addMetaToken,
  getMetaTitle,
  parsePreviewHeight,
  parsePreviewWidth,
  removeMetaToken,
  setMetaKeyValue,
  setMetaTitle,
  shouldShowPreview,
} from './code-block-meta';

test.each([
  ['html', 'preview', true],
  ['HTML', 'title="a b" preview h=40', true],
  ['xml', 'preview', true],
  ['html', null, false],
  ['html', 'previewer', false],
  ['html', 'Preview', false],
  ['html', 'title="a preview b"', false],
  ['javascript', 'preview', false],
  [null, 'preview', false],
])('a %s block marked %s shows a preview: %s', (language, meta, shows) => {
  expect(shouldShowPreview(language, meta)).toBe(shows);
});

test.each([
  [null, 'preview'],
  ['preview', 'preview'],
  ['foo  preview', 'foo preview'],
  ['title="a  b"', 'title="a  b" preview'],
])('turning the preview on in %s gives %s', (meta, expected) => {
  expect(addMetaToken(meta, 'preview')).toBe(expected);
});

test.each([
  ['preview', null],
  ['foo preview bar', 'foo bar'],
  ['Preview', 'Preview'],
  [null, null],
  ['title=" a  b " preview', 'title=" a  b "'],
  ["title='a  b' preview", "title='a  b'"],
])('turning the preview off in %s gives %s', (meta, expected) => {
  expect(removeMetaToken(meta, 'preview')).toBe(expected);
});

test.each([
  [null, '500px', 'h=500px'],
  ['preview', '500px', 'preview h=500px'],
  ['preview h=40 title="a  b"', '500px', 'preview h=500px title="a  b"'],
  ['h=20 h=40', '500px', 'h=500px'],
  ["preview title=Bob's h=40", '500px', "preview title=Bob's h=500px"],
  ['H=20', '500px', 'H=20 h=500px'],
  ['preview h=40', null, 'preview'],
  ['h=40', null, null],
])('setting the height of %s to %s gives %s', (meta, height, expected) => {
  expect(setMetaKeyValue(meta, 'h', height)).toBe(expected);
});

test.each([
  ['40', '40px'],
  ['12.5', '12.5px'],
  ['400px', '400px'],
  ['80VH', '80vh'],
  ['50%', '50%'],
  ['tall', null],
  ['40foo', null],
  ['', null],
  ['0', null],
  ['0.0vh', null],
])('a preview size written as %s is %s', (written, size) => {
  expect(parsePreviewHeight(`preview h=${written} w=7`)).toBe(size);
  expect(parsePreviewWidth(`preview h=7 w=${written}`)).toBe(size);
});

test('the first of two heights counts, and no height is none', () => {
  expect(parsePreviewHeight('h=20 h=40')).toBe('20px');
  expect(parsePreviewHeight('preview')).toBeNull();
  expect(parsePreviewHeight(null)).toBeNull();
});

test.each([
  [null, 'my Title', 'title="my Title"'],
  ['preview title="old" h=300px', 'new', 'title="new" preview h=300px'],
  ["title='old'", 'new', 'title="new"'],
  ['title=old', 'new', 'title="new"'],
  ['title= title="a" title="b" preview', 'new', 'title="new" preview'],
  ['subtitle="kept"', 'new', 'title="new" subtitle="kept"'],
  ['data-title=x', 'new', 'title="new" data-title=x'],
  ['title="old" data-title="a b"', null, 'data-title="a b"'],
  ['preview title="old" h=300px', null, 'preview h=300px'],
  ['title="old"', null, null],
  ['title="old"', '', 'title=""'],
  [
    'caption="GET /books?title=Emma" title="old" preview',
    'new',
    'title="new" caption="GET /books?title=Emma" preview',
  ],
  ['title=old link=/books?by=x&title=Emma preview', null, 'link=/books?by=x&title=Emma preview'],
  [null, 'a "b"\nc', 'title="a bc"'],
])('titling %s with %j gives %s', (meta, title, expected) => {
  expect(setMetaTitle(meta, title)).toBe(expected);
});

test.each([
  ['{title="app.js"}', 'app.js'],
  ['{1,3},title="app.js"', 'app.js'],
  ['data-title="not this"', null],
  ['data-title=other title=mine', 'mine'],
])('the title in %s is %s', (meta, title) => {
  expect(getMetaTitle(meta)).toBe(title);
});

test.each(['my Title', ' a  b ', ''])('the title "%s" reads back as written', (title) => {
  expect(getMetaTitle(setMetaTitle('preview h=300px', title))).toBe(title);
});
