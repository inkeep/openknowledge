import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { currentDesktopProduct } from '@inkeep/openknowledge-core/constants/product';
import { EXIT } from '../brain/generator/exit.ts';
import { uploadHandoff } from '../brain/interrupts.ts';
import { MAIN_ROOT_FLAGS, MAIN_ROOT_VALUE_OPTIONS, optionLength } from '../main-root-options.ts';
import { brainCliEntryPath, bundledBrainCli } from './bundled-brain-cli.ts';

export const BRAIN_CLI_COMMANDS: ReadonlySet<string> = new Set([
  'account',
  'brains',
  'bug_report',
  'comments',
  'exec',
  'folder-sync',
  'invitations',
  'links',
  'login',
  'logout',
  'members',
  'open',
  'properties',
  'ps',
  'publish',
  'read_asset',
  'rotate-token',
  'search',
  'settings',
  'share',
  'shared_with_me',
  'skill_registry',
  'skills',
  'start-at-login',
  'status',
  'stop',
  'trash',
  'update',
  'upload',
  'version',
  'versions',
  'workspaces',
]);
const LEADING_VALUE_OPTIONS = [...MAIN_ROOT_VALUE_OPTIONS, '--brain'];
const VERSION_REQUESTS = ['--version', '-V'];

function relayedSignals(platform: NodeJS.Platform): readonly NodeJS.Signals[] {
  return platform === 'win32' ? [] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
}

function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + constants.signals[signal];
}

export function reportSignalsAsExitCodes(): void {
  for (const signal of relayedSignals(process.platform))
    process.once(signal, () => process.exit(signalExitCode(signal)));
}

function bundledMainCli(brainCli: string | URL = import.meta.url): string | null {
  const path = fileURLToPath(new URL('../dist/cli.mjs', brainCli));
  return existsSync(path) ? path : null;
}

interface HandOff {
  spawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess;
  parent: Pick<NodeJS.Process, 'execPath' | 'platform'> & {
    stderr: Pick<NodeJS.WritableStream, 'write'>;
    on(signal: NodeJS.Signals, listener: NodeJS.SignalsListener): unknown;
    off(signal: NodeJS.Signals, listener: NodeJS.SignalsListener): unknown;
  };
}

function run(cli: string, argv: readonly string[], handOff: HandOff): Promise<number> {
  const { parent } = handOff;
  return new Promise((resolve) => {
    const upload = parent.platform !== 'win32' && argv[commandIndex(argv)] === 'upload';
    const child = handOff.spawn(parent.execPath, [cli, ...argv], {
      stdio: upload ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
      ...(upload && { env: { ...process.env, [uploadHandoff.marker]: '1' } }),
      windowsHide: true,
    });
    const relayed = relayedSignals(parent.platform);
    let uploadPhase: 'starting' | 'active' | 'released' = 'starting';
    let interruptedBeforeReady = false;
    const notify = (message: string) => {
      child.send(message, (error) => {
        if (error && message === uploadHandoff.interrupt) child.kill('SIGINT');
        else if (error && child.connected) {
          if (message !== uploadHandoff.release) {
            parent.stderr.write(`Could not reach the upload running in ${cli}: ${error.message}\n`);
          }
          child.disconnect();
        }
      });
    };
    if (upload) {
      child.on('message', (message) => {
        if (!child.connected) return;
        if (message === uploadHandoff.ready) {
          uploadPhase = 'active';
          notify(interruptedBeforeReady ? uploadHandoff.cancel : uploadHandoff.start);
        } else if (message === uploadHandoff.release) {
          uploadPhase = 'released';
          notify(uploadHandoff.release);
        }
      });
    }
    const relay = (signal: NodeJS.Signals) => {
      if (signal === 'SIGINT' && upload) {
        if (uploadPhase === 'active' && child.connected) {
          notify(uploadHandoff.interrupt);
          return;
        }
        if (uploadPhase === 'starting') interruptedBeforeReady = true;
      }
      child.kill(signal);
    };
    for (const signal of relayed) parent.on(signal, relay);
    const settle = (code: number) => {
      for (const signal of relayed) parent.off(signal, relay);
      resolve(code);
    };
    child.on('error', (error) => {
      parent.stderr.write(`Could not run ${cli}: ${error.message}\n`);
      settle(EXIT.service);
    });
    child.on('exit', (code, signal) => settle(code ?? (signal ? signalExitCode(signal) : 1)));
  });
}

function leadingOptionLength(argv: readonly string[], index: number): number {
  return optionLength(argv, index, MAIN_ROOT_FLAGS, LEADING_VALUE_OPTIONS);
}

function afterLeadingOptions(argv: readonly string[], start: number): number {
  let index = start;
  for (
    let step = leadingOptionLength(argv, index);
    step > 0;
    step = leadingOptionLength(argv, index)
  )
    index += step;
  return index;
}

function commandIndex(argv: readonly string[]): number {
  const index = afterLeadingOptions(argv, 0);
  return index < argv.length ? index : -1;
}

export function helpTopic(argv: readonly string[], index = commandIndex(argv)): string | undefined {
  if (argv[index] !== 'help') return undefined;
  return argv[afterLeadingOptions(argv, index + 1)];
}

export function isRootHelpRequest(argv: readonly string[]): boolean {
  const index = commandIndex(argv);
  const token = argv[index];
  if (token === '--help' || token === '-h') return true;
  if (token !== 'help') return false;
  const topic = helpTopic(argv, index);
  return topic === undefined || topic.startsWith('-');
}

export function requestedCommand(argv: readonly string[]): string | undefined {
  const index = commandIndex(argv);
  const word = helpTopic(argv, index) ?? argv[index];
  return word?.startsWith('-') ? undefined : word;
}

function owner(argv: readonly string[]): 'main' | 'project' | 'root-help' | null {
  const index = commandIndex(argv);
  if (index === -1) return null;
  if (isRootHelpRequest(argv)) return 'root-help';
  if (VERSION_REQUESTS.includes(argv[index] as string)) return 'main';
  const command = requestedCommand(argv);
  if (command === undefined) return null;
  return BRAIN_CLI_COMMANDS.has(command) ? 'project' : 'main';
}

export async function delegateToMainCli(
  argv: readonly string[],
  mainCli: string | null = bundledMainCli(),
  handOff: HandOff = { spawn, parent: process },
): Promise<number | null> {
  if (mainCli === null) return null;
  return owner(argv) === 'main' ? run(mainCli, argv, handOff) : null;
}

export function handsToBrainCli(
  argv: readonly string[],
  brainCli: string | null = bundledBrainCli(),
): boolean {
  const target = owner(argv);
  return target === 'project' || (target === 'root-help' && brainCli !== null);
}

export async function delegateToBrainCli(
  argv: readonly string[],
  brainCli: string | null = bundledBrainCli(),
  handOff: HandOff = { spawn, parent: process },
): Promise<number | null> {
  if (!handsToBrainCli(argv, brainCli)) return null;
  if (brainCli !== null) return run(brainCli, argv, handOff);
  handOff.parent.stderr.write(
    `The project CLI entry ${brainCliEntryPath()} is unavailable. Reinstall ${currentDesktopProduct().productName} to restore it.\n`,
  );
  return EXIT.service;
}
