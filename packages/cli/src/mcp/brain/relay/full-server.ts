import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';

export type MessageId = string | number;

export interface McpMessage {
  readonly id?: MessageId;
  readonly method?: string;
  readonly params?: Readonly<Record<string, unknown>> & {
    readonly _meta?: Readonly<Record<string, unknown>>;
  };
  readonly result?: Readonly<Record<string, unknown>>;
}

const EXIT_WAIT_MS = 5_000;

export function onLines(
  input: Readable,
  receive: (line: string) => void,
  limit?: { readonly bytes: number; readonly oversized: () => Writable },
): void {
  let held: Buffer[] = [];
  let bytes = 0;
  let oversized: Writable | undefined;
  const hold = (part: Buffer) => {
    if (oversized) return void oversized.write(part);
    held.push(part);
    bytes += part.length;
    if (limit === undefined || bytes <= limit.bytes) return;
    oversized = limit.oversized();
    for (const kept of held) oversized.write(kept);
    held = [];
  };
  input.on('data', (chunk: Buffer) => {
    let rest = chunk;
    for (let end = rest.indexOf(0x0a); end >= 0; end = rest.indexOf(0x0a)) {
      hold(rest.subarray(0, end));
      rest = rest.subarray(end + 1);
      const line = held;
      const ended = oversized;
      held = [];
      bytes = 0;
      oversized = undefined;
      if (ended) ended.end('\n');
      else receive(Buffer.concat(line).toString('utf8'));
    }
    if (rest.length > 0) hold(rest);
  });
}

function protocolMessage(line: string): McpMessage | undefined {
  try {
    const message: (McpMessage & { readonly jsonrpc?: unknown }) | null = JSON.parse(line);
    return message?.jsonrpc === '2.0' ? message : undefined;
  } catch {
    return undefined;
  }
}

export interface FullServer {
  readonly exited: Promise<void>;
  busy(): boolean;
  ending(): boolean;
  owns(id: MessageId): boolean;
  send(line: string, message: McpMessage): void;
  cancel(line: string, id: MessageId): void;
  end(): Promise<void>;
}

export function startFullServer(options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly initialize: McpMessage | undefined;
  readonly idleMs: number;
  readonly answered: (line: string, request: McpMessage | undefined) => void;
  readonly lost: (message: McpMessage, reason: string) => void;
}): FullServer {
  const child = spawn(options.command, options.args, {
    env: options.env,
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const pending = new Map<MessageId, McpMessage>();
  const { promise: exited, resolve: settle } = Promise.withResolvers<void>();
  const replayId = randomUUID();
  let ending = false;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const end = (): Promise<void> => {
    if (!ending) {
      ending = true;
      clearTimeout(idle);
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_WAIT_MS);
      void exited.then(() => clearTimeout(timer));
    }
    return exited;
  };
  const gone = (reason: string) => {
    ending = true;
    clearTimeout(idle);
    for (const message of pending.values()) options.lost(message, reason);
    pending.clear();
    settle();
  };
  const settled = (id: MessageId) => {
    pending.delete(id);
    clearTimeout(idle);
    if (pending.size === 0 && !ending) idle = setTimeout(() => void end(), options.idleMs);
  };
  child.once('error', (error) => gone(error.message));
  child.once('close', (code, signal) => gone(signal ?? `exit status ${code}`));
  child.stdin.on('error', () => undefined);
  onLines(child.stdout, (line) => {
    const message = protocolMessage(line);
    if (message === undefined) return void process.stderr.write(`[openknowledge mcp] ${line}\n`);
    if (message.id === replayId) return;
    if (message.id === undefined || message.method !== undefined)
      return options.answered(line, undefined);
    options.answered(line, pending.get(message.id));
    settled(message.id);
  });
  const write = (line: string) => child.stdin.write(`${line}\n`);
  if (options.initialize) {
    write(JSON.stringify({ ...options.initialize, id: replayId }));
    write('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  }
  return {
    exited,
    busy: () => pending.size > 0,
    ending: () => ending,
    owns: (id) => pending.has(id),
    send: (line, message) => {
      if (message.id !== undefined) {
        clearTimeout(idle);
        pending.set(message.id, message);
      }
      write(line);
    },
    cancel: (line, id) => {
      write(line);
      settled(id);
    },
    end,
  };
}
