import { shellSingleQuote, type TerminalLaunchCommand } from '@inkeep/openknowledge-core/handoff';
import { pageEvent } from '@/lib/page-event';

export type TerminalCommandId = 'git-status';

const TERMINAL_COMMANDS: Record<TerminalCommandId, TerminalLaunchCommand> = {
  'git-status': {
    executable: 'git',
    args: ['status'],
  },
};

function posixCommandToken(token: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/u.test(token) ? token : shellSingleQuote(token);
}

export function terminalCommandFor(id: string): string | undefined {
  if (!Object.hasOwn(TERMINAL_COMMANDS, id)) return undefined;
  const command = TERMINAL_COMMANDS[id as TerminalCommandId];
  return [command.executable, ...command.args].map(posixCommandToken).join(' ');
}

export function windowsTerminalCommandFor(id: string): TerminalLaunchCommand | undefined {
  return Object.hasOwn(TERMINAL_COMMANDS, id)
    ? TERMINAL_COMMANDS[id as TerminalCommandId]
    : undefined;
}

export const { emit: requestTerminalCommand, subscribe: subscribeToTerminalCommandRequests } =
  pageEvent<TerminalCommandId>('openknowledge:terminal-command');
