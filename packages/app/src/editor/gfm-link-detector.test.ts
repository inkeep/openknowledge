import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { detectGfmLinkToken } from './gfm-link-detector';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

function linkOnceSaved(token: string) {
  const text = markdown.parse(token).content?.[0]?.content?.[0];
  const link = text?.marks?.find((mark) => mark.type === 'link');
  return link ? { href: link.attrs?.href, text: text?.text } : null;
}

test.each([
  ['https://example.com', 'https://example.com'],
  ['HTTPS://Example.com', 'HTTPS://Example.com'],
  ['http://example.com', 'http://example.com'],
  ['http://localhost', 'http://localhost'],
  ['http://localhost:5174/#/doc', 'http://localhost:5174/#/doc'],
  ['http://127.0.0.1:8080/x', 'http://127.0.0.1:8080/x'],
  ['https://en.wikipedia.org/wiki/Foo_(bar)', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
  ['https://例え.jp', 'https://例え.jp'],
  ['https://bücher.de/straße', 'https://bücher.de/straße'],
  ['https://ab\u200Ccd.ex\u200Cample', 'https://ab\u200Ccd.ex\u200Cample'],
  ['www.example.com', 'http://www.example.com'],
  ['WWW.Example.com', 'http://WWW.Example.com'],
  ['www.例え.jp', 'http://www.例え.jp'],
  ['www.a_b.example.com', 'http://www.a_b.example.com'],
  ['a@b.com', 'mailto:a@b.com'],
  ['a.b@c.co.uk', 'mailto:a.b@c.co.uk'],
  ['a@b_c.com', 'mailto:a@b_c.com'],
])('"%s" becomes a link as it is typed, the same as once saved', (text, href) => {
  expect(detectGfmLinkToken(text)).toEqual({ href, text });
  expect(linkOnceSaved(text)).toEqual({ href, text });
});

test.each([
  ['https://example.com.', 'https://example.com'],
  ['https://example.com)', 'https://example.com'],
  ['https://example.com/{name}.', 'https://example.com/{name}'],
  ['https://example.com/{a(b)}.', 'https://example.com/{a(b)}'],
  ['https://пример.рф.', 'https://пример.рф'],
])('"%s" is a link up to its punctuation, the same as once saved', (token, href) => {
  expect(detectGfmLinkToken(token)).toEqual({ href, text: href });
  expect(linkOnceSaved(token)).toEqual({ href, text: href });
});

test.each([
  'example.com',
  'a.io',
  'AGENTS.md',
  'package.json',
  'localhost:5173',
  'v1.2.3',
  '192.168.1.1',
  'http://foo_bar',
  'https://foo_bar.com',
  'ftp://files.example.com',
  'a@b.c_',
  'user@host.com-',
  'a@b.co1',
])('"%s" stays text, the same as once saved', (token) => {
  expect(detectGfmLinkToken(token)).toBeNull();
  expect(linkOnceSaved(token)).toBeNull();
});

test('nothing is no link', () => {
  expect(detectGfmLinkToken('')).toBeNull();
});
