import {
  parseThreadClientFrame,
  type ThreadClientFrame,
  type ThreadEvent,
  type ThreadInfo,
  type ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { graphemePrefix } from '@inkeep/openknowledge-core/utils/grapheme-clip';
import { onTestFinished } from 'vitest';

type CreateFrame = Extract<ThreadClientFrame, { op: 'create' }>;
type ThreadsFrame = Extract<ThreadServerFrame, { op: 'threads' }>;

export interface BrainThreadServerOptions {
  readonly threads: readonly ThreadInfo[];
  readonly maxThreads: number;
  readonly transcripts?: Readonly<Record<string, readonly ThreadEvent[]>>;
  readonly createThread?: (frame: CreateFrame) => ThreadInfo;
  readonly attachmentCapabilities?: ThreadsFrame['attachmentCapabilities'];
  readonly leavesPromptsUnanswered?: true;
}

export interface BrainThreadServer {
  readonly threads: readonly ThreadInfo[];
  readonly maxThreads: number;
  readonly WebSocket: typeof WebSocket;
  readonly GoneWebSocket: typeof WebSocket;
  readonly received: () => readonly ThreadClientFrame[];
  readonly push: (frame: ThreadServerFrame) => void;
  readonly emit: (threadId: string, event: ThreadEvent) => void;
  readonly openSockets: () => number;
  readonly endThreads: () => void;
  readonly startedElsewhere: (thread: ThreadInfo) => void;
  readonly openSocketUrls: () => readonly string[];
}

const TITLE_MAX_CHARS = 48;

function clampedTitle(raw: string): string {
  const line = (raw.trim().split('\n')[0] ?? '').trim();
  if (line.length <= TITLE_MAX_CHARS) return line;
  const hard = graphemePrefix(line, TITLE_MAX_CHARS - 1);
  const lastSpace = hard.lastIndexOf(' ');
  return `${(lastSpace >= TITLE_MAX_CHARS / 2 ? hard.slice(0, lastSpace) : hard).trimEnd()}…`;
}

export function brainThreadServer(options: BrainThreadServerOptions): BrainThreadServer {
  const threads = [...options.threads];
  const { maxThreads } = options;
  const received: ThreadClientFrame[] = [];
  const sockets: ThreadSocket[] = [];
  const nextSeq = new Map<string, number>(
    threads.map((thread) => [
      thread.threadId,
      (options.transcripts?.[thread.threadId] ?? []).length,
    ]),
  );

  function updated(threadId: string, change: Partial<ThreadInfo>): ThreadServerFrame[] {
    const index = threads.findIndex((listed) => listed.threadId === threadId);
    const thread = threads[index];
    if (thread === undefined) return [];
    const info = { ...thread, ...change };
    threads[index] = info;
    return [{ op: 'info', info }];
  }
  onTestFinished(() => {
    for (const socket of sockets) socket.close();
  });

  function subscribed(threadId: string, sinceSeq: number): ThreadServerFrame[] {
    const thread = threads.find((listed) => listed.threadId === threadId);
    if (thread === undefined) throw new Error(`The thread list has no ${threadId}`);
    const fromSeq = Math.max(sinceSeq, 0);
    const replay = (options.transcripts?.[threadId] ?? []).slice(fromSeq);
    return [
      { op: 'subscribed', threadId, fromSeq, info: thread },
      ...(replay.length === 0
        ? []
        : [{ op: 'events' as const, threadId, fromSeq, events: replay }]),
    ];
  }

  function answer(socket: ThreadSocket, request: ThreadClientFrame | null): ThreadServerFrame[] {
    switch (request?.op) {
      case 'list':
        return [
          {
            op: 'threads',
            threads: [...threads],
            ...(options.attachmentCapabilities === undefined
              ? {}
              : { attachmentCapabilities: options.attachmentCapabilities }),
          },
        ];
      case 'subscribe':
        socket.subscribed.add(request.threadId);
        return subscribed(request.threadId, request.sinceSeq ?? 0);
      case 'unsubscribe':
        socket.subscribed.delete(request.threadId);
        return [];
      case 'cancel':
      case 'permission_response':
      case 'elicitation_response':
      case 'intent':
      case 'intent_withdraw':
      case 'resume':
        return [];
      case 'close':
        socket.subscribed.delete(request.threadId);
        return updated(request.threadId, { archived: true });
      case 'delete': {
        const index = threads.findIndex((listed) => listed.threadId === request.threadId);
        if (index !== -1) threads.splice(index, 1);
        return [{ op: 'threads', threads: [...threads] }];
      }
      case 'rename': {
        const title = clampedTitle(request.title);
        const known = threads.find(({ threadId }) => threadId === request.threadId);
        return known?.title === title && socket.subscribed.has(request.threadId)
          ? []
          : updated(request.threadId, { title });
      }
      case 'prompt':
        return options.leavesPromptsUnanswered === true
          ? []
          : [{ op: 'message_accepted', reqId: request.reqId }];
      case 'create': {
        if (options.createThread === undefined)
          throw new Error('The thread list has no answer for create');
        if (threads.filter((thread) => thread.archived !== true).length >= maxThreads)
          return [
            {
              op: 'error',
              code: 'capacity',
              reqId: request.reqId,
              message: `maximum of ${maxThreads} concurrent agent threads`,
            },
          ];
        const info = options.createThread(request);
        threads.push(info);
        socket.subscribed.add(info.threadId);
        return [{ op: 'created', reqId: request.reqId, info }, ...subscribed(info.threadId, 0)];
      }
      default:
        throw new Error(`The thread list has no answer for ${request?.op}`);
    }
  }

  class ThreadSocket {
    readonly url: string;
    readonly subscribed = new Set<string>();
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    onmessage: ((event: MessageEvent<string>) => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(url: string | URL) {
      this.url = String(url);
      sockets.push(this);
      queueMicrotask(() => this.arrive());
    }

    protected arrive(): void {
      this.readyState = 1;
      this.onopen?.();
    }

    send(raw: string): void {
      const request = parseThreadClientFrame(raw);
      if (request !== null) received.push(request);
      for (const response of answer(this, request)) {
        queueMicrotask(() =>
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(response) })),
        );
      }
    }

    deliver(frame: ThreadServerFrame): void {
      if (this.readyState !== 1) return;
      this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
    }

    close(): void {
      this.readyState = 3;
    }
  }

  class GoneSocket extends ThreadSocket {
    protected override arrive(): void {
      this.readyState = 3;
      this.onclose?.({ code: 1006 });
    }
  }

  function push(frame: ThreadServerFrame): void {
    const open = sockets.filter((socket) => socket.readyState === 1);
    if (open.length === 0) throw new Error('The thread server has no open socket to push to');
    if (frame.op === 'info') {
      const listed = threads.findIndex((thread) => thread.threadId === frame.info.threadId);
      if (listed !== -1) threads[listed] = frame.info;
    }
    for (const socket of open) socket.deliver(frame);
  }

  return {
    get threads() {
      return [...threads];
    },
    maxThreads,
    WebSocket: ThreadSocket as unknown as typeof WebSocket,
    GoneWebSocket: GoneSocket as unknown as typeof WebSocket,
    received: () => [...received],
    push,
    openSocketUrls: () =>
      sockets.flatMap((socket) => (socket.readyState === 1 ? [socket.url] : [])),
    emit(threadId, event) {
      const seq = nextSeq.get(threadId) ?? 0;
      nextSeq.set(threadId, seq + 1);
      push({ op: 'event', threadId, seq, event });
    },
    openSockets: () => sockets.filter((socket) => socket.readyState === 1).length,
    startedElsewhere: (thread) => {
      threads.push(thread);
    },
    endThreads: () => {
      for (const [index, thread] of threads.entries())
        threads[index] = { ...thread, archived: true };
    },
  };
}
