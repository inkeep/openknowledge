import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { prerenderedScriptManifest } from './static-script-policy-build.mjs';

vi.mock('node:fs', () => ({ readFileSync: vi.fn() }));

const knownHost = 'docs-preview.example.test';
const connect = "connect-src 'self'";
const hash = `'sha256-${createHash('sha256').update('fixture').digest('base64')}'`;

beforeEach(() => {
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('OK_PUBLIC_CSP_MODE', undefined);
  vi.stubEnv('OK_PUBLIC_CONNECT_CSP_MODE', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

function manifest(mode: 'report-only' | 'enforce') {
  return JSON.stringify({
    ...prerenderedScriptManifest({ '/docs/known': { initialRevalidateSeconds: false } }, () => ({
      html: '<script src="/vc-ap-123abc/_next/static/a.js"></script><script>fixture</script>',
    })),
    deploymentHosts: [knownHost],
    mode,
  });
}

async function responseFor(host: string, pathname = '/docs/known') {
  const { applyPublicHtmlPolicy } = await import('./static-script-policy');
  const response = new Headers();
  applyPublicHtmlPolicy(response, new Headers({ host }), pathname, connect);
  return response;
}

test('composes script and connect directives in one reporting field', async () => {
  vi.mocked(readFileSync).mockReturnValue(manifest('report-only'));
  const response = await responseFor(knownHost);
  const assets = `https://${knownHost}/vc-ap-123abc/_next/static/`;
  expect(response.get('Content-Security-Policy-Report-Only')).toBe(
    `${connect}; script-src ${assets} ${hash}; worker-src ${assets} blob:`,
  );
  expect(response.get('Content-Security-Policy')).not.toContain('script-src ');
});

test('does not silently omit enforced script policy for an unmatched deployment host', async () => {
  vi.mocked(readFileSync).mockReturnValue(manifest('enforce'));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const response = await responseFor('unlisted.example.test');
  expect(response.get('Content-Security-Policy')).toContain("script-src 'none'");
  expect(response.get('Content-Security-Policy-Report-Only')).toBe(connect);
  await responseFor('unlisted.example.test');
  expect(error).toHaveBeenCalledTimes(1);
});

test('an unusable hosted manifest is visible and fails closed in enforcement mode', async () => {
  vi.stubEnv('OK_PUBLIC_CSP_MODE', 'enforce');
  vi.mocked(readFileSync).mockReturnValue('{"mode":"enforce"}');
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const response = await responseFor(knownHost);
  expect(response.get('Content-Security-Policy')).toContain("script-src 'none'");
  expect(error).toHaveBeenCalledOnce();
});

test('enforces all 200 distinct hashes of a maximal flight manifest within a 12 KiB CSP byte budget', async () => {
  const scripts = Array.from({ length: 200 }, (_, i) => `self.__next_f.push([1,"chunk-${i}"]);`);
  const expected = scripts.map(
    (script) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`,
  );
  const html = `<script src="/vc-ap-123abc/_next/static/a.js"></script>${scripts
    .map((script) => `<script>${script}</script>`)
    .join('')}`;
  vi.mocked(readFileSync).mockReturnValue(
    JSON.stringify({
      ...prerenderedScriptManifest({ '/docs/errors': { initialRevalidateSeconds: false } }, () => ({
        html,
      })),
      deploymentHosts: [knownHost],
      mode: 'enforce',
    }),
  );
  const response = await responseFor(knownHost, '/docs/errors');
  const policy = response.get('Content-Security-Policy') ?? '';
  expect(new Set(policy.match(/'sha256-[A-Za-z0-9+/]{43}='/g))).toEqual(new Set(expected));
  expect(Buffer.byteLength(policy, 'utf8')).toBeLessThan(12288);
});
