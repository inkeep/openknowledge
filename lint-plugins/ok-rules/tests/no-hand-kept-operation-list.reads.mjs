export const ROUND_READS = {
  test: './no-hand-kept-operation-list.test.mjs',
  reads:
    'the rule, its fixture and the fixture config, the API catalog it reads, and the config and scope table loaded by path',
  include: [
    'lint-plugins/ok-rules/**',
    'oxlint.config.ts',
    'test-support/test-only-source-file.mjs',
  ],
  roots: ['lint-plugins/ok-rules/index.mjs'],
};
