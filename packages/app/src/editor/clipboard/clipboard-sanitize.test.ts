import { describe, expect, test } from 'vitest';
import {
  classifyUrlPortability,
  convertCssColors,
  isDangerousEventHandlerAttr,
  isSafeWalkerUrl,
  isSrcsetSafe,
  sanitizeEmbeddedUrlValue,
  sanitizeStyleAttrValue,
} from './clipboard-sanitize.ts';

const RUNS_CODE_OR_READS_THIS_COMPUTER = [
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  ' javascript:alert(1)',
  '\tjavascript:alert(1)',
  '\n  javascript:alert(1)',
  'vbscript:msgbox',
  'file:///etc/passwd',
  'data:text/html,<script>',
  'data:image/svg+xml,<svg onload=alert(1)>',
  'data:image/png;base64,iVBOR',
  'blob:https://example.com/uuid',
  'chrome-extension://aabb/script.js',
  'moz-extension://aabb/script.js',
  'view-source:https://example.com',
  'zoommtg://example',
];

describe('an address that may not leave in copied HTML', () => {
  test.each(RUNS_CODE_OR_READS_THIS_COMPUTER)('%j', (url) => {
    expect(isSafeWalkerUrl(url)).toBe(false);
    expect(classifyUrlPortability(url)).toMatchObject({ portable: false });
  });
});

describe('an address that may leave, and works anywhere', () => {
  test.each([
    'https://example.com/x',
    'HTTPS://EXAMPLE.COM/path',
    'https://example.com:8443/path',
    'http://1.2.3.4/x',
    'https://[2001:4860:4860::8888]:8080/x.jpg',
    'mailto:user@example.com',
    'tel:+15551234567',
    'sms:+15551234567',
    'ftp://example.com/x',
    '#section',
    '   #section',
  ])('%j', (url) => {
    expect(isSafeWalkerUrl(url)).toBe(true);
    expect(classifyUrlPortability(url)).toEqual({ portable: true });
  });
});

describe('an address that works only on this computer, network or brain', () => {
  test.each([
    'photo.png',
    './photo.jpg',
    '../foo/bar.md',
    '/foo/bar',
    '//cdn.example.com/logo.svg',
    '?q=1',
    '',
    '   ',
    'http://localhost/x',
    'https://LocalHost:3000/api',
    'http://localhost./x',
    'http://foo.bar.localhost/x',
    'http://127.0.0.1/x',
    'http://10.0.0.1/x',
    'http://172.16.0.1/x',
    'http://192.168.1.1/x',
    'http://169.254.1.1/x',
    'http://100.64.0.1/x',
    'http://0.0.0.0/x',
    'http://[::1]/x',
    'http://[fc00::1]/x',
    'http://[fe80::1]/x',
  ])('%j', (url) => {
    expect(isSafeWalkerUrl(url)).toBe(true);
    expect(classifyUrlPortability(url)).toMatchObject({ portable: false });
  });
});

test.each([
  ['one.png 1x, https://a.example/img 480w', true],
  ['safe.jpg 1x,  ,safe2.jpg 2x', true],
  ['safe.jpg 1x, javascript:alert(1) 2x', false],
  ['javascript:alert(1) 1x, safe.jpg 2x', false],
])('a list of image addresses is as safe as its worst one: %s', (srcset, safe) => {
  expect(isSrcsetSafe(srcset)).toBe(safe);
});

test.each([
  ['Link: javascript:alert(1)', 'Link: [blocked]'],
  ['a file:///etc/passwd b vbscript:x c', 'a [blocked] b [blocked] c'],
  ['Link: https://example.com or /relative', 'Link: https://example.com or /relative'],
  ['Status:active Severity:high', 'Status:active Severity:high'],
])('a label keeps its words and loses unsafe addresses: %s', (label, copied) => {
  expect(sanitizeEmbeddedUrlValue(label)).toBe(copied);
});

test.each([
  ['onclick', true],
  ['ONERROR', true],
  ['on', false],
  ['class', false],
])('an attribute named %s runs code: %s', (name, runs) => {
  expect(isDangerousEventHandlerAttr(name)).toBe(runs);
});

test.each([
  ["background: url('javascript:alert(1)')", ''],
  ['color: red; background-image: url( vbscript:x )', ''],
  ['content: url(data:text/html,<script>)', ''],
  ['width: expression(alert(1))', ''],
  ['color: red; padding: 4px', 'color: red; padding: 4px'],
  [
    'background-image: url(https://example.com/a.png)',
    'background-image: url(https://example.com/a.png)',
  ],
])('a style that could run code is dropped whole: %s', (style, copied) => {
  expect(sanitizeStyleAttrValue(style)).toBe(copied);
});

describe('colors are written so that older apps can read them', () => {
  test.each([
    ['oklch(0.627955 0.257683 29.2339)', 'rgb(255, 0, 0)'],
    ['oklab(0.86644 -0.233888 0.179498)', 'rgb(0, 255, 0)'],
    ['OKLCH(1 0 0)', 'rgb(255, 255, 255)'],
    ['oklch(0 none none)', 'rgb(0, 0, 0)'],
    ['oklch(100% 0 0 / 50%)', 'rgba(255, 255, 255, 0.5)'],
    ['oklch(1 0 0 / 0.06)', 'rgba(255, 255, 255, 0.06)'],
    ['color(srgb 1 0.5 0)', 'rgb(255, 128, 0)'],
    ['color(srgb 1 1 1 / 0.5)', 'rgba(255, 255, 255, 0.5)'],
    [
      '1px solid oklch(0 0 0), 2px solid oklch(1 0 0)',
      '1px solid rgb(0, 0, 0), 2px solid rgb(255, 255, 255)',
    ],
    ['rgba(255, 0, 0, 0.5)', 'rgba(255, 0, 0, 0.5)'],
    ['oklch(garbage)', 'oklch(garbage)'],
  ])('%s', (value, copied) => {
    expect(convertCssColors(value)).toBe(copied);
  });

  test.each(['lab(50 10 -20)', 'lch(50 30 240)', 'oklch(0.9 0.4 30)'])('%s', (value) => {
    expect(convertCssColors(value)).toMatch(
      /^rgb\((\d{1,2}|1\d\d|2[0-4]\d|25[0-5])(, (\d{1,2}|1\d\d|2[0-4]\d|25[0-5])){2}\)$/,
    );
  });
});
