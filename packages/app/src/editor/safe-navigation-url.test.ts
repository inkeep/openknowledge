import { expect, test } from 'vitest';
import { isSafeNavigationUrl } from './safe-navigation-url';

test.each([
  'http://example.com/path',
  'https://example.com/a?b=1#c',
  'mailto:hi@example.com',
  'tel:+15555551234',
])('%s may be opened', (url) => {
  expect(isSafeNavigationUrl(url)).toBe(true);
});

test.each([
  'javascript:alert(1)',
  'JAVASCRIPT:alert(1)',
  '  javascript:alert(1)  ',
  'java\nscript:alert(1)',
  'java\tscript:alert(1)',
  '\u0001javascript:alert(1)',
  "javascript:fetch('/api/admin/reset',{method:'POST'})",
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  'file:///etc/passwd',
  'ws://example.com/socket',
  'blob:https://example.com/abc',
  '',
  '/path',
  './doc.md',
  'documentPath',
  '#anchor',
  'not a valid url at all',
  'http:// with space.com',
])('%j may not be opened', (url) => {
  expect(isSafeNavigationUrl(url)).toBe(false);
});
