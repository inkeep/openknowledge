import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import { Command } from 'commander';
import { helpTopic, isRootHelpRequest, requestedCommand } from './commands/brain-delegate.ts';
import { bugReportCommand } from './commands/bug-report.ts';
import {
  createRealDetectDeps,
  detectDesktopForBareCommand,
  launchDesktop,
} from './commands/desktop-dispatch.ts';
import { diagnoseCommand } from './commands/diagnose.ts';
import { hostCommand } from './commands/host-commands.ts';
import { mcpCommand } from './commands/mcp.ts';
import { migrateCommand } from './commands/migrate.ts';
import { previewCommand } from './commands/preview.ts';
import {
  isRemovedCommand,
  REMOVED_TOP_LEVEL_COMMANDS,
  type RemovedCommandOutput,
  removedCommand,
} from './commands/removed-command.ts';
import {
  isFileishTarget,
  resolveRootDispatch,
  scanRootArgv,
} from './commands/single-file-dispatch.ts';
import { runStartCommand, startCommand } from './commands/start.ts';
import { uninstallCommand } from './commands/uninstall.ts';
import { PACKAGE_VERSION } from './constants.ts';
import { formatLaunchExamples } from './launch-examples.ts';
import { MAIN_ROOT_OPTIONS } from './main-root-options.ts';
import { buildVersionNotice } from './version-notice.ts';

export function createCliProgram(
  output: RemovedCommandOutput,
  prepare: (root: Command, action: Command) => Promise<void>,
): Command {
  const product = currentDesktopProduct();
  const program = new Command();

  program
    .name(product.cliCommandName)
    .description('Local-first knowledge base with CRDT collaboration')
    .usage('[options] [file | command]')
    .version(buildVersionNotice(PACKAGE_VERSION));
  for (const option of MAIN_ROOT_OPTIONS)
    program.option(option.flags, option.description, option.defaultValue);

  program.hook('preAction', (root, action) => {
    if (!isRemovedCommand(action)) return prepare(root, action);
  });

  program.action(async () => {
    const decision = detectDesktopForBareCommand(createRealDetectDeps());
    if (decision.available) {
      await launchDesktop({ spawn }, decision);
      return;
    }
    await runStartCommand({});
  });

  program.addCommand(startCommand());
  program.addCommand(mcpCommand());
  program.addCommand(migrateCommand());
  program.addCommand(previewCommand());
  program.addCommand(
    removedCommand(
      {
        name: 'ui',
        message: `\`${product.cliCommandName} ui\` was removed — the editor UI is served by the brain server.`,
        detail: `Run \`${product.cliCommandName} start\` instead.`,
      },
      output,
    ),
    { hidden: true },
  );
  program.addCommand(uninstallCommand(product));
  program.addCommand(diagnoseCommand());
  program.addCommand(bugReportCommand());
  for (const notice of REMOVED_TOP_LEVEL_COMMANDS) {
    program.addCommand(removedCommand(notice, output), { hidden: true });
  }
  program.addCommand(hostCommand(), { hidden: true });
  program.addHelpText('after', formatLaunchExamples(program.name()));
  return program;
}

export async function parseCli(program: Command, nodeArgv: readonly string[], cwd: string) {
  const argv = nodeArgv.slice(2);
  if (isRootHelpRequest(argv)) {
    if (program.parseOptions(argv).unknown.length === 0) program.help();
  } else {
    const topic = helpTopic(argv);
    if (topic !== undefined) {
      const command = program
        .createHelp()
        .visibleCommands(program)
        .find((cmd) => cmd.name() === topic);
      if (command) {
        const { operands, unknown } = program.parseOptions(argv);
        if (
          unknown.length === 0 &&
          operands.length === 2 &&
          operands[0] === 'help' &&
          operands[1] === topic
        ) {
          command.help();
        }
      }
    }
    const knownSubcommands = new Set(program.commands.map((c) => c.name()));
    const dispatch = resolveRootDispatch(argv, {
      knownSubcommands,
      cwd,
      isFileish: isFileishTarget,
      resolvePath: (base, token) => resolve(base, token),
    });
    if (dispatch !== null) return dispatch;
    const requested = requestedCommand(argv);
    const { cwd: override, sawTerminalFlag } = scanRootArgv(argv);
    if (
      requested !== undefined &&
      !sawTerminalFlag &&
      !knownSubcommands.has(requested) &&
      !isFileishTarget(resolve(cwd, override ?? '', requested), requested)
    )
      program.error(
        `error: unknown command '${requested}'\nRun \`${program.name()} --help\` to see the commands.`,
      );
  }

  await program.parseAsync(nodeArgv, { from: 'node' });
  return null;
}
