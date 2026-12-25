import {
  buildPosixCliLaunch,
  buildWindowsCliLaunch,
  composeScratchLaunchPrompt,
  type TerminalLaunchCommand,
  type TerminalScratchNote,
} from '@inkeep/openknowledge-core/handoff';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import type { TerminalCliLaunchIntent } from './handoff/terminal-launch-events';

export interface CliLaunchText {
  readonly prompt: string | null;
  readonly stagePaste: string | undefined;
}

export type ResolvedCliLaunch =
  | {
      readonly kind: 'launch';
      readonly command: TerminalLaunchCommand;
      readonly text: CliLaunchText;
    }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unverified' };

function cliLaunchText(
  intent: TerminalCliLaunchIntent,
  scratchNote: TerminalScratchNote | undefined,
): CliLaunchText {
  if (scratchNote === undefined) return { prompt: intent.prompt, stagePaste: intent.stagePaste };
  if (intent.prompt === null && intent.stagePaste !== undefined && intent.stagePaste !== '') {
    return {
      prompt: null,
      stagePaste: composeScratchLaunchPrompt(
        scratchNote,
        intent.scratchPrompt ?? intent.stagePaste,
      ),
    };
  }
  return {
    prompt: composeScratchLaunchPrompt(scratchNote, intent.scratchPrompt ?? intent.prompt),
    stagePaste: intent.stagePaste,
  };
}

export async function resolveCliLaunch(
  intent: TerminalCliLaunchIntent,
  {
    terminal,
    platform,
    cancelled,
  }: {
    readonly terminal: Pick<OkDesktopBridge['terminal'], 'claudePreflight' | 'cliPreflight'>;
    readonly platform: OkDesktopBridge['platform'];
    readonly cancelled: () => boolean;
  },
): Promise<ResolvedCliLaunch> {
  const { cli } = intent;
  const launchWith = (
    scratchNote: TerminalScratchNote | undefined,
    approval: Parameters<typeof buildPosixCliLaunch>[2],
  ): ResolvedCliLaunch => {
    const text = cliLaunchText(intent, scratchNote);
    const build = platform === 'win32' ? buildWindowsCliLaunch : buildPosixCliLaunch;
    return { kind: 'launch', command: build(cli, text.prompt, approval), text };
  };
  try {
    if (cli === 'claude') {
      const fresh = await terminal.claudePreflight();
      if (fresh.claude !== 'present')
        return { kind: fresh.claude === 'not-found' ? 'not-found' : 'unverified' };
      return launchWith(fresh.scratchNote, {
        mcpPreApprove: fresh.mcpPreApprovable === true,
        mcpServerName: fresh.mcpServerName,
      });
    }
    let found = await terminal.cliPreflight(cli);
    if (found.onPath === 'unknown' && !cancelled()) found = await terminal.cliPreflight(cli);
    if (found.onPath !== 'present')
      return { kind: found.onPath === 'not-found' ? 'not-found' : 'unverified' };
    return launchWith(found.scratchNote, {});
  } catch (err) {
    console.warn('[terminal] cli preflight failed', { cli, err });
    return { kind: 'unverified' };
  }
}
