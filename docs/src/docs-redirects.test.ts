import { modifyRouteRegex } from 'next/dist/lib/redirect-status.js';
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match.js';
import { assert, expect, test } from 'vitest';
import nextConfig from '../next.config.ts';

const pageSuffixes = ['', '/', '.md', '.mdx', '.html.md'];
const permanentRenames = [
  ['/docs/features/skills/manage-and-share', '/docs/features/skills/find-and-install'],
  ['/docs/get-started/install', '/docs/get-started/quickstart'],
  ['/docs/get-started/obsidian', '/docs/migrate/obsidian'],
];

assert(nextConfig.redirects);
const redirects = await nextConfig.redirects();
const bySource = new Map(redirects.map((rule) => [rule.source, rule]));

function redirectFor(pathname: string) {
  return redirects.find((rule) =>
    getPathMatch(rule.source, {
      removeUnnamedParams: true,
      strict: true,
      regexModifier: modifyRouteRegex,
    })(pathname),
  );
}

test('each source has a single redirect', () => {
  expect(bySource.size).toBe(redirects.length);
});

test('only established docs destinations are permanent during the migration', () => {
  const permanent = redirects.filter((rule) => rule.permanent).map((rule) => rule.source);
  expect(permanent.sort()).toEqual([
    ...permanentRenames.flatMap(([from]) => pageSuffixes.map((suffix) => from + suffix)).sort(),
  ]);
});

test.each(permanentRenames)('permanently redirects %s and its Markdown versions', (from, to) => {
  for (const suffix of pageSuffixes) {
    const source = from + suffix;
    expect(bySource.get(source), source).toMatchObject({
      destination: to + (suffix === '/' ? '' : suffix),
      permanent: true,
    });
  }
});

test.each([
  ['app/edit-pages', 'features/editor'],
  ['features/folder-sync', 'app/folder-sync'],
  ['features/share', 'teams/share-a-page'],
  ['features/skills/cloud-projects', 'features/skills/cloud-brains'],
  ['reference/what-open-knowledge-writes', 'reference/what-openknowledge-writes'],
])('temporarily redirects renamed page %s and its Markdown versions', (from, to) => {
  for (const suffix of pageSuffixes) {
    const source = `/docs/${from}${suffix}`;
    expect(bySource.get(source), source).toMatchObject({
      destination: `/docs/${to}${suffix === '/' ? '' : suffix}`,
      permanent: false,
    });
  }
});

test.each(['features/comments', 'app/comments'])(
  'redirects the removed page %s to the Comments section and its Markdown versions',
  (from) => {
    for (const suffix of pageSuffixes) {
      const source = `/docs/${from}${suffix}`;
      expect(bySource.get(source), source).toMatchObject({
        destination: `/docs/features/editor${suffix.startsWith('.') ? suffix : '#comments'}`,
        permanent: false,
      });
    }
  },
);

test.each([
  ['symlink-skills', 'reference#link-skills-for-claude-code'],
  ['install-team-skills', 'for-teams#install-the-teams-skills'],
  ['team-plugins', 'for-teams#distribute-as-a-plugin'],
])('redirects the merged Skills Studio page %s to the section that replaced it', (from, to) => {
  const [page] = to.split('#');
  for (const suffix of pageSuffixes) {
    const source = `/docs/features/skills/${from}${suffix}`;
    expect(bySource.get(source), source).toMatchObject({
      destination: `/docs/features/skills/${suffix.startsWith('.') ? page + suffix : to}`,
      permanent: false,
    });
  }
});

test('redirects the retired Connect AI tools page to the Claude.ai integration', () => {
  for (const suffix of pageSuffixes) {
    const source = `/docs/ai-tools/connect-mcp${suffix}`;
    expect(bySource.get(source), source).toMatchObject({
      destination: `/docs/integrations/claude-ai${suffix.startsWith('.') ? suffix : ''}`,
      permanent: false,
    });
  }
});

test.each([
  ['/docs/features/cloud-brains', '/docs/get-started/overview', '#cloud'],
  ['/docs/features/cloud-projects', '/docs/get-started/overview', '#cloud'],
  ['/docs/plugins/okf', '/docs/reference/local-host-upgrade', '#editor-and-brain-settings'],
  [
    '/docs/workflows/supporting-open-knowledge-format',
    '/docs/reference/local-host-upgrade',
    '#editor-and-brain-settings',
  ],
  ['/docs/contribute/translations', '/docs/help/troubleshooting', '#report-a-bug'],
  ['/docs/features/broken-links', '/docs/features/links', '#broken-links'],
  ['/docs/features/agent-activity', '/docs/features/agent-chat', '#follow-an-agent'],
  ['/docs/features/github', '/docs/app/folder-sync', '#git-branches'],
  ['/docs/features/git/github', '/docs/app/folder-sync', '#git-branches'],
  ['/docs/features/github-sync', '/docs/app/folder-sync', '#git-branches'],
  ['/docs/features/git/sync', '/docs/app/folder-sync', '#git-branches'],
  ['/docs/features/ignore-patterns', '/docs/reference/configuration', '#excluded-paths'],
  ['/docs/features/templates', '/docs/features/editor', '#file-sidebar'],
  ['/docs/advanced/folders-and-templates', '/docs/features/editor', '#file-sidebar'],
  ['/docs/advanced/content-rules', '/docs/features/links', '#broken-links'],
  ['/docs/advanced/content-rules/overview', '/docs/features/links', '#broken-links'],
  ['/docs/deploy/remote-access', '/docs/get-started/overview', '#cloud'],
  ['/docs/remote-control', '/docs/get-started/overview', '#cloud'],
  ['/docs/self-hosting', '/docs/get-started/overview', '#cloud'],
  ['/docs/self-hosting/overview', '/docs/get-started/overview', '#cloud'],
  ['/docs/self-hosting/authentication', '/docs/get-started/overview', '#cloud'],
  ['/docs/self-hosting/methods/docker', '/docs/get-started/overview', '#cloud'],
  ['/docs/self-hosting/methods/npm', '/docs/reference/cli', ''],
  ['/docs/self-hosting/methods/cli', '/docs/reference/cli', ''],
  ['/docs/remote-control/methods/cli', '/docs/reference/cli', ''],
  ['/docs/reference/cloud-cli', '/docs/reference/cli', ''],
  ['/docs/deploy/connecting-agents', '/docs/reference/mcp', ''],
  ['/docs/self-hosting/connecting-agents', '/docs/reference/mcp', ''],
  ['/docs/remote-control/connecting-agents', '/docs/reference/mcp', ''],
])('redirects %s and its Markdown versions to %s%s', (from, target, section) => {
  for (const suffix of pageSuffixes) {
    const source = from + suffix;
    expect(bySource.get(source), source).toMatchObject({
      destination: target + (suffix.startsWith('.') ? suffix : section),
      permanent: false,
    });
  }
});

test.each([
  'ai-tools/agent-guide',
  'ai-tools/agent-memory',
  'ai-tools/cli',
  'ai-tools/mcp-tools',
  'app/folder-sync',
  'app/version-history',
  'get-started/desktop-app',
  'get-started/sign-up',
  'help/security-and-privacy',
  'help/troubleshooting',
  'errors',
  'warnings',
  'migrate/notion',
  'migrate/v0-to-v1',
  'teams/plans-and-billing',
  'teams/share-a-page',
  'teams/workspaces-and-members',
])('serves %s and its Markdown versions without redirects', (slug) => {
  for (const suffix of pageSuffixes) {
    const source = `/docs/${slug}${suffix}`;
    expect(bySource.has(source), source).toBe(false);
  }
});

test('only HTML index aliases redirect to Overview', () => {
  for (const source of ['/docs', '/docs/']) {
    expect(bySource.get(source), source).toMatchObject({
      destination: '/docs/get-started/overview',
      permanent: false,
    });
  }
  for (const suffix of pageSuffixes) {
    const source = `/docs/index${suffix}`;
    if (suffix.startsWith('.')) expect(bySource.has(source), source).toBe(false);
    else
      expect(bySource.get(source), source).toMatchObject({
        destination: '/docs/get-started/overview',
        permanent: false,
      });
  }
});

test('no redirects send readers back to the Cloud docs host', () => {
  expect(redirects.map(({ destination }) => destination)).not.toContainEqual(
    expect.stringContaining('docs.openknowledge.com'),
  );
});

test('no earlier redirect takes over a page that has its own destination', () => {
  const exact = redirects.filter((rule) => !rule.source.includes(':'));
  expect(exact.length).toBeGreaterThan(0);
  for (const { source, destination, permanent } of exact) {
    expect(redirectFor(source), source).toMatchObject({ destination, permanent });
  }
});

test.each([
  ['', '/docs/get-started/overview#cloud'],
  ['/', '/docs/get-started/overview#cloud'],
  ['.md', '/docs/get-started/overview.md'],
  ['.mdx', '/docs/get-started/overview.mdx'],
  ['.html.md', '/docs/get-started/overview.html.md'],
])('other remote-control pages ending in "%s" go to %s', (suffix, destination) => {
  for (const page of ['foo', 'methods/foo']) {
    const pathname = `/docs/remote-control/${page}${suffix}`;
    expect(redirectFor(pathname), pathname).toMatchObject({ destination, permanent: false });
  }
});

test('a page that never existed is not redirected', () => {
  for (const suffix of pageSuffixes) {
    const pathname = `/docs/does-not-exist-xyz${suffix}`;
    expect(redirectFor(pathname), pathname).toBeUndefined();
  }
});
