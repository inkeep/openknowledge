import { getExtensionField } from '@tiptap/core';
import { isAllowedUri as defaultLinkValidator } from '@tiptap/extension-link';
import { assert, describe, expect, test } from 'vitest';
import { LinkFidelity } from './link-fidelity.ts';

const opts = LinkFidelity.options;
const acceptsUri = (url: string) =>
  opts.isAllowedUri(url, {
    defaultValidate: (candidate) => Boolean(defaultLinkValidator(candidate, opts.protocols)),
    protocols: opts.protocols,
    defaultProtocol: opts.defaultProtocol,
  });

describe('LinkFidelity.isAllowedUri — allowlist posture', () => {
  test('accepts every scheme in SAFE_URL_SCHEMES', () => {
    expect(acceptsUri('https://example.com')).toBe(true);
    expect(acceptsUri('http://example.com')).toBe(true);
    expect(acceptsUri('mailto:user@example.com')).toBe(true);
    expect(acceptsUri('tel:+15551234567')).toBe(true);
    expect(acceptsUri('ftp://files.example.com')).toBe(true);
    expect(acceptsUri('sms:+15551234567?body=hi')).toBe(true);
  });

  test('accepts relative URLs (resolve to https: against placeholder base)', () => {
    expect(acceptsUri('/abs/path')).toBe(true);
    expect(acceptsUri('./sibling')).toBe(true);
    expect(acceptsUri('../parent')).toBe(true);
    expect(acceptsUri('#fragment')).toBe(true);
    expect(acceptsUri('?q=1')).toBe(true);
    expect(acceptsUri('plain/path')).toBe(true);
  });

  test('rejects script-execution schemes', () => {
    expect(acceptsUri('javascript:alert(1)')).toBe(false);
    expect(acceptsUri('JAVASCRIPT:alert(1)')).toBe(false);
    expect(acceptsUri('JaVaScRiPt:alert(1)')).toBe(false);
    expect(acceptsUri('vbscript:msgbox(1)')).toBe(false);
  });

  test('rejects data: URIs (HTML / image / arbitrary)', () => {
    expect(acceptsUri('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(acceptsUri('data:image/png;base64,iVBOR')).toBe(false);
  });

  test('rejects local-resource schemes', () => {
    expect(acceptsUri('file:///etc/passwd')).toBe(false);
    expect(acceptsUri('blob:https://example.com/abc')).toBe(false);
  });

  test('fail-closed on novel/unknown schemes', () => {
    expect(acceptsUri('intent://foo')).toBe(false);
    expect(acceptsUri('view-source:https://example.com')).toBe(false);
    expect(acceptsUri('chrome-extension://abc')).toBe(false);
    expect(acceptsUri('moz-extension://abc')).toBe(false);
    expect(acceptsUri('ws://example.com')).toBe(false);
    expect(acceptsUri('wss://example.com')).toBe(false);
  });

  test.each(['ftps://files.example.com', 'callto:+15551234567', 'cid:part1@example.com'])(
    'rejects %s, which the Link extension accepts by default',
    (url) => {
      expect(defaultLinkValidator(url)).toBeTruthy();
      expect(acceptsUri(url)).toBe(false);
    },
  );
});

describe('LinkFidelity autolink gating — isAllowedUri is the sole allowlist', () => {
  test('shouldAutoLink admits everything, leaving isAllowedUri as the only gate', () => {
    expect(acceptsUri('https://example.com')).toBe(true);
    expect(acceptsUri('javascript:alert(1)')).toBe(false);
    expect(acceptsUri('file:///etc/passwd')).toBe(false);
    expect(acceptsUri('/relative')).toBe(true);
    expect(opts.shouldAutoLink('https://example.com')).toBe(true);
    expect(opts.shouldAutoLink('javascript:alert(1)')).toBe(true);
  });

  test('the deprecated validate option is inherited, never redeclared as a second gate', () => {
    const own = LinkFidelity.config.addOptions?.call({
      name: LinkFidelity.name,
      // @ts-expect-error -- the simulated parent has no options so an own validate declaration is observable.
      parent: () => ({}),
    });
    assert(own);
    expect('validate' in own).toBe(false);
    expect('isAllowedUri' in own).toBe(true);
    expect('shouldAutoLink' in own).toBe(true);
  });
});

describe('LinkFidelity refuses to build against no parent', () => {
  test('addOptions throws rather than returning an option set with no Link defaults', () => {
    expect(() =>
      LinkFidelity.config.addOptions?.call({ name: LinkFidelity.name, parent: undefined }),
    ).toThrow(/must be derived from the Link extension/);
  });

  test('addAttributes throws rather than spreading undefined over the attribute map', () => {
    expect(() =>
      LinkFidelity.config.addAttributes?.call({
        name: LinkFidelity.name,
        options: opts,
        storage: LinkFidelity.storage,
        parent: undefined,
      }),
    ).toThrow(/must be derived from the Link extension/);
  });

  test('addAttributes keeps the inherited attributes when a parent is present', () => {
    const attrs = getExtensionField(LinkFidelity, 'addAttributes', {
      name: LinkFidelity.name,
      options: opts,
      storage: LinkFidelity.storage,
    })?.();
    assert(attrs);
    expect('href' in attrs).toBe(true);
    expect('linkStyle' in attrs).toBe(true);
  });
});
