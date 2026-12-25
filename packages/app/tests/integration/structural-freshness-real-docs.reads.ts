export const DOCS_ROOT = 'docs/content';

export const ROUND_READS = {
  test: './structural-freshness-real-docs.uncached.test.ts',
  reads: 'the Markdown and MDX pages checked for structural divergence',
  include: [`${DOCS_ROOT}/**/*.{md,mdx}`],
};
