import { fileURLToPath } from 'node:url';
import { exportReleaseVersion } from '@inkeep/openknowledge-core/release-version';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { sendConsoleLogsToStderr } from '@inkeep/openknowledge-server/runtime-logger';
import { admitOssProcess } from './brain/oss-admission.ts';
import { readPlainExec } from './brain/plain-exec.ts';
import { processIo } from './brain/process-io.ts';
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
    const exec = readPlainExec(argv);
    const quick =
      exec && (await (await import('./brain/quick-exec.ts')).quickExec(exec, processIo()));
    if (typeof quick === 'number') process.exitCode = quick;
    else {
      const answer = import('./brain-cli.ts').then(({ startBrainCli }) =>
        startBrainCli(argv, admission, quick),
      );
      process.exitCode = await (quick?.sent ? answer.catch(quick.sent.unreported) : answer);
    }
  } else process.exitCode = delegated;
}
