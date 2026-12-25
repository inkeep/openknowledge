import { Socket } from 'node:net';
import type { Writable } from 'node:stream';
import { requestedCommand } from './commands/brain-delegate.ts';

const BACKGROUND_COMMANDS: ReadonlySet<string | undefined> = new Set([undefined, 'start', 'host']);

export function outliveUnwritableLog(argv: readonly string[]): void {
  if (!BACKGROUND_COMMANDS.has(requestedCommand(argv))) return;
  const outputs: readonly Writable[] = [process.stdout, process.stderr];
  for (const output of outputs) {
    const terminalOrPipe = output instanceof Socket;
    if (!terminalOrPipe) output.on('error', () => {});
  }
}
