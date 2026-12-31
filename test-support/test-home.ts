import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    okTestHome?: string;
    okTestRunDir?: string;
    okLaunchingHome?: string;
  }
}

export default function provideTestHome({ vitest }: TestProject) {
  if (vitest.getProvidedContext().okTestHome !== undefined) return;
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-test-home-')));
  vitest.provide('okTestHome', home);
  vitest.provide('okLaunchingHome', homedir());
  const beginRun = () => {
    const directory = mkdtempSync(join(home, 'run-'));
    vitest.provide('okTestRunDir', directory);
    return directory;
  };
  let directory = beginRun();
  vitest.onTestsRerun(async () => {
    await vitest.waitForTestRunEnd();
    rmSync(directory, { recursive: true, force: true });
    directory = beginRun();
  });
  return () => rmSync(home, { recursive: true, force: true });
}
