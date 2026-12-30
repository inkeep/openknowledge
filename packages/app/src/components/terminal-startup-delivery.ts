import {
  BRACKETED_PASTE_ENABLE_MARKER,
  startupDialogFor,
  startupInjectionFor,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import { stripAnsi } from '@/lib/acp/terminal-text';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';

export const STAGE_PASTE_SETTLE_MS = 500;
export const STAGE_PASTE_CAP_MS = 4000;
export const RUNNING_SIGNATURE_WAIT_MS = 12_000;
const STARTUP_OUTPUT_SCAN_CHARS = 8192;

export type PendingDelivery =
  | {
      readonly kind: 'inject';
      readonly cli: TerminalCli;
      readonly bytes: string;
      readonly stagedBytes: string;
    }
  | { readonly kind: 'stage'; readonly cli: TerminalCli; readonly text: string };

export interface StartupDelivery {
  readonly read: (output: string) => void;
  readonly cancel: (reason?: 'cli-exited' | 'interrupted') => void;
  readonly sawDialog: () => boolean;
}

type StartupRequest =
  | Pick<PendingDelivery, 'kind' | 'cli'>
  | { readonly kind: 'command'; readonly cli: TerminalCli };

function deliveryTiming(
  { kind, cli }: StartupRequest,
  platform: OkDesktopBridge['platform'],
): { readonly marker: string | undefined; readonly settleMs: number; readonly capMs: number } {
  if (kind === 'command')
    return { marker: undefined, settleMs: 0, capMs: RUNNING_SIGNATURE_WAIT_MS };
  if (kind === 'stage')
    return {
      marker: BRACKETED_PASTE_ENABLE_MARKER,
      settleMs: STAGE_PASTE_SETTLE_MS,
      capMs: STAGE_PASTE_CAP_MS,
    };
  const injection = startupInjectionFor(cli, platform);
  const settleMs = injection?.settleMs ?? STAGE_PASTE_SETTLE_MS;
  return { marker: injection?.readyMarker, settleMs, capMs: injection?.capMs ?? settleMs };
}

export function armStartupDelivery({
  pending,
  platform,
  ptyId,
  outputSeen,
  onSettled,
}: {
  readonly pending: StartupRequest;
  readonly platform: OkDesktopBridge['platform'];
  readonly ptyId: string | null;
  readonly outputSeen: boolean;
  readonly onSettled: (outcome: 'deliver' | 'drop') => void;
}): StartupDelivery {
  const { cli, kind } = pending;
  const { marker, settleMs, capMs } = deliveryTiming(pending, platform);
  const dialog = startupDialogFor(cli);
  const dialogKey = dialog?.marker.replace(/\s+/g, '');
  const readyOnlyWhenRunning = kind === 'command' || dialog?.deliverOnlyWhenRunning === true;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let capTimer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let fallbacksArmed = false;
  let dialogSeen = false;
  let dialogShown = false;
  let readySeen = false;
  let seen = '';

  const showsDialog = (text: string): boolean =>
    dialogKey !== undefined && stripAnsi(text).replace(/\s+/g, '').includes(dialogKey);
  const dialogEnd = (text: string): number => {
    if (!showsDialog(text)) return -1;
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (showsDialog(text.slice(0, mid))) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const clearTimers = (): void => {
    if (settleTimer !== undefined) clearTimeout(settleTimer);
    if (capTimer !== undefined) clearTimeout(capTimer);
    settleTimer = undefined;
    capTimer = undefined;
  };
  const settle = (outcome: 'deliver' | 'drop'): void => {
    if (settled) return;
    settled = true;
    clearTimers();
    onSettled(outcome);
  };
  const deliver = (): void => settle('deliver');
  const drop = (
    reason: 'no-running-signature-after-answer' | 'cli-exited' | 'interrupted' | 'not-ready',
  ): void => {
    console.warn(
      JSON.stringify({ event: 'terminal-startup-text-dropped', ptyId, cli, kind, reason, capMs }),
    );
    settle('drop');
  };
  const armFallbacks = (): void => {
    if (fallbacksArmed) return;
    fallbacksArmed = true;
    capTimer = setTimeout(
      () => {
        if (kind === 'inject' && platform !== 'win32' && !readySeen) drop('not-ready');
        else deliver();
      },
      readyOnlyWhenRunning ? RUNNING_SIGNATURE_WAIT_MS : capMs,
    );
    if (marker === undefined && !readyOnlyWhenRunning) settleTimer = setTimeout(deliver, settleMs);
  };
  const showsReady = (text: string): boolean => {
    if (kind === 'command' && !dialogSeen)
      return (dialog?.cliRunningUnasked ?? dialog?.cliRunning)?.test(text) === true;
    return dialogSeen || readyOnlyWhenRunning
      ? dialog?.cliRunning.test(text) === true
      : marker !== undefined && text.includes(marker);
  };

  if (outputSeen) armFallbacks();

  return {
    read(output) {
      if (settled) return;
      armFallbacks();
      seen += output;
      if (dialog?.exited !== undefined && seen.includes(dialog.exited)) {
        drop('cli-exited');
        return;
      }
      for (;;) {
        if (dialogShown && dialog !== undefined) {
          if (dialog.cliRunning.test(seen)) {
            dialogShown = false;
          } else {
            const answered = seen.indexOf(dialog.answered);
            if (answered === -1) break;
            dialogShown = false;
            seen = seen.slice(answered + dialog.answered.length);
            capTimer = setTimeout(() => drop('no-running-signature-after-answer'), capMs);
          }
        }
        const shownUntil = dialogEnd(seen);
        if (shownUntil !== -1) {
          dialogSeen = true;
          dialogShown = true;
          readySeen = false;
          seen = seen.slice(shownUntil);
          clearTimers();
          continue;
        }
        if (!readySeen && showsReady(seen)) {
          if (kind === 'command') {
            deliver();
            return;
          }
          readySeen = true;
          if (dialogSeen || readyOnlyWhenRunning) clearTimers();
          if (settleTimer === undefined) settleTimer = setTimeout(deliver, settleMs);
        }
        break;
      }
      seen = seen.slice(-STARTUP_OUTPUT_SCAN_CHARS);
    },
    sawDialog: () => dialogSeen,
    cancel(reason) {
      if (settled) return;
      if (reason !== undefined) return drop(reason);
      settled = true;
      clearTimers();
    },
  };
}
