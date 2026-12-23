import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withMicrofrontends } from '@vercel/microfrontends/next/config';
import { createMDX } from 'fumadocs-mdx/next';
import type { NextConfig } from 'next';
import { collectionPath } from './collection-path';
import { MARKDOWN_TWIN_SUFFIXES, markdownRewrites } from './src/lib/markdown-routes';

const RENAMED_PAGES = [
  ['/docs/features/comments', '/docs/features/editor#comments'],
  ['/docs/app/comments', '/docs/features/editor#comments'],
  ['/docs/features/folder-sync', '/docs/app/folder-sync'],
  ['/docs/features/share', '/docs/teams/share-a-page'],
  ['/docs/features/skills/cloud-projects', '/docs/features/skills/cloud-brains'],
  ['/docs/reference/what-open-knowledge-writes', '/docs/reference/what-openknowledge-writes'],
  ['/docs/reference/components/toggle', '/docs/reference/components/accordion'],
  ['/docs/reference/cloud-cli', '/docs/reference/cli'],
] as const;

function pageRedirects(source: string, destination: string, permanent = false) {
  const [markdownBase] = destination.split('#');
  return [
    { source, destination, permanent },
    { source: `${source}/`, destination, permanent },
    ...MARKDOWN_TWIN_SUFFIXES.map((suffix) => ({
      source: `${source}${suffix}`,
      destination: `${markdownBase}${suffix}`,
      permanent,
    })),
  ];
}

const CLOUD_GUIDES = '/docs/get-started/overview#cloud';
const isolated = process.env.OK_DOCS_BUILD_PROFILE;

const nextConfig: NextConfig = {
  env: {
    OK_DOCS_BUILD_PROFILE: isolated ?? '',
    NEXT_PUBLIC_POSTHOG_KEY: process.env.NEXT_PUBLIC_POSTHOG_KEY ?? '',
  },
  reactStrictMode: true,
  agentRules: false,
  poweredByHeader: false,
  reactCompiler: {
    panicThreshold: 'all_errors',
  },
  turbopack: {
    resolveAlias: { 'docs-collection': collectionPath },
    root: fileURLToPath(new URL('..', import.meta.url)),
  },
  experimental: {
    agentUpgrade: false,
    // UPSTREAM(vercel/next.js#99579): Vercel restores the previous build's .next/cache into every build and a failed build never replaces it, so a Turbopack cache that runs next build out of memory fails every later build.
    turbopackFileSystemCacheForBuild: false,
  },
  skipTrailingSlashRedirect: true,
  // WARN: Next strips rsc from normalized proxy requests; the CSP filter needs the raw Flight header.
  skipProxyUrlNormalize: true,
  async rewrites() {
    return {
      beforeFiles: markdownRewrites(),
      afterFiles: isolated
        ? []
        : [
            {
              source: '/ingest/array/:token(phc_[A-Za-z0-9]+)/config',
              destination: 'https://us-assets.i.posthog.com/array/:token/config',
            },
            {
              source: '/ingest/:endpoint(e|s|flags)/',
              destination: 'https://us.i.posthog.com/:endpoint/',
            },
            {
              source: '/ingest/i/v0/e/',
              destination: 'https://us.i.posthog.com/i/v0/e/',
            },
          ],
    };
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          ...(isolated ? [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }] : []),
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        ],
      },
      {
        source: '/:path((?!(?:d|html-preview)(?:/|$)).*)',
        headers: [{ key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' }],
      },
      {
        source: '/d/:token*',
        headers: [{ key: 'Referrer-Policy', value: 'origin' }],
      },
    ];
  },
  async redirects() {
    return [
      ...pageRedirects('/docs/features/cloud-brains', CLOUD_GUIDES),
      ...pageRedirects('/docs/features/cloud-projects', CLOUD_GUIDES),
      ...RENAMED_PAGES.flatMap(([source, destination]) => pageRedirects(source, destination)),
      ...pageRedirects('/docs/contribute/translations', '/docs/help/troubleshooting#report-a-bug'),
      ...['/docs/plugins/okf', '/docs/workflows/supporting-open-knowledge-format'].flatMap(
        (source) =>
          pageRedirects(source, '/docs/reference/local-host-upgrade#editor-and-brain-settings'),
      ),
      { source: '/docs', destination: '/docs/get-started/overview', permanent: false },
      { source: '/docs/', destination: '/docs/get-started/overview', permanent: false },
      { source: '/docs/index', destination: '/docs/get-started/overview', permanent: false },
      { source: '/docs/index/', destination: '/docs/get-started/overview', permanent: false },
      ...pageRedirects(
        '/docs/features/skills/manage-and-share',
        '/docs/features/skills/find-and-install',
        true,
      ),
      ...pageRedirects(
        '/docs/features/skills/symlink-skills',
        '/docs/features/skills/reference#link-skills-for-claude-code',
      ),
      ...pageRedirects(
        '/docs/features/skills/install-team-skills',
        '/docs/features/skills/for-teams#install-the-teams-skills',
      ),
      ...pageRedirects(
        '/docs/features/skills/team-plugins',
        '/docs/features/skills/for-teams#distribute-as-a-plugin',
      ),
      ...pageRedirects('/docs/ai-tools/connect-mcp', '/docs/integrations/claude-ai'),
      ...pageRedirects('/docs/get-started/install', '/docs/get-started/quickstart', true),
      {
        source: '/docs/features/ignore-patterns',
        destination: '/docs/reference/configuration#excluded-paths',
        permanent: false,
      },
      {
        source: '/docs/features/ignore-patterns/',
        destination: '/docs/reference/configuration#excluded-paths',
        permanent: false,
      },
      {
        source: '/docs/features/templates',
        destination: '/docs/features/editor#file-sidebar',
        permanent: false,
      },
      {
        source: '/docs/features/templates/',
        destination: '/docs/features/editor#file-sidebar',
        permanent: false,
      },
      {
        source: '/docs/advanced/folders-and-templates',
        destination: '/docs/features/editor#file-sidebar',
        permanent: false,
      },
      {
        source: '/docs/advanced/folders-and-templates/',
        destination: '/docs/features/editor#file-sidebar',
        permanent: false,
      },
      ...pageRedirects('/docs/features/broken-links', '/docs/features/links#broken-links'),
      ...pageRedirects(
        '/docs/features/agent-activity',
        '/docs/features/agent-chat#follow-an-agent',
      ),
      ...pageRedirects('/docs/app/edit-pages', '/docs/features/editor'),
      {
        source: '/docs/advanced/content-rules/overview',
        destination: '/docs/features/links#broken-links',
        permanent: false,
      },
      {
        source: '/docs/advanced/content-rules/overview/',
        destination: '/docs/features/links#broken-links',
        permanent: false,
      },
      {
        source: '/docs/advanced/content-rules',
        destination: '/docs/features/links#broken-links',
        permanent: false,
      },
      {
        source: '/docs/advanced/content-rules/',
        destination: '/docs/features/links#broken-links',
        permanent: false,
      },
      ...pageRedirects('/docs/features/github', '/docs/app/folder-sync#git-branches'),
      {
        source: '/docs/features/git/github',
        destination: '/docs/app/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/git/github/',
        destination: '/docs/app/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/github-sync',
        destination: '/docs/app/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/github-sync/',
        destination: '/docs/app/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/git/sync',
        destination: '/docs/app/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/git/sync/',
        destination: '/docs/app/folder-sync#git-branches',
        permanent: false,
      },
      ...pageRedirects('/docs/get-started/obsidian', '/docs/migrate/obsidian', true),
      {
        source: '/docs/remote-control',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      ...pageRedirects('/docs/remote-control/methods/cli', '/docs/reference/cli'),
      ...pageRedirects('/docs/remote-control/connecting-agents', '/docs/reference/mcp'),
      {
        source: '/docs/remote-control/:path*',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/deploy/remote-access',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/deploy/remote-access/',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/npm',
        destination: '/docs/reference/cli',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/npm/',
        destination: '/docs/reference/cli',
        permanent: false,
      },
      {
        source: '/docs/deploy/connecting-agents',
        destination: '/docs/reference/mcp',
        permanent: false,
      },
      {
        source: '/docs/deploy/connecting-agents/',
        destination: '/docs/reference/mcp',
        permanent: false,
      },
      {
        source: '/docs/self-hosting',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/self-hosting/',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/self-hosting/overview',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/self-hosting/overview/',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/self-hosting/authentication',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/self-hosting/authentication/',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/self-hosting/connecting-agents',
        destination: '/docs/reference/mcp',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/connecting-agents/',
        destination: '/docs/reference/mcp',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/cli',
        destination: '/docs/reference/cli',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/cli/',
        destination: '/docs/reference/cli',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/docker',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/docker/',
        destination: CLOUD_GUIDES,
        permanent: false,
      },
      ...(isolated
        ? []
        : [
            {
              source: '/download',
              destination: '/download/stable',
              permanent: false,
            },
            {
              source: '/download/',
              destination: '/download/stable',
              permanent: false,
            },
          ]),
    ];
  },
};

const withMDX = createMDX();
const baseConfig = withMDX(nextConfig);

const microfrontendsConfig = fileURLToPath(new URL('./microfrontends.json', import.meta.url));

export default !isolated && existsSync(microfrontendsConfig)
  ? withMicrofrontends(baseConfig)
  : baseConfig;
