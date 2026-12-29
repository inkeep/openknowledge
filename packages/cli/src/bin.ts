import { fileURLToPath } from 'node:url';
import { exportReleaseVersion } from '@inkeep/openknowledge-core/release-version';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { outliveUnwritableLog } from './background-output.ts';
import { admitOssProcess } from './brain/oss-admission.ts';
import { readPlainExec } from './brain/plain-exec.ts';
import { BRAIN_CHECK_HELPER_COMMAND } from './brain-checks/helper-command.ts';
import {
  delegateToBrainCli,
  handsToBrainCli,
  reportSignalsAsExitCodes,
} from './commands/brain-delegate.ts';
import { bundledBrainCli } from './commands/bundled-brain-cli.ts';
import { applyColorFlags } from './main-root-options.ts';
import { FULL_MCP_COMMAND, relaySession } from './mcp/brain/relay/full-mcp-command.ts';
import { enablePrivateCompileCache } from './private-compile-cache.ts';
import { settleRetiredHomesAtStart } from './retired-homes-at-start.ts';
import { restoreGitBashEnv } from './utils/git-bash-env.ts';
import { enterWorkingDirectory } from './working-directory.ts';

restoreGitBashEnv(process.env);
outliveUnwritableLog(process.argv.slice(2));
excludeWorkingDirectoryFromProgramLookup();
enablePrivateCompileCache();
if (process.argv[2] === BRAIN_CHECK_HELPER_COMMAND) {
  await import('./brain-check-helper.ts');
} else if (enterWorkingDirectory(process.argv.slice(2))) {
  applyColorFlags(process.argv, process.env);
  const fullMcp = process.argv[2] === FULL_MCP_COMMAND;
  if (fullMcp) relaySession.connectionId = process.argv.splice(2, 2)[1];
  const brainCli = bundledBrainCli();
  const handsOver = handsToBrainCli(process.argv.slice(2), brainCli);
  let relay: (() => Promise<void>) | undefined;
  if (!handsOver) {
    await import('zod/compile');
    const { relayLaunch } = await import('./mcp/brain/relay/launch.ts');
    relay = fullMcp ? undefined : relayLaunch(process.argv.slice(2));
  }
  if (!relay && !handsOver) {
    const { keepLogsOffAnswerPipe, servesCloudPipe } = await import(
      './mcp/brain/early-handshake.ts'
    );
    if (servesCloudPipe(process.argv.slice(2))) keepLogsOffAnswerPipe();
  }
  if (!relay) await admitOssProcess();
  if (await settleRetiredHomesAtStart(process.argv.slice(2))) {
    if (relay) await relay();
    else if (handsOver) {
      exportReleaseVersion(process.env, fileURLToPath(import.meta.url));
      if (brainCli === null || readPlainExec(process.argv.slice(2)) === undefined)
        process.exit(await delegateToBrainCli(process.argv.slice(2), brainCli));
      process.argv[1] = brainCli;
      reportSignalsAsExitCodes();
      await import(new URL('../project/openknowledge.mjs', import.meta.url).href);
    } else {
      const { answerHandshakeEarly } = await import('./mcp/brain/early-handshake.ts');
      const early = await answerHandshakeEarly(process.argv.slice(2));
      await import('./cli.ts').catch(async (error: unknown) => {
        await early?.abandon(error);
        throw error;
      });
      await early?.settle();
    }
  }
}
