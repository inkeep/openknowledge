import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const [packageSpec, records] = process.argv.slice(2);
if (packageSpec === undefined || records === undefined || process.send === undefined)
  throw new Error('expected a package, a records folder and a parent process');

const recordLock = join(records, 'npx-last-installed.json.lock');
const openSync = fs.openSync as (...args: unknown[]) => number;
Object.assign(fs, {
  openSync: (...args: unknown[]) => {
    try {
      return openSync(...args);
    } catch (err) {
      if (args[0] === recordLock) {
        if (!process.connected) process.exit(1);
        process.send?.('lock-refused');
      }
      throw err;
    }
  },
});
syncBuiltinESMExports();

const { getLogger } = await import('../logger.ts');
const { resolveRegistryLaunch } = await import('./launch.ts');
const { registryPackage } = await import('./package-acquisition.test-helper.ts');

const clockThatNeverEndsTheWaitForTheLock = () => 0;
Date.now = clockThatNeverEndsTheWaitForTheLock;
await resolveRegistryLaunch(
  registryPackage(packageSpec),
  null,
  getLogger('launch-in-own-process'),
  records,
  async (prepared) => prepared,
  { install: true },
);
process.disconnect();
