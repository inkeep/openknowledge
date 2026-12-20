import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match.js';
import { describe, expect, test } from 'vitest';
import nextConfig from '../next.config.ts';

async function headersFor(pathname: string): Promise<Map<string, string[]>> {
  const rules = (await nextConfig.headers?.()) ?? [];
  const map = new Map<string, string[]>();
  for (const rule of rules) {
    if (getPathMatch(rule.source)(pathname) === false) continue;
    for (const header of rule.headers) {
      const key = header.key.toLowerCase();
      const values = map.get(key) ?? [];
      values.push(header.value);
      map.set(key, values);
    }
  }
  return map;
}

describe('docs security headers', () => {
  test('disables the X-Powered-By header', () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  test.each(['/', '/docs/get-started/overview', '/docs/changelog', '/download/stable'])(
    'sets baseline hardening headers on %s',
    async (pathname) => {
      const headers = await headersFor(pathname);
      expect(headers.get('x-content-type-options'), 'X-Content-Type-Options').toEqual(['nosniff']);
      expect(headers.get('permissions-policy'), 'Permissions-Policy').toEqual([
        'camera=(), microphone=(), geolocation=()',
      ]);
      expect(headers.get('cross-origin-opener-policy'), 'Cross-Origin-Opener-Policy').toEqual([
        'same-origin',
      ]);
      expect(headers.get('referrer-policy'), 'Referrer-Policy').toEqual([
        'strict-origin-when-cross-origin',
      ]);
    },
  );

  test('keeps legacy share paths restricted to origin-only Referrer-Policy while retaining other hardening headers', async () => {
    const shareHeaders = await headersFor(
      '/d/AWh0dHBzOi8vZ2l0aHViLmNvbS9hY21lL2hhbmRib29rL2Jsb2IvbWFpbi9SRUFETUUubWQ',
    );
    expect(shareHeaders.get('referrer-policy')).toEqual(['origin']);
    expect(shareHeaders.get('x-content-type-options')).toEqual(['nosniff']);
    expect(shareHeaders.get('permissions-policy')).toEqual([
      'camera=(), microphone=(), geolocation=()',
    ]);
    expect(shareHeaders.get('cross-origin-opener-policy')).toEqual(['same-origin']);

    const bareShareHeaders = await headersFor('/d');
    expect(bareShareHeaders.get('referrer-policy')).toEqual(['origin']);
  });

  test('leaves Referrer-Policy on HTML preview documents to the route handler', async () => {
    const previewHeaders = await headersFor(
      '/html-preview/2a695094a2bf610ceb6a4c2174742e6885a755e526ff32ccc6c2856571c2526b',
    );
    expect(previewHeaders.get('x-content-type-options')).toEqual(['nosniff']);
    expect(previewHeaders.has('referrer-policy')).toBe(false);
  });
});
