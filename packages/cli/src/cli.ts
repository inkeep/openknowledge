#!/usr/bin/env node

logCliPhase('modules-loaded');
allowSlowConnections();
trustSystemCertificates();
logCliPhase('system-certificates-trusted');
registerWindowsProcessStartReader({
  warn: (data, message) => getCliLogger()?.warn(data, message),
});

import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { CLI_NAME } from '@inkeep/openknowledge-core';
import {
  allowSlowConnections,
  exportOwnReleaseVersion,
  exportReleaseVersion,
  selectedCloudServer,
} from '@inkeep/openknowledge-core/brain-discovery';
import { loggerFactory, trustSystemCertificates } from '@inkeep/openknowledge-server';
import { knownLogLevel } from '@inkeep/openknowledge-server/runtime-logger';
import { HOST_LOG_LINE } from './background-host/host/host-log.ts';
import { followsEnvironmentProxy, runsForBackgroundProcess } from './background-process-command.ts';
import { DEVICE_ADVICE } from './brain/running-product.ts';
import { resolveBrainAnchor } from './brain-anchor.ts';
import { getCliLogger, initCliLogger, logCliPhase } from './cli-logger.ts';
import { createCliProgram, parseCli } from './cli-program.ts';
import { createRealSingleFileOpenDeps, runSingleFileOpen } from './commands/single-file-open.ts';
import { registerWindowsProcessStartReader } from './commands/windows-process-start-reader.ts';
import {
  brainSettingsProblemLines,
  readBrainSettingsProblems,
} from './config/brain-settings-problems.ts';
import { followEnvironmentProxy } from './environment-proxy.ts';
import { chosenLogLevel, unsupportedLogLevelMessage } from './main-root-options.ts';
import { earlyHandshakeAnswers, WorkingDirectoryError } from './working-directory.ts';

const entry = fileURLToPath(import.meta.url);
if (runsForBackgroundProcess(process.argv.slice(2))) exportOwnReleaseVersion(process.env, entry);
exportReleaseVersion(process.env, entry);

const RUNS_THROUGH_UPDATES = ['start', 'host', 'folder-sync', 'mcp', 'mcp-proxy'];

function keepLateParts(command: string): void {
  if (process.versions.electron || !RUNS_THROUGH_UPDATES.includes(command)) return;
  let packed: Buffer;
  try {
    packed = readFileSync(`${import.meta.filename}.late-parts.gz`);
  } catch {
    return;
  }
  const folder = new URL('./', import.meta.url).href;
  let parts: Record<string, string> | undefined;
  registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (error) {
        if (!specifier.startsWith('./') || !context.parentURL?.startsWith(folder)) throw error;
        return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
      }
    },
    load(url, context, next) {
      try {
        return next(url, context);
      } catch (error) {
        if (!url.startsWith(folder)) throw error;
        parts ??= JSON.parse(gunzipSync(packed).toString('utf8'));
        const source = parts?.[url.slice(folder.length)];
        if (source === undefined) throw error;
        return { format: 'module', source, shortCircuit: true };
      }
    },
  });
}

function applyLogLevel(word: string): void {
  const level = chosenLogLevel(word);
  if (level === undefined) {
    console.error(`warning: ${unsupportedLogLevelMessage(word)} This run ignores it.`);
    return;
  }
  process.env.LOG_LEVEL = level;
  process.env.OK_CONSOLE_LEVEL = level;
}

const program = createCliProgram(process, async (thisCommand, actionCommand) => {
  const opts = thisCommand.opts();
  const cwd = opts.cwd as string | undefined;
  if (cwd !== undefined) {
    try {
      process.chdir(cwd);
    } catch (error) {
      const failure = new WorkingDirectoryError(cwd, error);
      if (actionCommand.name() === 'mcp' && earlyHandshakeAnswers()) throw failure;
      console.error(`error: ${failure.message}`);
      process.exit(1);
    }
  }

  if (thisCommand.getOptionValueSource('logLevel') === 'cli')
    applyLogLevel(String(thisCommand.opts().logLevel));

  const actionName = actionCommand.name();
  keepLateParts(actionCommand === thisCommand ? 'start' : actionName);
  if (
    (actionName === 'mcp-proxy' ||
      actionName === 'folder-sync' ||
      (actionName === 'mcp' && actionCommand.opts<{ port?: string }>().port !== undefined)) &&
    selectedCloudServer() === null
  ) {
    process.stderr.write(DEVICE_ADVICE + '\n');
    process.exit(69);
  }
  if (actionName === 'mcp' || actionName === 'mcp-proxy') {
    loggerFactory.configure({ pinoConfig: { consoleDestination: 2 } });
  } else if (actionName === 'host' || actionName === 'folder-sync') {
    delete process.env.OK_CONSOLE_LEVEL;
    const level = knownLogLevel(process.env.LOG_LEVEL) ?? (actionName === 'host' ? 'warn' : 'info');
    loggerFactory.configure({
      pinoConfig: {
        options: { ...HOST_LOG_LINE, level },
        consoleDestination: 2,
        consoleFormat: 'json',
      },
    });
  }

  const subcommandName = thisCommand.args?.[0];
  const commandName = thisCommand.args?.[0] ?? thisCommand.name() ?? 'cli';
  const independentBrainConfig =
    actionName === 'mcp-proxy' ||
    (actionName === 'start' &&
      typeof actionCommand.opts<{ singleFile?: unknown }>().singleFile === 'string');
  const servedFolder =
    actionName === 'start'
      ? actionCommand.opts<{ servedFolder?: string }>().servedFolder
      : undefined;
  const anchorRoot =
    independentBrainConfig || servedFolder !== undefined
      ? null
      : resolveBrainAnchor(subcommandName, process.cwd());
  logCliPhase('project-anchor-resolved');
  if (anchorRoot !== null) {
    process.chdir(anchorRoot);
    console.error(`[${CLI_NAME}] Using OpenKnowledge brain at ${anchorRoot}`);
  }

  if (independentBrainConfig) {
    initCliLogger({
      command: commandName,
      cwd: process.cwd(),
    });
    return;
  }

  const problems = await readBrainSettingsProblems(servedFolder ?? anchorRoot ?? process.cwd());
  for (const line of brainSettingsProblemLines(problems)) {
    console.error(`[${CLI_NAME}] ${line}`);
  }
  if (actionName === 'uninstall' && actionCommand.opts<{ dryRun?: boolean }>().dryRun === true)
    return;
  initCliLogger({
    command: commandName,
    cwd: servedFolder ?? process.cwd(),
  });
});

const argv = process.argv.slice(2);
if (followsEnvironmentProxy(argv)) followEnvironmentProxy(import.meta.url);

const dispatch = await parseCli(program, process.argv, process.cwd());
if (dispatch !== null) {
  keepLateParts('start');
  if (dispatch.logLevel !== null) applyLogLevel(dispatch.logLevel);
  initCliLogger({ command: 'open-file', cwd: process.cwd() });
  getCliLogger()?.info(
    { file: dispatch.absPath, projectOverride: dispatch.brainRoot },
    'single-file open dispatch',
  );
  const code = await runSingleFileOpen(dispatch.absPath, createRealSingleFileOpenDeps(), {
    brainRoot: dispatch.brainRoot ?? undefined,
  });
  process.exit(code);
}
