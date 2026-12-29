const RULE = 'no-raw-uuid-validator';

export const ROUND_READS = {
  test: `./${RULE}.test.mjs`,
  reads:
    'every package source file in the rule scope, which it reads for its directive census, and the rule, its fixture, the oxlint config that loads it, the lint-plugins modules, no-comments configuration and precedent registry that config loads, the test-only source marker they read, and the config reader it calls',
  include: [
    '.gitignore',
    'packages/**/.gitignore',
    'packages/**/*.{ts,tsx,mts,cts,mjs}',
    'lint-plugins/no-comments/**',
    'PRECEDENTS.md',
    'lint-plugins/ok-rules/**',
    'no-comments.config.jsonc',
    'no-comments.tag-globs.generated.json',
    'test-support/test-only-source-file.mjs',
    `lint-plugins/ok-rules/rules/${RULE}.mjs`,
    `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`,
    'oxlint.config.ts',
    'test-support/read-ok-rules-config.test-helper.ts',
  ],
  exclude: [
    'packages/**/*.test.{ts,tsx,mts,cts,mjs}',
    'packages/**/*.test-helper.{ts,tsx,mts,cts,mjs}',
    'packages/**/*.e2e.ts',
  ],
};
