import config from '../../../../oxlint.config.ts';

const localPlugins = [config, ...config.overrides]
  .flatMap((section) => section.jsPlugins ?? [])
  .filter((plugin) => typeof plugin === 'string' && plugin.startsWith('./'))
  .map((plugin) => plugin.slice(2));

export const ROUND_READS = {
  test: './no-comments.uncached.test.ts',
  reads: 'The two oxlint scopes and fixture sources compared with the comment predicate',
  include: [
    'lint-plugins/ok-rules/browser-storage-exemptions.json',
    'lint-plugins/ok-rules/docs.mjs',
    'test-support/test-only-source-file.mjs',
    'lint-plugins/no-comments/__fixtures__/{must-fire.fixture.ts,must-not-fire.fixture.ts,jsx-text.fixture.tsx,jsdoc-types.fixture.mjs,jsdoc-types.fixture.ts,suppression-blind.fixture.ts,line-terminators.fixture.ts,oxlint.fixture.json,oxlint.declared-scope.fixture.json}',
    'no-comments.config.jsonc',
    'PRECEDENTS.md',
    'no-comments.tag-globs.generated.json',
  ],
  roots: [
    'oxlint.config.ts',
    ...localPlugins,
    'lint-plugins/no-comments/run-oxlint.test-helper.mjs',
    'lint-plugins/no-comments/index.mjs',
  ],
};
