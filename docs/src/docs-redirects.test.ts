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

test('redirects the removed Git repositories page and its older URLs to Folder sync', () => {
  for (const suffix of pageSuffixes) {
    const source = `/docs/features/github${suffix}`;
    expect(bySource.get(source), source).toMatchObject({
      destination: `/docs/app/folder-sync${suffix.startsWith('.') ? suffix : '#git-branches'}`,
      permanent: false,
    });
  }
  for (const from of ['git/github', 'github-sync', 'git/sync']) {
    for (const suffix of ['', '/']) {
      const source = `/docs/features/${from}${suffix}`;
      expect(bySource.get(source)?.destination, source).toBe('/docs/app/folder-sync#git-branches');
    }
  }
});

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
])('redirects %s to its replacement section and Markdown versions', (from, target, section) => {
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

test.each([
  ['self-hosting/methods/npm', 'reference/cli'],
  ['self-hosting/methods/cli', 'reference/cli'],
  ['remote-control/methods/cli', 'reference/cli'],
  ['reference/cloud-cli', 'reference/cli'],
  ['deploy/connecting-agents', 'reference/mcp'],
  ['self-hosting/connecting-agents', 'reference/mcp'],
  ['remote-control/connecting-agents', 'reference/mcp'],
])('%s goes to the same page as the source it replaced', (from, to) => {
  for (const suffix of ['', '/']) {
    const source = `/docs/${from}${suffix}`;
    expect(bySource.get(source)?.destination, source).toBe(`/docs/${to}`);
  }
});

test.each([
  ['remote-control/methods/cli', 'reference/cli'],
  ['remote-control/connecting-agents', 'reference/mcp'],
])('the Markdown versions of %s go to the Markdown versions of its new page', (from, to) => {
  for (const suffix of ['.md', '.mdx', '.html.md']) {
    const source = `/docs/${from}${suffix}`;
    expect(bySource.get(source), source).toMatchObject({
      destination: `/docs/${to}${suffix}`,
      permanent: false,
    });
  }
});

test('remote-control pages with their own destination match before the section catch-all', () => {
  const catchAll = redirects.findIndex((rule) => rule.source === '/docs/remote-control/:path*');
  const specific = redirects.flatMap((rule, index) =>
    rule.source.startsWith('/docs/remote-control/') && rule !== redirects[catchAll] ? [index] : [],
  );
  expect(specific.length).toBeGreaterThan(0);
  expect(Math.max(...specific)).toBeLessThan(catchAll);
});
