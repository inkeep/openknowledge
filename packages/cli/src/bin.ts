#!/usr/bin/env node
import { enableCompileCache } from 'node:module';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';

excludeWorkingDirectoryFromProgramLookup();
enableCompileCache();
await import('zod/compile');
const { BRAIN_CHECK_HELPER_COMMAND } = await import('./brain-checks/helper-command.ts');
if (process.argv[2] === BRAIN_CHECK_HELPER_COMMAND) {
  const { runBrainCheckHelper } = await import('./brain-checks/answer.ts');
  runBrainCheckHelper();
} else {
  const { FULL_MCP_COMMAND, relaySession } = await import('./mcp/brain/relay/full-mcp-command.ts');
  const { relayLaunch } = await import('./mcp/brain/relay/launch.ts');
  const fullMcp = process.argv[2] === FULL_MCP_COMMAND;
  if (fullMcp) relaySession.connectionId = process.argv.splice(2, 2)[1];
  const relay = fullMcp ? undefined : relayLaunch(process.argv.slice(2));
  if (!relay) {
    const { admitOssProcess } = await import('./brain/cli-install-kind.ts');
    await admitOssProcess();
  }
  const { settleRetiredHomesAtStart } = await import('./retired-homes-at-start.ts');
  if (await settleRetiredHomesAtStart(process.argv.slice(2))) {
    if (relay) await relay();
    else {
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
