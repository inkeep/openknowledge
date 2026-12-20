import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { expect, test } from 'vitest';
import { changelogMarkdown } from './changelog-markdown';
import { markdownFidelityViolations } from './markdown-fidelity.test-helper';
import { mergeReleaseNotes } from './releases';

const parse = unified().use(remarkParse).use(remarkGfm);

function render(...notes: string[]) {
  const releases = mergeReleaseNotes(
    [],
    new Map(notes.map((body, index) => [`v1.${index}.0`, body])),
    new Map(),
  );
  return changelogMarkdown({ url: '/docs/changelog', data: { title: 'Changelog', releases } });
}

test('renders keyboard shortcuts and raw prose without changing code literals', () => {
  const body = render(
    [
      'Press <kbd>Ctrl</kbd>+<kbd>`</kbd> or <kbd>⌘</kbd><kbd>J</kbd> then `run`.',
      '',
      'Finish in <300 ms with {state}. <span>Also</span> `{literal}`.',
      '',
      '<div>raw</div>',
      '',
      '```html',
      '<kbd>Ctrl</kbd> <300 {literal}',
      '```',
    ].join('\n'),
  );
  const literals: string[] = [];
  visit(parse.parse(body), (node) => {
    if (node.type === 'code' || node.type === 'inlineCode') literals.push(node.value);
  });
  expect(literals).toEqual([
    'Ctrl',
    '`',
    '⌘',
    'J',
    'run',
    '{literal}',
    '<kbd>Ctrl</kbd> <300 {literal}',
  ]);
  expect(body).toContain('\\<300 ms with \\{state');
  expect(body).toContain('\\<span>Also\\</span>');
  expect(body).toContain('\\<div>raw\\</div>');
  expect(markdownFidelityViolations('shortcuts', body)).toEqual([]);
});

test('keeps public links and labels while applying the HTML scheme policy to links and images', () => {
  const body = render(
    [
      '[Guide](/docs/features/editor.mdx#edit) [mail](mailto:docs@example.org) ![icon](/icon.png)',
      '[Read `specs/notes.md`](../specs/notes.md) [Bad](javascript:0) ![local](file:///secret)',
      '[reference][good] ![diagram][good] [bad ref][bad] ![bad img][email] [email][email]',
      '',
      '[good]: https://example.org/info "Example"',
      '[bad]: data:text/plain,hello',
      '[email]: mailto:hello@example.org',
    ].join('\n'),
  );
  const links: string[] = [];
  visit(parse.parse(body), (node) => {
    if (node.type === 'link' || node.type === 'image') links.push(node.url);
  });
  expect(links).toEqual([
    'https://openknowledge.com/docs/changelog',
    'https://openknowledge.com/docs/changelog/v1.0.0',
    'https://openknowledge.com/docs/features/editor#edit',
    'mailto:docs@example.org',
    'https://openknowledge.com/icon.png',
    'https://example.org/info',
    'https://example.org/info',
    'mailto:hello@example.org',
    'https://github.com/inkeep/openknowledge/releases/tag/v1.0.0',
  ]);
  expect(body).toContain('Read `specs/notes.md` Bad local');
  expect(body).toContain('bad ref bad img');
  expect(body).not.toMatch(/javascript:|data:text|file:|\.\.\/specs/);
  expect(markdownFidelityViolations('links', body)).toEqual([]);
});

test('scopes headings, references and footnotes to each release on the timeline', () => {
  const body = render(
    ...['older', 'newer'].map(
      (id) => `# Changes

## Fixes

[Guide][doc] and [^1].

[doc]: /docs/${id}

[^1]: ${id} footnote`,
    ),
  );
  const tree = parse.parse(body);
  const ids: string[] = [];
  const references: string[] = [];
  const headings: number[] = [];
  visit(tree, (node) => {
    if (node.type === 'heading') headings.push(node.depth);
    if (node.type === 'footnoteDefinition') ids.push(node.identifier);
    if (node.type === 'footnoteReference') references.push(node.identifier);
  });
  expect(headings).toEqual([1, 2, 3, 4, 2, 3, 4]);
  expect(new Set(ids).size).toBe(2);
  expect(references).toEqual(ids);
  expect(body).toMatch(
    /v1\.1\.0[\s\S]*\[Guide\]\(https:\/\/openknowledge.com\/docs\/newer\)[\s\S]*v1\.0\.0[\s\S]*\[Guide\]\(https:\/\/openknowledge.com\/docs\/older\)/,
  );
  expect(markdownFidelityViolations('timeline', body)).toEqual([]);
});

test('distinguishes an empty timeline from a published release with no notes', () => {
  const empty = render();
  expect(empty).toContain('No v1 release notes to show yet.');
  expect(empty).toContain(
    '[OpenKnowledge releases on GitHub](https://github.com/inkeep/openknowledge/releases)',
  );
  const release = render('');
  expect(release).toContain('No notes for this release.');
  expect(release).toContain('https://github.com/inkeep/openknowledge/releases/tag/v1.0.0');
  expect(release).not.toContain('No v1 release notes');
});

function renderTag(notes: string) {
  const [release] = mergeReleaseNotes([], new Map([['v1.0.0', notes]]), new Map());
  return changelogMarkdown({
    url: '/docs/changelog/v1.0.0',
    data: { title: 'v1.0.0', releases: [release] },
  });
}

function headingDepths(body: string) {
  const depths: number[] = [];
  visit(parse.parse(body), (node) => {
    if (node.type === 'heading') depths.push(node.depth);
  });
  return depths;
}

test('changeset sections sit directly below the release heading on the timeline and tag pages', () => {
  const notes = '### Patch Changes\n\n- Fixed.\n\n#### Details\n\nMore.';
  expect(headingDepths(render(notes))).toEqual([1, 2, 3, 4]);
  expect(headingDepths(renderTag(notes))).toEqual([1, 2, 3]);
});

test('a key stays separate from code on either side of it', () => {
  const body = renderTag('Press `A`<kbd>B</kbd>`C` now.');
  const literals: string[] = [];
  visit(parse.parse(body), (node) => {
    if (node.type === 'inlineCode') literals.push(node.value);
  });
  expect(literals).toEqual(['A', 'B', 'C']);
});

test('HTML inside a footnote is escaped like HTML in prose', () => {
  const body = renderTag('Text[^n].\n\n[^n]: Note.\n\n    <div>Use {state}</div>');
  expect(body).toContain('\\<div>Use \\{state}\\</div>');
  expect(markdownFidelityViolations('footnote', body)).toEqual([]);
});

test('a docs folder index link points at the published folder page', () => {
  const body = renderTag('[Skills](/docs/features/skills/index.mdx#use)');
  expect(body).toContain('[Skills](https://openknowledge.com/docs/features/skills#use)');
});
