import { LINT_INPUTS } from '../../lint-inputs.mjs';

export const ROUND_READS = {
  test: './no-atomic-temp-prefix.uncached.test.ts',
  reads:
    'the production configuration and plugins copied to lint the planted files, including the rule, fixture and documentation',
  include: LINT_INPUTS.map((input) => (input === 'lint-plugins' ? 'lint-plugins/**' : input)),
};
