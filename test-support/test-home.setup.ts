import { inject } from 'vitest';
import { installTestAccountHome } from './test-account-home.test-helper.ts';
import type {} from './test-home.ts';
import { testHomeEnvironment } from './test-home-environment.test-helper.ts';

const home = inject('okTestHome');
const runDir = inject('okTestRunDir');
if (home === undefined || runDir === undefined) {
  throw new Error(
    'test-support/test-home.setup.ts needs test-support/test-home.ts as a global setup of this project, which provides the run home; without it HOME would point nowhere',
  );
}
process.env.OK_TEST_RUN_DIR = runDir;
installTestAccountHome(home);
Object.assign(
  process.env,
  testHomeEnvironment({ home, environment: process.env, launchingHome: inject('okLaunchingHome') }),
);
