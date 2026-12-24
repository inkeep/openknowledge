export const ROUND_READS = {
  test: './no-raw-browser-storage.uncached.test.mjs',
  reads:
    'the rule, its forms table, exempt list, fixture, and the lint configuration it copies into a scratch tree to lint planted files: every lint plugin, the oxlint, TypeScript and no-comments configs, the tag surface, the precedents the no-comments plugin validates and the test-only source marker',
  include: [
    'lint-plugins/**',
    'oxlint.config.ts',
    'tsconfig.json',
    'no-comments.config.jsonc',
    'no-comments.tag-globs.generated.json',
    'PRECEDENTS.md',
    'test-support/test-only-source-file.mjs',
  ],
};
