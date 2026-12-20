import type { Definition, Nodes, Parents, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';
import { SKIP, visit } from 'unist-util-visit';
import { type ChangelogPageData, EMPTY_TIMELINE, formatReleaseDate } from '@/lib/changelog-source';
import { STRINGIFY_OPTIONS } from '@/lib/mdx-serializer';
import { releaseUrl } from '@/lib/releases';
import { absoluteSiteUrl, CHANGELOG_ROUTE, GITHUB_URL, ISOLATED, SITE_URL } from '@/lib/site';

const gfm = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkStringify, {
    ...STRINGIFY_OPTIONS,
    unsafe: [
      { character: '<', inConstruct: 'phrasing' },
      { character: '{', inConstruct: 'phrasing' },
    ],
  });

const BLOCK_PARENTS = new Set<Parents['type']>([
  'root',
  'blockquote',
  'listItem',
  'footnoteDefinition',
]);

function normalizeHtml(tree: Root) {
  visit(tree, 'html', (node, index, parent) => {
    if (!parent || index === undefined) return;
    const key = parent.children[index + 1];
    const close = parent.children[index + 2];
    if (
      /^<kbd>$/i.test(node.value) &&
      key?.type === 'text' &&
      close?.type === 'html' &&
      /^<\/kbd>$/i.test(close.value)
    ) {
      parent.children.splice(index, 3, { type: 'inlineCode', value: key.value });
      if (parent.children[index + 1]?.type === 'inlineCode') {
        parent.children.splice(index + 1, 0, { type: 'text', value: ' ' });
      }
      if (parent.children[index - 1]?.type === 'inlineCode') {
        parent.children.splice(index, 0, { type: 'text', value: ' ' });
      }
      return;
    }
    const text = { type: 'text', value: node.value } as const;
    parent.children[index] = BLOCK_PARENTS.has(parent.type)
      ? { type: 'paragraph', children: [text] }
      : text;
  });
}

function parseNotes(markdown: string): Root {
  const tree = gfm.parse(markdown);
  const backticks: number[] = [];
  visit(tree, 'html', (node) => {
    const end = node.position?.end.offset;
    if (end !== undefined && /^<kbd>$/i.test(node.value) && markdown.startsWith('`</kbd>', end)) {
      backticks.push(end);
    }
  });
  if (backticks.length === 0) return tree;
  for (const offset of backticks.reverse()) {
    markdown = `${markdown.slice(0, offset)}&#96;${markdown.slice(offset + 1)}`;
  }
  return parseNotes(markdown);
}

function publicUrl(href: string, pageUrl: string, image: boolean): string | null {
  if (!/^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/i.test(href)) return null;
  const url = releaseUrl(href, pageUrl, !image);
  if (!url) return null;
  if (url.pathname.endsWith('.mdx')) {
    if (url.origin !== SITE_URL || !url.pathname.startsWith('/docs/')) return null;
    url.pathname = url.pathname.slice(0, -4).replace(/\/index$/, '');
  }
  return url.href;
}

function normalizeLinks(tree: Root, pageUrl: string) {
  const definitions = new Map<string, Definition>();
  visit(tree, 'definition', (node, index, parent) => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
    if (parent && index !== undefined) {
      parent.children.splice(index, 1);
      return [SKIP, index];
    }
  });
  visit(tree, (node, index, parent) => {
    if (!parent || index === undefined) return;
    if (node.type === 'linkReference' || node.type === 'imageReference') {
      const definition = definitions.get(node.identifier);
      if (!definition) return;
      const { url, title } = definition;
      parent.children[index] =
        node.type === 'linkReference'
          ? { type: 'link', url, title, children: node.children }
          : { type: 'image', url, title, alt: node.alt };
      return [SKIP, index];
    }
    if (node.type !== 'link' && node.type !== 'image') return;
    const url = publicUrl(node.url, pageUrl, node.type === 'image');
    if (url) {
      node.url = url;
      return;
    }
    if (node.type === 'link') parent.children.splice(index, 1, ...node.children);
    else parent.children[index] = { type: 'text', value: node.alt ?? '' };
    return [SKIP, index];
  });
}

const HEADING_DEPTHS = [1, 2, 3, 4, 5, 6] as const;

function shallowestHeading(tree: Root): number {
  let depth: number = HEADING_DEPTHS.length;
  visit(tree, 'heading', (node) => {
    depth = Math.min(depth, node.depth);
  });
  return depth;
}

function normalizeNotes(markdown: string, pageUrl: string, tag: string, sectionDepth: number) {
  const tree = parseNotes(markdown);
  const shift = sectionDepth - shallowestHeading(tree);
  visit(tree, (node: Nodes) => {
    if (node.type === 'heading') {
      node.depth = HEADING_DEPTHS[Math.min(HEADING_DEPTHS.length, node.depth + shift) - 1];
    }
    if (node.type === 'footnoteDefinition' || node.type === 'footnoteReference') {
      node.identifier = `${tag}-${node.identifier}`;
      node.label = node.identifier;
    }
  });
  normalizeLinks(tree, pageUrl);
  normalizeHtml(tree);
  return gfm.stringify(tree).trimEnd();
}

export function changelogMarkdown(page: { url: string; data: ChangelogPageData }): string {
  const { title, releases } = page.data;
  const sections = [`# ${title} (${absoluteSiteUrl(page.url)})`];
  if (releases.length === 0) {
    sections.push(EMPTY_TIMELINE);
    if (!ISOLATED) sections.push(`[OpenKnowledge releases on GitHub](${GITHUB_URL}/releases)`);
  }
  for (const release of releases) {
    const url = absoluteSiteUrl(`${CHANGELOG_ROUTE}/${release.tag}`);
    const timeline = page.url === CHANGELOG_ROUTE;
    if (timeline) sections.push(`## [${release.tag}](${url})`);
    const date = formatReleaseDate(release.publishedAt);
    if (date) sections.push(`Released ${date}.`);
    sections.push(
      normalizeNotes(release.bodyMarkdown, url, release.tag, timeline ? 3 : 2) ||
        'No notes for this release.',
      `[View ${release.tag} on GitHub](${release.htmlUrl})`,
    );
  }
  return sections.join('\n\n');
}
