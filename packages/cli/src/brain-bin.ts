import { fileURLToPath } from 'node:url';
import { exportReleaseVersion } from '@inkeep/openknowledge-core/release-version';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { sendConsoleLogsToStderr } from '@inkeep/openknowledge-server/runtime-logger';
import { admitOssProcess } from './brain/oss-admission.ts';
import { delegateToMainCli } from './commands/brain-delegate.ts';
import { applyColorFlags } from './main-root-options.ts';
import { enablePrivateCompileCache } from './private-compile-cache.ts';
import { settleRetiredHomesAtStart } from './retired-homes-at-start.ts';
import { enterWorkingDirectory } from './working-directory.ts';

sendConsoleLogsToStderr();
excludeWorkingDirectoryFromProgramLookup();
enablePrivateCompileCache();
exportReleaseVersion(process.env, fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
applyColorFlags(argv, process.env);
if (enterWorkingDirectory(argv)) {
  const admission = await admitOssProcess();
  const delegated = (await settleRetiredHomesAtStart(argv)) ? await delegateToMainCli(argv) : 1;
  if (delegated === null) {
    const { startBrainCli } = await import('./brain-cli.ts');
    process.exitCode = await startBrainCli(argv, admission);
  } else process.exitCode = delegated;
}
