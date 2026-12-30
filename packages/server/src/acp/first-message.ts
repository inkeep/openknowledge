import {
  firstMessageSettledBy,
  type LaunchFirstMessage,
  nextFirstMessageState,
  type ShownPage,
  type ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { PinoLogger } from '../logger.ts';

export type OpeningMessage = LaunchFirstMessage & {
  readonly shownPage?: ShownPage;
  readonly arrivedAt?: number;
};

export interface FirstMessageThread {
  readonly info: { readonly threadId: string; readonly agent: { readonly id: string } };
}

export interface FirstMessageHost<T extends FirstMessageThread> {
  readonly showBeforeReady: (t: T, message: OpeningMessage) => number;
  readonly echo: (t: T, message: OpeningMessage) => number;
  readonly noteSent: (t: T, message: OpeningMessage, seq: number) => void;
  readonly dispatch: (t: T, message: OpeningMessage, shownAtSeq: number) => void;
  readonly forgetTitleHint: (t: T) => void;
  readonly showStatus: (t: T) => void;
  readonly log: PinoLogger;
}

interface WaitingMessage {
  readonly message: OpeningMessage;
  readonly seq: number;
  readonly shownBeforeReady: boolean;
}

export const PAGE_TEXT_STAYS_CURRENT_MS = 10_000;

function withoutOldPageText(message: OpeningMessage): OpeningMessage {
  const { shownPage, arrivedAt = Number.NEGATIVE_INFINITY } = message;
  if (shownPage?.text === undefined || performance.now() - arrivedAt <= PAGE_TEXT_STAYS_CURRENT_MS)
    return message;
  return { ...message, shownPage: { path: shownPage.path, version: shownPage.version } };
}

export class FirstMessages<T extends FirstMessageThread> {
  private readonly waiting = new WeakMap<T, WaitingMessage>();
  private readonly host: FirstMessageHost<T>;

  constructor(host: FirstMessageHost<T>) {
    this.host = host;
  }

  showAtLaunch(t: T, message: OpeningMessage | null): void {
    if (message === null) return;
    const seq = this.host.showBeforeReady(t, message);
    this.waiting.set(t, { message, seq, shownBeforeReady: true });
  }

  showAtResume(t: T, message: OpeningMessage | null): void {
    if (message === null) {
      this.waiting.delete(t);
      return;
    }
    const seq = this.host.echo(t, message);
    this.waiting.set(t, { message, seq, shownBeforeReady: false });
  }

  holdsBackPrompts(t: T): boolean {
    return this.waiting.has(t);
  }

  unsent(t: T): (OpeningMessage & { readonly resendOfSeq: number }) | null {
    const waiting = this.waiting.get(t);
    return waiting === undefined ? null : { ...waiting.message, resendOfSeq: waiting.seq };
  }

  forget(t: T): void {
    this.waiting.delete(t);
  }

  send(t: T): void {
    const waiting = this.waiting.get(t);
    if (waiting === undefined) return;
    this.waiting.delete(t);
    if (waiting.shownBeforeReady) this.host.noteSent(t, waiting.message, waiting.seq);
    this.host.dispatch(t, withoutOldPageText(waiting.message), waiting.seq);
  }

  statusChanged(t: T, status: ThreadStatus): void {
    const waiting = this.waiting.get(t);
    if (waiting === undefined || !waiting.shownBeforeReady) return;
    const shown = { fate: 'pending', seq: waiting.seq } as const;
    const next = nextFirstMessageState(
      shown,
      { kind: 'status', status, ts: Date.now() },
      waiting.seq + 1,
    );
    if (firstMessageSettledBy(shown, next)?.fate !== 'unsent') return;
    this.waiting.delete(t);
    this.host.forgetTitleHint(t);
    this.host.log.info(
      { threadId: t.info.threadId, agentId: t.info.agent.id, status },
      '[acp-threads] pending first message dropped: the launch settled without starting a turn',
    );
  }

  settleAfterHostRestart(t: T): void {
    this.host.showStatus(t);
  }
}
