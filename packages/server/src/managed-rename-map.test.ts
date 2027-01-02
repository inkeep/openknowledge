import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { prependFrontmatter, stripFrontmatter } from '@inkeep/openknowledge-core/rename-links';
import { describe, expect, test } from 'vitest';
import { resolveJsxSrcRefTarget } from './jsx-src-ref-tags.ts';
import { applyRenameMap } from './managed-rename-map.ts';
import {
  type CanonicalPath,
  canonicalPathBeforeRename,
  createWikiRenameContext,
  folderLinkDestinations,
  rebaseFileReferencesForSourceMove,
  removeAssetReferences,
  rewriteJsxSrcRefsForDocumentRename,
  rewriteMarkdownLinksForDocumentRename,
  rewriteOutboundMarkdownLinksForSourceMove,
  rewriteWikiLinksForRenameMap,
  type WikiRenameContext,
} from './managed-rename-rewrite.ts';

function renameOnePass(
  markdown: string,
  sourceDocumentPath: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  canonical: CanonicalPath,
  markdownLinks: boolean,
) {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const links = markdownLinks
    ? rewriteMarkdownLinksForDocumentRename(
        body,
        sourceDocumentPath,
        oldDocumentPath,
        newDocumentPath,
        canonical,
        {
          rebaseContainingDocImages: false,
        },
      )
    : { markdown: body, rewrites: 0 };
  const jsx = rewriteJsxSrcRefsForDocumentRename(
    links.markdown,
    sourceDocumentPath,
    oldDocumentPath,
    newDocumentPath,
    canonical,
  );
  return {
    markdown: prependFrontmatter(frontmatter, jsx.markdown),
    rewrites: links.rewrites + jsx.rewrites,
  };
}

function applyRenameMapRenameByRename(
  content: string,
  currentPath: string,
  wikiContext: WikiRenameContext,
  movedFiles: ReadonlyMap<string, string>,
) {
  const { frontmatter, body } = stripFrontmatter(content);
  const wiki = rewriteWikiLinksForRenameMap(body, currentPath, wikiContext);
  const canonical = canonicalPathBeforeRename(wikiContext);
  const title = wikiContext.renames.get('docs/a') ?? 'docs/a';
  let markdown = prependFrontmatter(
    frontmatter.replace('[x](/docs/a)', `[x](/${title})`),
    wiki.markdown,
  );
  let rewrites = wiki.rewrites + Number(title !== 'docs/a');
  let selfRenamedTo: string | undefined;
  const otherRenames: [string, string][] = [];
  for (const [from, to] of wikiContext.renames) {
    if (from === to) continue;
    if (from === currentPath) selfRenamedTo = to;
    else otherRenames.push([from, to]);
  }
  if (selfRenamedTo !== undefined) {
    const self = renameOnePass(markdown, currentPath, currentPath, selfRenamedTo, canonical, true);
    rewrites += self.rewrites;
    const targets = { pages: wikiContext.renames, files: movedFiles, canonical };
    const split = stripFrontmatter(self.markdown);
    const outbound = rewriteOutboundMarkdownLinksForSourceMove(
      split.body,
      currentPath,
      selfRenamedTo,
      targets,
    );
    const files = rebaseFileReferencesForSourceMove(
      outbound.markdown,
      currentPath,
      selfRenamedTo,
      targets,
    );
    markdown = prependFrontmatter(split.frontmatter, files.markdown);
    rewrites += outbound.rewrites + files.rewrites;
  }
  const source = selfRenamedTo ?? currentPath;
  const markdownLinks = selfRenamedTo === undefined;
  const placeholders = new Map<string, string>();
  for (const [from, to] of otherRenames) {
    const placeholder = `__OK_RENAME_${randomUUID().replaceAll('-', '')}__`;
    const pass = renameOnePass(markdown, source, from, placeholder, canonical, markdownLinks);
    if (pass.rewrites > 0) {
      markdown = pass.markdown;
      rewrites += pass.rewrites;
      placeholders.set(placeholder, to);
    }
  }
  for (const [placeholder, to] of placeholders)
    markdown = renameOnePass(markdown, source, placeholder, to, canonical, markdownLinks).markdown;
  return { markdown, rewrites };
}

const DOCS = [
  'index',
  'docs/a',
  'docs/Guide',
  'docs/sub/b',
  'docs/naïve',
  'docs/board.excalidraw',
  'docs/sub/sketch.excalidraw',
  'notes/c',
  'notes/café',
  'archive/old',
] as const;

function relative(from: string, to: string): string {
  const dir = posix.dirname(from);
  return posix.relative(dir === '.' ? '' : dir, to) || posix.basename(to);
}

function encoded(path: string): string {
  return path
    .split('/')
    .map((segment) => (segment === '..' ? segment : encodeURIComponent(segment)))
    .join('/');
}

function linkForms(source: string, target: string): string[] {
  const rel = relative(source, target);
  return [
    `[rel](${encoded(rel)}.md)`,
    `[dot](./${encoded(rel)}.md)`,
    `[bare](${encoded(rel)})`,
    `[abs](/${encoded(target)})`,
    `[anchored](/${encoded(target)}.md#part)`,
    `[query](${encoded(rel)}.md?view=1#x "title")`,
    `[angle](<${rel}.md>)`,
    `[upper](/${encoded(target.toUpperCase())})`,
    `[nfd](/${encoded(target.normalize('NFD'))})`,
    `[[${target}]]`,
    `[[${posix.basename(target)}]]`,
    `[[${target}|alias]]`,
    `[[${target}#heading]]`,
    `![[${target}]]`,
    `<Mirror src="${target}" anchor="i" />`,
    `<Excalidraw src="${rel}" />`,
    `<Excalidraw src="./${rel}" />`,
    `<Excalidraw src="/${target}" />`,
    `\`[code](/${target})\``,
    `| [[${target}]] | [t](/${encoded(target)}) |`,
  ];
}

function pageFor(source: string): string {
  const lines = ['---', 'title: "[x](/docs/a)"', 'cover: docs/img/pic.png', '---', ''];
  for (const target of DOCS) lines.push(`- ${linkForms(source, target).join(' ')}`);
  lines.push('', '```', `[fenced](/docs/a) [[docs/a]]`, '```', '');
  lines.push(`__OK_RENAME_${'0'.repeat(32)}__ [p](/__OK_RENAME_${'0'.repeat(32)}__)`);
  lines.push('![img](img/pic.png) ![up](../img/pic.png)', '');
  return lines.join('\n');
}

function folder(from: string, to: string): Map<string, string> {
  return new Map(
    DOCS.filter((name) => name.startsWith(`${from}/`)).map((name) => [
      name,
      `${to}${name.slice(from.length)}`,
    ]),
  );
}

const RENAMES: Record<string, Map<string, string>> = {
  'folder moved out': folder('docs', 'archive/docs'),
  'folder moved into another folder': folder('notes', 'docs/notes'),
  'nested folder moved up': folder('docs/sub', 'sub'),
  'folder renamed in place': folder('docs', 'Docs2'),
  'single page renamed': new Map([['docs/a', 'docs/renamed-a']]),
  'single page moved across folders': new Map([['notes/c', 'docs/sub/c']]),
  'page moved to the root': new Map([['docs/sub/b', 'b']]),
  'board renamed': new Map([['docs/board.excalidraw', 'docs/plan.excalidraw']]),
  'with identity entries': new Map([
    ['docs/a', 'docs/a'],
    ['notes/c', 'archive/c'],
  ]),
  'chain of unrelated pages': new Map([
    ['docs/a', 'notes/c'],
    ['notes/c', 'archive/old'],
    ['archive/old', 'docs/a'],
  ]),
};

const MOVED_FILES = new Map([
  ['docs/img/pic.png', 'archive/docs/img/pic.png'],
  ['img/pic.png', 'media/pic.png'],
]);

function chained(renames: ReadonlyMap<string, string>, source: string): boolean {
  const to = renames.get(source);
  return to !== undefined && to !== source && renames.has(to) && renames.get(to) !== to;
}

describe('applyRenameMap matches rewriting the rename map one rename at a time', () => {
  const cases = Object.entries(RENAMES).flatMap(([map, renames]) =>
    [...DOCS, 'elsewhere/page']
      .filter((source) => !chained(renames, source))
      .flatMap((source) =>
        [new Map<string, string>(), MOVED_FILES].map((movedFiles) => ({
          map,
          source,
          renames,
          movedFiles,
          assets: movedFiles.size > 0,
        })),
      ),
  );

  test.each(cases)(
    '$map, page $source, assets moved: $assets',
    ({ source, renames, movedFiles }) => {
      const names = new Set([...DOCS, source, ...renames.keys()]);
      const content = pageFor(source);

      const expected = applyRenameMapRenameByRename(
        content,
        source,
        createWikiRenameContext(names, renames),
        movedFiles,
      );
      const actual = applyRenameMap(
        content,
        source,
        createWikiRenameContext(names, renames),
        movedFiles,
      );

      expect(actual).toEqual(expected);
    },
  );

  test('the corpus exercises every rename', () => {
    const rewritten = cases.filter(({ source, renames, movedFiles }) => {
      const names = new Set([...DOCS, source, ...renames.keys()]);
      return (
        applyRenameMap(pageFor(source), source, createWikiRenameContext(names, renames), movedFiles)
          .rewrites > 0
      );
    });
    expect(new Set(rewritten.map(({ map }) => map))).toEqual(new Set(Object.keys(RENAMES)));
  });
});

describe('a page that moves onto a name another rename vacates', () => {
  const renames = new Map([
    ['docs/sub/b', 'notes/c'],
    ['notes/c', 'docs/sub/b'],
  ]);
  const content = [
    '<Excalidraw src="../board.excalidraw" />',
    '<Excalidraw src="sketch.excalidraw" />',
    '',
  ].join('\n');
  const names = new Set([...DOCS, ...renames.keys()]);

  test('keeps its relative JSX refs pointing at the same boards from its new folder', () => {
    const { markdown } = applyRenameMap(
      content,
      'docs/sub/b',
      createWikiRenameContext(names, renames),
    );
    const excalidraw = {
      tagName: 'Excalidraw',
      attrName: 'src',
      resolution: 'doc-relative',
    } as const;
    const targets = [...markdown.matchAll(/src="([^"]*)"/g)].map(([, value]) =>
      resolveJsxSrcRefTarget(excalidraw, value ?? '', 'notes/c'),
    );

    expect(targets).toEqual(['docs/board.excalidraw', 'docs/sub/sketch.excalidraw']);
    expect(markdown).not.toContain('__OK_RENAME_');
  });
});

const pathNow =
  (existing: ReadonlySet<string>, renames: ReadonlyMap<string, string>) =>
  (path: string): string | undefined =>
    existing.has(path) ? (renames.get(path) ?? path) : undefined;

describe('a folder renamed onto the name of a page that stays put', () => {
  const pages = new Set(['moved', 'moving/a', 'hub']);
  const renames = new Map([['moving/a', 'moved/a']]);
  const context = createWikiRenameContext(pages, renames);
  const folders = folderLinkDestinations(
    new Map([['moving', 'moved']]),
    renames.keys(),
    context,
    pathNow(pages, renames),
  );

  test('a bare folder link from an outside page keeps naming the folder', () => {
    const page = (links: string) => `---\nsee: "${links}"\n---\n${links}\n`;
    const { markdown } = applyRenameMap(
      page('[bare](moving) [root](/moving) [slash](moving/) [page](moved)'),
      'hub',
      context,
      new Map(),
      folders,
    );

    expect(markdown).toBe(page('[bare](moved/) [root](/moved/) [slash](moved/) [page](moved)'));
  });

  test('a bare folder link from a carried page keeps naming the folder', () => {
    const { markdown } = applyRenameMap(
      '[bare](../moving) [up](../moving/) [page](../moved)\n',
      'moving/a',
      context,
      new Map(),
      folders,
    );

    expect(markdown).toBe('[bare](../moved/) [up](../moved/) [page](../moved)\n');
  });
});

test('a mirror keeps its source when the new name of the page cannot stand in it', () => {
  const pages = new Set(['Plan.md', 'hub.md']);
  const context = createWikiRenameContext(pages, new Map([['Plan.md', "Jane's plan.md"]]));
  const mirror = '<Mirror src="Plan" name="dates" />';
  const { markdown } = applyRenameMap(`[Plan](Plan.md)\n\n${mirror}\n`, 'hub.md', context);
  expect(markdown).toBe(`[Plan](Jane%27s%20plan.md)\n\n${mirror}\n`);
});

test('a bare folder link keeps naming the folder when a page moved in the same rename takes its new name', () => {
  const renames = new Map([
    ['other/y', 'folders/y'],
    ['folders/x/a', 'folders/y/a'],
  ]);
  const pages = new Set(['other/y', 'folders/x/a', 'hub']);
  const context = createWikiRenameContext(pages, renames);
  const folders = folderLinkDestinations(
    new Map([['folders/x', 'folders/y']]),
    renames.keys(),
    context,
    pathNow(pages, renames),
  );

  const { markdown } = applyRenameMap('[x](folders/x)\n', 'hub', context, new Map(), folders);

  expect(markdown).toBe('[x](folders/y/)\n');
});

describe('a link to a target that is not there, in a page that moves', () => {
  const pages = ['notes/a.md', 'notes/plan.md', 'other/outside.md'];
  const existing = new Set([...pages, 'notes/kept.png']);
  const move = (
    markdown: string,
    page: string,
    renames: ReadonlyMap<string, string>,
    folders: ReadonlyMap<string, string> = new Map(),
  ) => {
    const context = createWikiRenameContext(pages, renames);
    return applyRenameMap(
      markdown,
      page,
      context,
      new Map(),
      folderLinkDestinations(folders, renames.keys(), context, pathNow(existing, renames)),
    ).markdown;
  };
  const moveNotes = (markdown: string, page: string) =>
    move(
      markdown,
      page,
      new Map([
        ['notes/a.md', 'archive/notes/a.md'],
        ['notes/plan.md', 'archive/notes/plan.md'],
      ]),
      new Map([['notes', 'archive/notes']]),
    );

  test.each([
    ['a link to a page not written yet', '[t](./todo.md)'],
    ['a link whose capitals differ from the file', '[p](./Plan.md#next)'],
    ['a link into a subfolder', '[x](Sub/x.mdx)'],
    ['a reference definition', '[r][k]\n\n[k]: ./todo.md'],
    ['an image', '![i](./none.png)'],
    ['a tag', '<a href="./Plan.md">p</a>'],
    ['a tag that names a folder', '<a href="sub/">s</a>'],
    ['a drawing', '<Excalidraw src="./Board.excalidraw" />'],
  ])('%s keeps its spelling when the folder that holds both moves', (_, markdown) => {
    expect(moveNotes(markdown, 'notes/a.md')).toBe(markdown);
  });

  test.each([
    ['[t](/notes/todo.md)', '[t](/archive/notes/todo.md)'],
    ['[t](/notes/todo)', '[t](/archive/notes/todo)'],
    ['![i](/notes/none.png)', '![i](/archive/notes/none.png)'],
    [
      '<Excalidraw src="/notes/Board.excalidraw" />',
      '<Excalidraw src="/archive/notes/Board.excalidraw" />',
    ],
  ])('%s from the brain root follows the folder that holds both', (before, after) => {
    expect(moveNotes(before, 'notes/a.md')).toBe(after);
  });

  test.each([
    ['/notes/sub/', '/archive/manual/sub/'],
    ['../notes/', '../manual/'],
    ['../notes/sub/#part', 'sub/#part'],
    ['/notes/My%20files/', '/archive/manual/My%20files/'],
  ])('a tag and a Markdown link to the folder %s name its new place alike', (before, after) => {
    const markdown = (href: string) => `<a href="${href}">n</a> [n](${href})`;
    expect(
      move(
        markdown(before),
        'notes/a.md',
        new Map([['notes/a.md', 'archive/manual/a.md']]),
        new Map([['notes', 'archive/manual']]),
      ),
    ).toBe(markdown(after));
  });

  test.each([
    ['a page that moves deeper', 'archive/2026/a.md', '../other/', '../../other/'],
    ['a query and a heading', 'archive/2026/a.md', '../other/?v=1#part', '../../other/?v=1#part'],
    ['a folder above the page', 'archive/2026/a.md', '../notes/', '../../notes/'],
    ['a page that moves up', 'a.md', '../other/', 'other/'],
    ['a page that moves into the folder', 'other/a.md', '../other/', '../other/'],
    [
      'a page that moves into the folder from another depth',
      'other/sub/a.md',
      '../other/',
      '../../other/',
    ],
    ['a folder that takes in the page', 'deep/other/a.md', '../deep/other/', '../other/'],
    ['an address from the brain root', 'archive/2026/a.md', '/other/', '/other/'],
  ])(
    'a tag and a Markdown link to a folder that stays keep the last slash: %s',
    (_, to, before, after) => {
      const markdown = (href: string) => `<a href="${href}">o</a> [o](${href})`;
      expect(move(markdown(before), 'notes/a.md', new Map([['notes/a.md', to]]))).toBe(
        markdown(after),
      );
    },
  );

  test('an image that stays behind in the old folder is still named there', () => {
    expect(moveNotes('![k](kept.png)', 'notes/a.md')).toBe('![k](../../notes/kept.png)');
  });

  test('a link still names the old folder when only its page moves', () => {
    const renames = new Map([['notes/a.md', 'moved/a.md']]);
    expect(move('[t](./todo.md) ![i](./none.png)', 'notes/a.md', renames)).toBe(
      '[t](../notes/todo.md) ![i](../notes/none.png)',
    );
  });

  test('a link from a page outside the folder stays as written', () => {
    const markdown = '[t](../notes/todo.md) [p](../notes/Plan.md)';
    expect(moveNotes(markdown, 'other/outside.md')).toBe(markdown);
  });
});

test('a page that moves while its target takes a name a wiki link cannot hold links it from its new folder', () => {
  const context = createWikiRenameContext(
    ['notes/Hub.md', 'Before.md'],
    new Map([
      ['notes/Hub.md', 'archive/2026/Hub.md'],
      ['Before.md', 'C# notes.md'],
    ]),
  );
  expect(applyRenameMap('[[Before]] and [[Hub#Topic]]\n', 'notes/Hub.md', context)).toEqual({
    markdown: '[Before](../../C%23%20notes.md) and [[Hub#Topic]]\n',
    rewrites: 1,
  });
});

test.each([
  ' ',
  '\t',
  ' "See [example](old.md)" ',
  ' "Say \\"hello\\""\t',
  " 'don\\'t' ",
  ' (Press ( now)',
  ' (abc[example](old.md)) ',
  ' (docs\\) )',
  ' (docs) ',
])('a rename changes only the outer destination with suffix %j', (suffix) => {
  const context = createWikiRenameContext(['source.md', 'old.md'], new Map([['old.md', 'new.md']]));
  expect(applyRenameMap(`[x](old.md${suffix})`, 'source.md', context)).toEqual({
    markdown: `[x](new.md${suffix})`,
    rewrites: 1,
  });
});

test.each([
  ['old.pdf', '"tip" '],
  ['<old.pdf>', '"tip" '],
  ['old.pdf', '"a\\"b"'],
  ['<old.pdf>', '"a\\"b"'],
])('asset removal distinguishes space from NBSP on %s with title %j', (target, title) => {
  const keep = `[x](${target}\u00a0${title})`;
  const remove = `[x](${target} ${title})`;
  expect(removeAssetReferences(`${keep}\n${remove}\n`, 'source.md', ['old.pdf'])).toEqual({
    markdown: `${keep}\n`,
    rewrites: 1,
  });
});

test('a rename ignores an unpadded escaped title after a nonbreaking space', () => {
  const context = createWikiRenameContext(['source.md', 'old.md'], new Map([['old.md', 'new.md']]));
  const line = '[x](old.md\u00a0"a\\"b")';
  expect(applyRenameMap(line, 'source.md', context)).toEqual({
    markdown: line,
    rewrites: 0,
  });
});

test('a rename leaves the code in a quote as it was and follows the links around it', () => {
  const page = (code: string, link: string, href: string) =>
    [
      `> \`\`\`md`,
      `> ${code}`,
      `> \`\`\``,
      `> ${link}`,
      '',
      `> ~~~`,
      `> ${code}`,
      '',
      href,
      '',
    ].join('\n');
  const code = '[[Plan]] and [b](./Plan.md)';
  const context = createWikiRenameContext(
    ['Hub.md', 'Plan.md'],
    new Map([['Plan.md', 'Roadmap.md']]),
  );
  expect(applyRenameMap(page(code, '[[Plan]]', '[c](./Plan.md)'), 'Hub.md', context)).toEqual({
    markdown: page(code, '[[Roadmap|Plan]]', '[c](./Roadmap.md)'),
    rewrites: 2,
  });
});

describe('page links in properties', () => {
  function move(markdown: string, from: string, to: string, source = 'Start.md') {
    return applyRenameMap(
      markdown,
      source,
      createWikiRenameContext([source, from, 'Keep.md'], new Map([[from, to]])),
    );
  }

  test('a move and its inverse change only destinations in the written YAML', () => {
    const page = (wiki: string, href: string) =>
      [
        '---',
        `parent:  "[[${wiki}]]"  # [[Trail]]`,
        `stops: ['it''s [[${wiki.replaceAll("'", "''")}#map|Trail]]',  '[Trail](<${href}.md#map> "a title")']`,
        'paths:',
        `  - "caf\\u00e9 [[Keep]] then [[${wiki}]] and [go](${href}.md)"`,
        "  - 'this",
        `    [[${wiki.replaceAll("'", "''")}]]'`,
        'more:',
        '  - nested: |- # [[Trail]]',
        `      Trail [[${wiki}]]`,
        `      [walk](${href}.md?mode=1#top)`,
        `plain: see [[${wiki}]]`,
        'icon: "[[Trail]]"',
        'cover: "[[Trail]]"',
        'banner: "[[Trail]]"',
        'mixed: ["[[Trail]]", {name: "[[Trail]]"}]',
        'ignore: "Trail.md [[Keep|Trail]] [[Missing]] [no](missing/Trail.md) [out](https://example.com/Trail.md)"',
        '---',
        '',
      ].join('\r\n');
    const before = page('Trail', 'Trail');
    const after = page("New/Hiker's Path", 'New/Hiker%27s%20Path');
    const moved = move(before, 'Trail.md', "New/Hiker's Path.md");
    expect.soft(moved).toEqual({ markdown: after, rewrites: 9 });
    expect(move(moved.markdown, "New/Hiker's Path.md", 'Trail.md')).toEqual({
      markdown: before,
      rewrites: 9,
    });
  });

  test('moving the referring page keeps the same relative destinations as the body', () => {
    const page = (prefix: string) => {
      const links = `[x](${prefix}Keep.md) [no](${prefix}missing.md) [folder](${prefix}maps/) [file](${prefix}map.pdf#page=2) [spaced](<${prefix}my%20map.pdf>)`;
      return `---\nsee: "${links}"\n---\n${links}\n`;
    };
    expect(move(page(''), 'Start.md', 'new/Start.md').markdown).toBe(page('../'));
  });

  test('a file that moves together with the referring page keeps its property link', () => {
    const page = (href: string) => `---\nsee: "[file](${href})"\n---\n[file](${href})\n`;
    const context = createWikiRenameContext(['Start.md'], new Map([['Start.md', 'new/Start.md']]));
    const files = new Map([['map.pdf', 'files/map.pdf']]);
    expect(applyRenameMap(page('map.pdf'), 'Start.md', context, files).markdown).toBe(
      page('../files/map.pdf'),
    );
  });

  test.each([
    [
      'a long value wrapped by PyYAML',
      'see: "caf\\xE9 and a walk\\\n  \\ to [[Trail]] today"',
      'see: "caf\\xE9 and a walk\\\n  \\ to [[Forest]] today"',
    ],
    [
      'a value with blanks before its line break',
      'see: "a walk  \n  to [[Trail]]"',
      'see: "a walk  \n  to [[Forest]]"',
    ],
    [
      'a value with an empty line and a written line break',
      'see: \'a walk \n\n  to [[Trail]]\'\nmore: "a\n  \\n[[Trail]]"',
      'see: \'a walk \n\n  to [[Forest]]\'\nmore: "a\n  \\n[[Forest]]"',
    ],
    [
      'a block value whose lines begin with a wide or a no-break blank',
      'see: |-\n  \u3000a walk\n  \u3000to [[Trail]]\nmore: >-\n  a walk\n  \u00a0to [[Trail]]',
      'see: |-\n  \u3000a walk\n  \u3000to [[Forest]]\nmore: >-\n  a walk\n  \u00a0to [[Forest]]',
    ],
    [
      'a block with an alias that names nothing',
      'status: *draft*\nsee: "[[Trail]]"',
      'status: *draft*\nsee: "[[Forest]]"',
    ],
    [
      'a list beside an alias',
      'label: &label "[[Trail]]"\nsee: [*label, "[[Trail]]"]',
      'label: &label "[[Forest]]"\nsee: [*label, "[[Forest]]"]',
    ],
  ])('%s keeps its spelling around the renamed link', (_, before, after) => {
    const page = (yaml: string) => `---\nrel: "[[Trail]]"\n${yaml}\n---\n`;
    expect(move(page(before), 'Trail.md', 'Forest.md').markdown).toBe(
      page(after).replace('rel: "[[Trail]]"', 'rel: "[[Forest]]"'),
    );
  });

  test('only a value that cannot hold the new name as written is written in quotes', () => {
    const before = '---\nnote: see [[Trail]] # why\nrel: "[[Trail]]"\nplain: at [[Keep]]\n---\n';
    expect(move(before, 'Trail.md', 'Plan: 2025.md').markdown).toBe(
      '---\nnote: "see [[Plan: 2025]]" # why\nrel: "[[Plan: 2025]]"\nplain: at [[Keep]]\n---\n',
    );
  });

  test('a wiki link becomes a Markdown link when the new name cannot stand in it', () => {
    const page = (first: string, second: string) =>
      `---\nup: "a walk to\\\n  ${first}\\\n  today"\nnote: see ${second}\n---\n`;
    const moved = move(page('[[Trail]]', '[[Trail#Top Hill|the map]]'), 'Trail.md', 'Plan #2.md');
    expect(moved.markdown).toBe(
      page('[Trail](./Plan%20%232.md)', '[the map](./Plan%20%232.md#top-hill)'),
    );
    expect(move(moved.markdown, 'Plan #2.md', 'Forest.md').markdown).toBe(
      page('[Trail](./Forest.md)', '[the map](./Forest.md#top-hill)'),
    );
  });

  test('only the displayed value of a repeated key changes', () => {
    const page = (target: string) =>
      `---\nup: "[[Trail]]"\nup: "[[Keep]]"\nsee: "[[${target}]]"\n---\n`;
    expect(move(page('Trail'), 'Trail.md', 'Forest.md').markdown).toBe(page('Forest'));
  });

  test('a property link whose brackets are all written as escapes follows its page', () => {
    const page = (target: string) => `---\nsee: "\\x5B\\x5B${target}]]"\n---\n`;
    expect(move(page('Trail'), 'Trail.md', 'Forest.md').markdown).toBe(page('Forest'));
  });

  test('the heading in a Markdown property link keeps its YAML escapes', () => {
    const page = (target: string) => `---\nsee: "[walk](${target}.md#caf\\u00e9)"\n---\n`;
    expect(move(page('Trail'), 'Trail.md', 'Forest.md').markdown).toBe(page('Forest'));
  });
});

test('a short property link stays short when it still picks the renamed page', () => {
  const page = (name: string) => `---\nsee: "[[${name}#Top|path]] [[Missing]]"\n---\n`;
  function rename(content: string, from: string, to: string, others: string[] = []) {
    const context = createWikiRenameContext([from, ...others], new Map([[from, to]]));
    return applyRenameMap(content, 'Start.md', context).markdown;
  }
  const moved = rename(page('Trail'), 'notes/Trail.md', 'notes/Forest.md');
  expect.soft(moved).toBe(page('Forest'));
  expect.soft(rename(moved, 'notes/Forest.md', 'notes/Trail.md')).toBe(page('Trail'));
  expect(rename(page('Trail'), 'notes/Trail.md', 'notes/Forest.md', ['Forest.md'])).toBe(
    page('notes/Forest'),
  );
});
