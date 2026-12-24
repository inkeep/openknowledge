// FIXTURE: drives `lint-plugins/ok-rules/tests/no-document-name-guess.uncached.test.mjs`.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rule.
//
// Eight positive cases (the rule MUST fire), each labelled `// P<n>:` on the line above it, and
// the negative cases beside them (it must NOT fire): extension regexes used to test or match
// rather than to strip, strips of other extensions or of a whole entry file name, and defaults,
// comparisons and choices that supply something other than a page extension.
declare const DEFAULT_DOC_EXTENSION: '.md';
declare const path: string;
declare const extension: string | undefined;
const MARKDOWN = /\.mdx?$/i;

export function positives(): unknown[] {
  return [
    // P4: a path stripped of its page extension.
    path.replace(/\.mdx?$/i, ''),
    // P5: the .md-only strip.
    path.replace(/\.md$/, ''),
    // P6: the grouped strip through replaceAll.
    path.replaceAll(/\.(?:md|mdx)$/g, ''),
    // P7: a missing extension defaulted to .md.
    extension ?? '.md',
    // P8: an empty extension defaulted with ||.
    extension || '.mdx',
    // P9: the default extension constant as a fallback.
    extension ?? DEFAULT_DOC_EXTENSION,
  ];
}

// P10: a parameter whose extension defaults to .md.
export function withDefaultLiteral(name: string, ext = '.md'): string {
  return `${name}${ext}`;
}

// P11: a parameter whose extension defaults to the constant.
export function withDefaultConstant(name: string, ext: string = DEFAULT_DOC_EXTENSION): string {
  return `${name}${ext}`;
}

export function negatives(): unknown[] {
  return [
    MARKDOWN.test(path),
    path.match(/\.mdx?$/i),
    path.replace(/\.mdx?/, ''),
    path.replace(/\.md5$/, ''),
    path.replace(/\.txt$/, ''),
    path.replace(/\/SKILL\.md$/, ''),
    path.replace('.md', ''),
    extension ?? '.txt',
    extension ?? '',
    extension && '.md',
    extension === '.md',
    extension === '.mdx' ? '.mdx' : '.md',
  ];
}

export function withOtherDefault(name: string, ext = '.txt', suffix = ''): string {
  return `${name}${ext}${suffix}`;
}
