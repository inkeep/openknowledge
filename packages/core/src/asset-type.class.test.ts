import { describe, expect, test } from 'vitest';
import {
  ASSET_CLASS_PROBE_BYTES,
  assetClassOfBytes,
  cloudAssetClassFor,
  cloudAssetContentType,
  GENERIC_ASSET_CLASS,
  isTypelessAssetClass,
  SKILL_FILE_ASSET_EXT,
  SNIFF_HEAD_BYTES,
  TEXT_ASSET_CLASS,
  TEXT_KIND_PROBE_BYTES,
} from './asset-type.ts';

const utf8 = (text: string) => new TextEncoder().encode(text);

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89,
]);
const LEGACY_OFFICE = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
const LATIN1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);

function withNulAt(length: number, offset: number): Uint8Array {
  const bytes = new Uint8Array(length).fill(0x61);
  bytes[offset] = 0;
  return bytes;
}

function cutAtProbeBoundary(): Uint8Array {
  const euro = utf8('€');
  const bytes = new Uint8Array(TEXT_KIND_PROBE_BYTES - 1 + euro.byteLength).fill(0x61);
  bytes.set(euro, TEXT_KIND_PROBE_BYTES - 1);
  return bytes.subarray(0, TEXT_KIND_PROBE_BYTES);
}

describe('the server-chosen class of a non-empty file comes from its bytes', () => {
  test.each([
    ['PNG bytes keep their recognised class', PNG, 'png'],
    [
      'an SVG document keeps the svg class',
      utf8('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      'svg',
    ],
    [
      'text that a client calls a PNG is text',
      utf8('just words, not an image\n'),
      TEXT_ASSET_CLASS,
    ],
    ['an HTML page is text', utf8('<!doctype html><script>alert(1)</script>'), TEXT_ASSET_CLASS],
    ['XML that is not SVG is text', utf8('<?xml version="1.0"?><plist></plist>'), TEXT_ASSET_CLASS],
    ['a JavaScript file is text', utf8('export const a = () => 1;\n'), TEXT_ASSET_CLASS],
    ['a shell script is text', utf8('#!/bin/sh\necho hi\n'), TEXT_ASSET_CLASS],
    ['a UTF-8 character cut at the probe boundary is text', cutAtProbeBoundary(), TEXT_ASSET_CLASS],
    ['a recognised kind the cloud does not list is generic', LEGACY_OFFICE, GENERIC_ASSET_CLASS],
    ['Latin-1 text is generic', LATIN1, GENERIC_ASSET_CLASS],
    [
      'a NUL in the last probed byte is generic',
      withNulAt(TEXT_KIND_PROBE_BYTES, TEXT_KIND_PROBE_BYTES - 1),
      GENERIC_ASSET_CLASS,
    ],
  ])('%s', async (_label, bytes, expected) => {
    expect(await assetClassOfBytes(bytes)).toBe(expected);
    expect(await cloudAssetClassFor('upload.png', bytes)).toBe(expected);
  });

  test('the probe covers both the signature sniff and the text check', () => {
    expect(ASSET_CLASS_PROBE_BYTES).toBeGreaterThanOrEqual(SNIFF_HEAD_BYTES);
    expect(ASSET_CLASS_PROBE_BYTES).toBeGreaterThanOrEqual(TEXT_KIND_PROBE_BYTES);
  });
});

const SVG_ELEMENT = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
const XML_LINE = '<?xml version="1.0" encoding="UTF-8"?>\n';
const ENTITY_LINES = Array.from(
  { length: 12 },
  (_, index) => `<!ENTITY ns_${index} "http://ns.example.com/${index}/">`,
).join('\n');

describe('an SVG is recognised by the first element of its bytes, whatever comes before it', () => {
  test.each([
    ['a comment', `<!-- Logo by Example, MIT -->\n${SVG_ELEMENT}`],
    ['a comment longer than 256 bytes', `<!--${' licence'.repeat(60)} -->${SVG_ELEMENT}`],
    ['a byte order mark and a comment', `\uFEFF<!-- c -->${SVG_ELEMENT}`],
    [
      'a DOCTYPE without an XML line',
      `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${SVG_ELEMENT}`,
    ],
    [
      'an XML line, a comment and a DOCTYPE with entities',
      `${XML_LINE}<!-- c -->\n<!DOCTYPE svg [\n${ENTITY_LINES}\n]>\n${SVG_ELEMENT}`,
    ],
    [
      'an XML line and a stylesheet line',
      `${XML_LINE}<?xml-stylesheet href="a.css"?>${SVG_ELEMENT}`,
    ],
    ['an XML line and a line for one editor', `${XML_LINE}<?editor grid="on"?>${SVG_ELEMENT}`],
    ['a namespace prefix', `${XML_LINE}<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>`],
    ['another prefix', '<!-- c --><ns0:svg xmlns:ns0="http://www.w3.org/2000/svg"/>'],
  ])('after %s', async (_label, text) => {
    expect(await assetClassOfBytes(utf8(text))).toBe('svg');
  });

  test.each([
    ['an HTML page with an svg further down', `<!doctype html><html><body>${SVG_ELEMENT}`],
    ['an HTML page that starts with a comment', `<!-- saved --><html><body>${SVG_ELEMENT}`],
    ['an HTML page whose first element is an svg', `<!DOCTYPE html>${SVG_ELEMENT}`],
    ['XHTML with an svg inside', `${XML_LINE}<html xmlns="x"><body>${SVG_ELEMENT}`],
    ['XML that mentions an svg in a comment', `${XML_LINE}<!-- ${SVG_ELEMENT} --><plist/>`],
    ['a PHP file that prints an svg', `<?php echo 1; ?>${SVG_ELEMENT}`],
    ['a PHP file with a comment before it', `<!-- c --><?php echo 1; ?>${SVG_ELEMENT}`],
    ['a component whose name starts with svg', '<svg-icon name="logo"></svg-icon>'],
    ['a fragment with the prefix svg', '<!-- c --><svg:metadata xmlns:svg="x"/>'],
    ['prose that quotes an svg', `Paste this: ${SVG_ELEMENT}`],
    ['a comment that never ends', `<!-- ${SVG_ELEMENT}`],
    ['a comment with nothing after it', '<!-- just a note -->\n'],
  ])('and %s stays text', async (_label, text) => {
    expect(await assetClassOfBytes(utf8(text))).toBe(TEXT_ASSET_CLASS);
  });
});

describe('an empty file is classed by its name', () => {
  test.each([
    ['notes.txt', 'txt'],
    ['photo.png', 'png'],
    ['diagram.svg', 'svg'],
    ['Makefile', TEXT_ASSET_CLASS],
    ['scripts/run.sh', TEXT_ASSET_CLASS],
    ['index.html', TEXT_ASSET_CLASS],
    ['.gitignore', TEXT_ASSET_CLASS],
  ])('%s is %s', async (name, expected) => {
    expect(await cloudAssetClassFor(name, new Uint8Array(0))).toBe(expected);
  });
});

test('the typeless classes name no file type and stamp octet-stream', () => {
  for (const assetClass of [TEXT_ASSET_CLASS, GENERIC_ASSET_CLASS, SKILL_FILE_ASSET_EXT]) {
    expect(isTypelessAssetClass(assetClass)).toBe(true);
    expect(cloudAssetContentType(assetClass)).toBe('application/octet-stream');
  }
  expect(['png', 'txt', 'svg', 'pdf'].some(isTypelessAssetClass)).toBe(false);
});
