import type { TerminalCli, TerminalLaunchCommand } from '@inkeep/openknowledge-core/handoff';
import { routeNoteWindowActionToMain } from '@/lib/note-window-main-actions';
import { pageEvent, pageTarget } from '@/lib/page-event';

export interface LaunchReceipt {
  readonly settle: (sent: boolean) => void;
  readonly returned: () => boolean;
  readonly restart?: () => void;
}

export interface TerminalCliLaunchIntent {
  readonly prompt: string | null;
  readonly cli: TerminalCli;
  readonly nonce: number;
  readonly stagePaste?: string;
  readonly scratchPrompt?: string;
  readonly command?: undefined;
  readonly signInThreadId?: string;
  readonly receipt?: LaunchReceipt;
}

interface TerminalCommandLaunchIntent {
  readonly prompt: null;
  readonly cli: null;
  readonly nonce: number;
  readonly command: TerminalLaunchCommand;
  readonly label: string;
  readonly stagePaste?: undefined;
  readonly signInThreadId?: string;
  readonly receipt?: undefined;
}

export type TerminalLaunchIntent = TerminalCliLaunchIntent | TerminalCommandLaunchIntent;

export type TerminalLaunchRequest =
  | {
      readonly kind: 'cli';
      readonly prompt: string;
      readonly cli: TerminalCli;
      readonly stage: boolean;
      readonly scratchPrompt?: string;
      readonly signInThreadId?: string;
      readonly receipt?: LaunchReceipt;
    }
  | {
      readonly kind: 'command';
      readonly command: TerminalLaunchCommand;
      readonly label: string;
      readonly signInThreadId?: string;
    };

export interface TerminalLaunchOptions {
  readonly stage?: boolean;
  readonly scratchPrompt?: string;
  readonly signInThreadId?: string;
  readonly resume?: () => boolean;
  readonly onSettled?: (started: boolean) => void;
}

export interface TerminalCommandLaunchRequest {
  readonly command: TerminalLaunchCommand;
  readonly label: string;
  readonly signInThreadId?: string;
}

const terminalLaunch = pageEvent<TerminalLaunchRequest>('openknowledge:terminal-launch');

export const subscribeToTerminalLaunchRequests = terminalLaunch.subscribe;

function launchReceipt(
  onSettled: (sent: boolean) => void,
  resume: (() => boolean) | undefined,
): LaunchReceipt {
  let answer: boolean | undefined;
  return {
    settle(sent) {
      if (answer !== undefined) return;
      answer = sent;
      onSettled(sent);
    },
    returned: () => answer === false,
    restart() {
      if (answer === false && resume?.() !== false) answer = undefined;
    },
  };
}

export function requestTerminalLaunch(
  prompt: string,
  cli: TerminalCli,
  { stage = false, onSettled, resume, signInThreadId, ...scratch }: TerminalLaunchOptions = {},
  target: EventTarget = pageTarget(),
): void {
  const launch = { prompt, cli, stage, ...scratch };
  if (routeNoteWindowActionToMain({ kind: 'terminal-launch', ...launch }, target, onSettled))
    return;
  const receipt = onSettled === undefined ? undefined : launchReceipt(onSettled, resume);
  const taken = terminalLaunch.emit({ kind: 'cli', ...launch, signInThreadId, receipt }, target);
  if (!taken) receipt?.settle(false);
}

export function requestTerminalCommandLaunch(
  request: TerminalCommandLaunchRequest,
  target: EventTarget = pageTarget(),
): void {
  terminalLaunch.emit({ kind: 'command', ...request }, target);
}

export function terminalLaunchIntent(
  request: TerminalLaunchRequest,
  nonce: number,
): TerminalLaunchIntent {
  const signIn =
    request.signInThreadId === undefined ? {} : { signInThreadId: request.signInThreadId };
  if (request.kind === 'command') {
    return {
      prompt: null,
      cli: null,
      command: request.command,
      label: request.label,
      nonce,
      ...signIn,
    };
  }
  return {
    prompt: request.stage ? null : request.prompt,
    cli: request.cli,
    nonce,
    stagePaste: request.stage ? request.prompt : undefined,
    ...(request.scratchPrompt === undefined ? {} : { scratchPrompt: request.scratchPrompt }),
    ...signIn,
    ...(request.receipt === undefined ? {} : { receipt: request.receipt }),
  };
}
