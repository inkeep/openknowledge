import { describe, expect, test } from 'vitest';
import { sanitizeFilename } from './filename-sanitize.ts';

describe('sanitizeFilename', () => {
  test('strips path separators', () => {
    expect(sanitizeFilename('foo/bar.png')).toBe('foobar.png');
    expect(sanitizeFilename('foo\\bar.png')).toBe('foobar.png');
  });

  test('preserves whitelisted characters (space, dot, dash, underscore)', () => {
    expect(sanitizeFilename('my file (1).png')).toBe('my file _1_.png');
  });

  test('preserves simple alphanumeric names byte-identical', () => {
    expect(sanitizeFilename('screenshot-2024.png')).toBe('screenshot-2024.png');
  });

  test('falls back to "upload" for truly empty name', () => {
    expect(sanitizeFilename('')).toBe('upload');
  });

  test('CJK (Japanese) characters preserved', () => {
    expect(sanitizeFilename('会議メモ.pdf')).toBe('会議メモ.pdf');
  });

  test('CJK (Chinese) characters preserved', () => {
    expect(sanitizeFilename('文件.docx')).toBe('文件.docx');
  });

  test('CJK (Korean) characters preserved', () => {
    expect(sanitizeFilename('문서.pdf')).toBe('문서.pdf');
  });

  test('Arabic characters preserved', () => {
    expect(sanitizeFilename('قصة.pdf')).toBe('قصة.pdf');
  });

  test('Cyrillic characters preserved', () => {
    expect(sanitizeFilename('Проект.docx')).toBe('Проект.docx');
  });

  test('emoji preserved — Finder/macOS ergonomics', () => {
    expect(sanitizeFilename('emoji 🎉.png')).toBe('emoji 🎉.png');
  });

  test('combining marks (Vietnamese tone, Devanagari) preserved', () => {
    expect(sanitizeFilename('ghi chú.pdf')).toBe('ghi chú.pdf');
  });

  test('path-escape attempt ../etc/passwd is flattened — no traversal survives', () => {
    expect(sanitizeFilename('../etc/passwd')).toBe('etcpasswd');
  });

  test('Windows-style path traversal stripped', () => {
    expect(sanitizeFilename('..\\Windows\\System32\\evil.exe')).toBe('WindowsSystem32evil.exe');
  });

  test('null byte stripped', () => {
    expect(sanitizeFilename('foo\x00bar.png')).toBe('foobar.png');
  });

  test('CRLF stripped', () => {
    expect(sanitizeFilename('foo\r\nbar.png')).toBe('foobar.png');
  });

  test('control characters stripped', () => {
    expect(sanitizeFilename('foo\x01\x02\x1fbar.png')).toBe('foobar.png');
  });

  test('DEL (0x7f) stripped', () => {
    expect(sanitizeFilename('foo\x7fbar.png')).toBe('foobar.png');
  });

  test('hidden file leading dot trimmed', () => {
    expect(sanitizeFilename('.env')).toBe('env');
  });

  test('multiple leading dots trimmed', () => {
    expect(sanitizeFilename('...config')).toBe('config');
  });

  test('trailing dots stripped (Windows portability)', () => {
    expect(sanitizeFilename('foo.png...')).toBe('foo.png');
  });

  test('consecutive underscores collapsed', () => {
    expect(sanitizeFilename('foo!!!bar.png')).toBe('foo_bar.png');
  });

  test('dot-only input falls back to upload', () => {
    expect(sanitizeFilename('...')).toBe('upload');
  });

  test('single dot falls back to upload', () => {
    expect(sanitizeFilename('.')).toBe('upload');
  });

  test('long adversarial extension falls back to upload', () => {
    expect(sanitizeFilename(`x.${'a'.repeat(300)}`)).toBe('upload');
  });

  test('pure unsafe-character input falls back to upload', () => {
    expect(sanitizeFilename('!!!')).toBe('upload');
  });

  test('mixed script preserved', () => {
    expect(sanitizeFilename('会議-notes-Проект.pdf')).toBe('会議-notes-Проект.pdf');
  });

  test.each([
    ['a family', '👨‍👩‍👧.png'],
    ['a joined emoji with a skin tone and a heart', 'us 👩🏽‍❤️‍👨🏿.png'],
    ['a rainbow flag', '🏳️‍🌈.png'],
    ['a skin tone', '👍🏽.png'],
    ['a flag after a word', 'flag🇫🇷.png'],
    ['a name that is only a flag', '🇫🇷.png'],
    ['the flag of Scotland', '🏴󠁧󠁢󠁳󠁣󠁴󠁿.png'],
    ['a Persian word with a non-joiner', 'می\u200Cخواهم.pdf'],
    ['a Sinhala word with a joiner', 'ශ්\u200Dරී.pdf'],
    ['a Bengali word with a joiner before its virama', 'র\u200D্যাব.pdf'],
    ['a Khmer word with a non-joiner', '\u1794\u200C\u17CA\u17B8\u1799\u17C2\u179A.pdf'],
    ['an older Malayalam spelling that ends in a joiner', 'അവന്\u200D.pdf'],
  ])('keeps %s as it is', (_kind, name) => {
    expect(sanitizeFilename(name)).toBe(name);
  });

  test.each([
    ['between Latin letters', 'pay\u200Dpal.png', 'pay_pal.png'],
    ['between digits', '1\u200C2.png', '1_2.png'],
    ['at the start', '\u200Dمی.png', 'می.png'],
    ['before the extension', 'pay\u200C.png', 'pay_.png'],
    ['at the end', 'pay\u200C', 'pay_'],
    ['after an emoji that joins nothing', '👨\u200D.png', '👨_.png'],
    ['a non-joiner between emoji', '👨\u200C👩.png', '👨_👩.png'],
    ['doubled', 'می\u200C\u200Cخ.png', 'می\u200C_خ.png'],
    ['beside a character that is replaced', 'می!\u200Cخ.png', 'می_خ.png'],
    ['a tag letter outside a flag', 'a\u{E0067}b.png', 'a_b.png'],
  ])('replaces an invisible character that joins nothing: %s', (_place, name, stored) => {
    expect(sanitizeFilename(name)).toBe(stored);
  });

  test.each([
    ['a family', '👨‍👩‍👧', 18],
    ['a flag', '🇫🇷', 8],
    ['an emoji', '🎉', 4],
  ])('a name that is too long is cut between whole characters: %s', (_kind, emoji, bytes) => {
    const stored = sanitizeFilename(`${emoji.repeat(100)}.png`);
    expect(stored).toBe(`${emoji.repeat(Math.floor(251 / bytes))}.png`);
  });

  test('a long name cut after a non-joiner does not end in it', () => {
    expect(sanitizeFilename(`${'x'.repeat(244)}می\u200Cخواهم.png`)).toBe(
      `${'x'.repeat(244)}می.png`,
    );
  });
});
