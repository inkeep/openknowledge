import { EXEMPTIONS_FILE } from '../browser-storage-forms.mjs';

export const ROUND_READS = {
  test: './no-direct-capability-read.test.mjs',
  reads:
    'the capability-read fixture and fixture config, and the config and rule registry loaded by path',
  include: [
    'lint-plugins/ok-rules/__fixtures__/oxlint.fixtures.json',
    'lint-plugins/ok-rules/__fixtures__/no-direct-capability-read.fixture.tsx',
    EXEMPTIONS_FILE,
    'lint-plugins/ok-rules/docs.mjs',
    'test-support/test-only-source-file.mjs',
  ],
  roots: ['oxlint.config.ts', 'lint-plugins/ok-rules/index.mjs'],
};
