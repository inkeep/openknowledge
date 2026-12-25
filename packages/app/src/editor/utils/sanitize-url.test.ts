import { describe, expect, test } from 'vitest';
import { sanitizeComponentProps } from './sanitize-url';

describe('what a component of the page receives', () => {
  test.each([
    'https://example.com/a?b=c#d',
    'http://example.com',
    'mailto:a@b.com',
    'tel:+1-800-555-1212',
    'sms:+15551234567',
    'ftp://files.example.com/x',
    '//cdn.example.com/lib.js',
    '/docs/foo',
    './sibling',
    '../up',
    '#section',
    'path/with:colon',
    'query?x:y=1',
    '',
  ])('the address %j as it is', (href) => {
    const props = { href, title: 'Note: hello', external: true };
    expect(sanitizeComponentProps(props)).toBe(props);
  });

  test.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' javascript:alert(1) ',
    'java\nscript:alert(1)',
    'vbscript:MsgBox(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:image/png;base64,XXXX',
    'file:///etc/passwd',
    'chrome://settings',
  ])('"#" in place of the address %j, and everything beside it', (href) => {
    expect(sanitizeComponentProps({ href, src: '/ok.png', title: 'Hello' })).toEqual({
      href: '#',
      src: '/ok.png',
      title: 'Hello',
    });
  });

  test.each([
    'href',
    'src',
    'action',
    'formAction',
    'formaction',
    'poster',
    'cite',
    'data',
    'manifest',
    'background',
    'ping',
    'xlinkHref',
    'xlinkActuate',
    'xlinkRole',
    'xlinkArcrole',
    'xlinkShow',
    'url',
    'link',
  ])('no script address in %s', (name) => {
    expect(sanitizeComponentProps({ [name]: 'javascript:alert(1)' })).toEqual({ [name]: '#' });
  });

  test.each([
    'dangerouslySetInnerHTML',
    'dangerouslysetinnerhtml',
    'onClick',
    'onMouseDown',
    'onerror',
    'ONDRAG',
    'ref',
    'key',
    'defaultValue',
    'defaultChecked',
    '__proto__',
    'constructor',
    'prototype',
  ])('no %s, at the top or inside a value', (name) => {
    const hostile: Record<string, unknown> = JSON.parse(`{"title":"safe","${name}":"alert(1)"}`);
    const props = sanitizeComponentProps({ items: [hostile], nested: hostile });
    expect(Object.keys(sanitizeComponentProps(hostile))).toEqual(['title']);
    expect(props).toEqual({ items: [{ title: 'safe' }], nested: { title: 'safe' } });
  });

  test('a prop that is only called "on"', () => {
    const props = { on: true, title: 'safe' };
    expect(sanitizeComponentProps(props)).toBe(props);
  });

  test.each([
    { style: 'color: red; padding: 4px', becomes: { style: 'color: red; padding: 4px' } },
    { style: 'background: url(javascript:alert(1))', becomes: { style: '' } },
    { style: "background: URL( 'data:text/html,x')", becomes: { style: '' } },
    { style: 'width: expression(alert(1))', becomes: { style: '' } },
    { style: `color: red;${' '.repeat(10_000)}`, becomes: { style: '' } },
    { style: { background: 'url(javascript:alert(1))' }, becomes: {} },
  ])('the style $style as $becomes', ({ style, becomes }) => {
    expect(sanitizeComponentProps({ style })).toEqual(becomes);
  });

  test('no script address however deep it sits, and the good ones beside it', () => {
    expect(
      sanitizeComponentProps({
        sections: [
          { url: 'https://ok.example.com', title: 'good' },
          { rows: [{ cells: [{ meta: { href: 'vbscript:msgbox', label: 'x' } }] }] },
        ],
      }),
    ).toEqual({
      sections: [
        { url: 'https://ok.example.com', title: 'good' },
        { rows: [{ cells: [{ meta: { href: '#', label: 'x' } }] }] },
      ],
    });
  });
});
