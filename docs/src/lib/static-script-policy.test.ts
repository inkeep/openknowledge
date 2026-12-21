import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { prerenderedScriptManifest } from './static-script-policy-build.mjs';

const immutable = { initialRevalidateSeconds: false, response: 'complete', compute: 'static' };

describe('the build script policy manifest', () => {
  it.for(['Next', 'Vercel'])(
    'advertises only matching immutable %s outputs',
    (format, { onTestFinished }) => {
      const root = mkdtempSync(join(tmpdir(), 'markdown-twins-'));
      const cwd = join(root, 'docs');
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const put = (path: string, value: unknown) => {
        const file = join(root, 'docs/.next', path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
      };
      const adapter = format === 'Vercel';
      put('BUILD_ID', 'next-id');
      put('server/middleware.js.nft.json', { files: [] });
      if (adapter) {
        put('output/config.json', { routes: [{ middlewarePath: '/proxy' }] });
        put('output/functions/proxy.func/.vc-config.json', {
          handler: 'index.js',
          useWebApi: true,
          filePathMap: {},
        });
      }
      const routes: Record<string, unknown> = {};
      function output(
        route: string,
        ext: string,
        content: string,
        status: number | undefined,
        headers: Record<string, string>,
      ) {
        if (adapter) {
          const fallback = `${basename(route)}.prerender-fallback.${ext}`;
          put(`output/functions${route}.prerender-config.json`, {
            fallback,
            expiration: false,
            initialStatus: status,
            initialHeaders: headers,
          });
          put(`output/functions${dirname(route)}/${fallback}`, content);
        } else {
          put(`server/app${route}.${ext}`, content);
          put(`server/app${route}.meta`, { status, headers });
        }
      }
      const slugs = [
        'changelog/v1.2.3',
        'absent',
        'empty',
        'redirect',
        'failed',
        'dynamic',
        'revalidating',
        'partial',
        'wrong-type',
        'wrong-page',
        'wrong-alternate',
        'default-status',
      ];
      for (const slug of slugs) {
        const url = `https://openknowledge.com/docs/${slug}`;
        const href = slug === 'wrong-alternate' ? `${url}-elsewhere.md` : `${url}.md`;
        const html = `<head><link rel="alternate" type="text/markdown" href="${href}"></head><script src="/_next/static/a.js"></script><script>run()</script>`;
        const headers = {
          'content-type': slug === 'wrong-type' ? 'text/html' : 'text/markdown; charset=utf-8',
          link: `<${slug === 'wrong-page' ? 'https://openknowledge.com/docs/other' : url}>; rel="canonical"`,
        };
        const status = slug === 'failed' ? 404 : slug === 'default-status' ? undefined : 200;
        routes[`/docs/${slug}`] =
          slug === 'redirect' ? { ...immutable, initialStatus: 308 } : immutable;
        routes[`/llms.mdx/${slug}`] =
          slug === 'dynamic'
            ? { initialRevalidateSeconds: 60 }
            : slug === 'revalidating'
              ? { ...immutable, initialRevalidateSeconds: 60 }
              : immutable;
        if (slug === 'partial')
          routes['/docs/partial'] = { ...immutable, response: 'initial', compute: 'resuming' };
        const body = slug === 'empty' ? '' : '# Release';
        output(`/docs/${slug}`, 'html', html, 200, {});
        if (slug !== 'absent') output(`/llms.mdx/${slug}`, 'body', body, status, headers);
      }
      put('prerender-manifest.json', { routes });
      const script = fileURLToPath(new URL('./static-script-policy-build.mjs', import.meta.url));
      execFileSync(process.execPath, [script, 'finalize'], {
        cwd,
        env: adapter ? { VERCEL: '1', VERCEL_DEPLOYMENT_ID: 'deploy-id' } : {},
      });
      const manifest = JSON.parse(
        readFileSync(join(cwd, 'static-script-policy.generated.json'), 'utf8'),
      );
      expect(Object.keys(manifest.routes)).toHaveLength(slugs.length - 1);
      expect(manifest.discovery).toEqual({
        id: adapter ? 'deploy-id' : 'next-id',
        paths: ['/docs/changelog/v1.2.3', '/docs/default-status'],
      });
    },
  );

  it('records paths and exact executable script bytes only from immutable documents', () => {
    const inline = 'self.__next_f.push([0]);\n';
    const hash = createHash('sha256').update(inline).digest('base64');
    const metadata = '<script type="application/ld+json">{"name":"Product docs"}</script>';
    const flight = `<script>${inline.replace('\n', '\r\n')}</script>`;
    const html = `<script src="/vc-ap-9f09/_next/static/chunks/a.js?dpl=123"></script>${flight}${flight}${metadata}`;
    const read = (path: string) =>
      path === '/api/github-stars' ? undefined : { html, status: path === '/docs' ? 308 : 200 };
    const manifest = prerenderedScriptManifest(
      {
        '/landing/macos': immutable,
        '/landing/linux': immutable,
        '/release': { initialRevalidateSeconds: 3600 },
        '/404': { ...immutable, initialStatus: 404 },
        '/_not-found': immutable,
        '/docs': immutable,
        '/docs/partial': { ...immutable, renderingMode: 'PARTIALLY_STATIC' },
        '/d/[encoded]': immutable,
        '/api/github-stars': immutable,
      },
      read,
    );
    expect(manifest).toEqual({
      markdownPaths: [],
      assets: ['/vc-ap-9f09/_next/static/'],
      routes: {
        '/landing/macos': [`'sha256-${hash}'`],
        '/landing/linux': [`'sha256-${hash}'`],
      },
    });
  });

  it('does not authorize scripts from another path or a CDN', () => {
    for (const src of ['/ingest/script.js', 'https://example.test/main.js']) {
      expect(() =>
        prerenderedScriptManifest({ '/': immutable }, () => ({
          html: `<script src="${src}"></script>`,
        })),
      ).toThrow(/Unrecognized external script/);
    }
  });

  it('does not opt in a deployment whose script-enabled srcdoc would inherit the policy', () => {
    const html =
      '<iframe sandbox="allow-scripts" srcdoc="&lt;script&gt;preview()&lt;/script&gt;"></iframe>';
    expect(() =>
      prerenderedScriptManifest({ '/docs/preview': immutable }, () => ({ html }), true),
    ).toThrow(/srcdoc requires isolation/);
  });

  it('accepts chunked inline flight payloads up to 200 hashes and rejects documents above that cap', () => {
    const buildHtml = (count: number) =>
      `<script src="/vc-ap-9f09/_next/static/chunks/a.js"></script>${Array.from(
        { length: count },
        (_, i) => `<script>self.__next_f.push([1,"chunk-${i}"]);</script>`,
      ).join('')}`;
    const manifest = prerenderedScriptManifest({ '/docs/errors': immutable }, () => ({
      html: buildHtml(200),
    }));
    expect(manifest.routes['/docs/errors']).toHaveLength(200);
    expect(() =>
      prerenderedScriptManifest({ '/docs/errors': immutable }, () => ({
        html: buildHtml(201),
      })),
    ).toThrow(/Unexpected script policy shape/);
  });
});
