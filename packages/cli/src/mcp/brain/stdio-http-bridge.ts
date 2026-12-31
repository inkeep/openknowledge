import type { Readable, Writable } from 'node:stream';
import { CLOUD_TOKEN_PROVIDER_TIMEOUT_MS } from '@inkeep/openknowledge-core/cloud-token-client';
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CancelledNotificationSchema,
  type JSONRPCMessage,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';
import { createCappedStdioTransport } from '../shared/stdin-message-cap.ts';

const QUIET_DRAIN_LIMIT_MS = CLOUD_TOKEN_PROVIDER_TIMEOUT_MS + DEFAULT_REQUEST_TIMEOUT_MSEC;
const CLOUD_WENT_QUIET = `Standard input ended, then nothing arrived from Cloud for ${QUIET_DRAIN_LIMIT_MS / 1000} seconds`;
const MAY_HAVE_RUN = `${CLOUD_WENT_QUIET}. This request may already have run, so check the current state before trying again.`;
const NEVER_SENT = `${CLOUD_WENT_QUIET}. This request was still waiting to be sent, so nothing ran.`;

interface BridgeStdioToHttpMcpOptions {
  stderr?: NodeJS.WritableStream;
  stdin?: Readable;
  stdout?: Writable;
  onclose?: () => void;
  answerLocally?: (message: JSONRPCMessage) => JSONRPCMessage | undefined;
  createStdioTransport?: (
    stdin: Readable | undefined,
    stdout: Writable | undefined,
    onInputEnd: () => void,
  ) => Transport;
  createHttpTransport: (url: URL) => Transport;
}

function requestIdOf(message: JSONRPCMessage): RequestId | undefined {
  return 'method' in message && 'id' in message ? message.id : undefined;
}

function answeredIdOf(message: JSONRPCMessage): RequestId | undefined {
  return 'method' in message ? undefined : message.id;
}

function maybeProtocolVersion(message: JSONRPCMessage): string | undefined {
  if (!message || typeof message !== 'object' || !('result' in message)) return undefined;
  const result = message.result;
  if (!result || typeof result !== 'object' || !('protocolVersion' in result)) return undefined;
  const version = result.protocolVersion;
  return typeof version === 'string' ? version : undefined;
}

function toErrorResponse(
  id: RequestId,
  message: string,
  data?: { appliedNothing: true },
): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32000, message, ...(data === undefined ? {} : { data }) },
  };
}

export async function bridgeStdioToHttpMcp(
  endpointUrl: string,
  opts: BridgeStdioToHttpMcpOptions,
): Promise<{ close: () => Promise<void> }> {
  const input = opts.stdin ?? process.stdin;
  const output = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  let closed = false;
  let inputEnded = false;
  let forwarding = false;
  let writes: Promise<void> = Promise.resolve();
  let drainLimit: NodeJS.Timeout | undefined;

  const pending = new Map<RequestId | symbol, JSONRPCMessage>();
  const unanswered = new Set<RequestId>();

  const closeBoth = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearTimeout(drainLimit);
    input.off('close', onInputClose);
    output.off('close', onOutputClose);
    pending.clear();
    opts.onclose?.();
    await Promise.allSettled([stdio.close(), http.close()]);
  };

  function renewDrainLimit(): void {
    if (closed || !inputEnded) return;
    clearTimeout(drainLimit);
    drainLimit = setTimeout(giveUpOnCloud, QUIET_DRAIN_LIMIT_MS);
  }

  function giveUpOnCloud(): void {
    stderr.write(`[mcp-shim] ${CLOUD_WENT_QUIET}; closing\n`);
    for (const id of unanswered) writeToHost(toErrorResponse(id, MAY_HAVE_RUN));
    for (const message of pending.values()) {
      const id = requestIdOf(message);
      if (id !== undefined) writeToHost(toErrorResponse(id, NEVER_SENT, { appliedNothing: true }));
    }
    void closeBoth();
  }

  async function maybeFinish(): Promise<void> {
    if (closed || !inputEnded || forwarding || unanswered.size > 0) return;
    clearTimeout(drainLimit);
    await writes;
    await closeBoth();
  }

  async function onInputEnd(): Promise<void> {
    if (inputEnded) return;
    inputEnded = true;
    renewDrainLimit();
    await maybeFinish();
  }

  function onInputClose(): void {
    if (!inputEnded) void closeBoth();
  }

  function onOutputClose(): void {
    void closeBoth();
  }

  function onOutputError(err: NodeJS.ErrnoException): void {
    if (err.code !== 'EPIPE') throw err;
    void closeBoth();
  }

  function writeToHost(message: JSONRPCMessage): void {
    const send = () =>
      stdio.send(message).catch((err) => {
        if (closed) return;
        stderr.write(
          `[mcp-shim] failed to write stdio response: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
    writes = writes.then(send);
  }

  const stdio: Transport = opts.createStdioTransport
    ? opts.createStdioTransport(opts.stdin, opts.stdout, onInputEnd)
    : createCappedStdioTransport(
        input,
        opts.stdout,
        (line) => stderr.write(`[mcp-shim] ${line}\n`),
        onInputEnd,
      );
  const http = opts.createHttpTransport(new URL(endpointUrl));

  stdio.onerror = (err) => {
    stderr.write(`[mcp-shim] stdio error: ${err.message}\n`);
  };
  http.onerror = (err) => {
    if (closed) return;
    stderr.write(`[mcp-shim] HTTP transport error: ${err.message}\n`);
  };
  stdio.onclose = () => {
    void closeBoth();
  };
  http.onclose = () => {
    void closeBoth();
  };

  async function forward(message: JSONRPCMessage): Promise<void> {
    const id = requestIdOf(message);
    if (id !== undefined) unanswered.add(id);
    try {
      await http.send(message);
    } catch (err) {
      if (closed) return;
      if (id === undefined) {
        stderr.write(
          `[mcp-shim] failed to forward stdio notification: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return;
      }
      unanswered.delete(id);
      try {
        await stdio.send(toErrorResponse(id, err instanceof Error ? err.message : String(err)));
      } catch (sendErr) {
        stderr.write(
          `[mcp-shim] failed to write stdio error response: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}\n`,
        );
      }
    }
  }

  async function drain(): Promise<void> {
    forwarding = true;
    for (const [key, message] of pending) {
      pending.delete(key);
      renewDrainLimit();
      await forward(message);
    }
    forwarding = false;
    await maybeFinish();
  }

  stdio.onmessage = (message) => {
    if (closed) return;
    const local = opts.answerLocally?.(message);
    if (local !== undefined) {
      writeToHost(local);
      return;
    }
    const cancelledId = CancelledNotificationSchema.safeParse(message).data?.params.requestId;
    if (cancelledId !== undefined && !('id' in message)) {
      if (!pending.delete(cancelledId)) {
        unanswered.delete(cancelledId);
        void forward(message);
      }
      return;
    }
    pending.set(requestIdOf(message) ?? Symbol(), message);
    if (!forwarding) void drain();
  };

  http.onmessage = (message) => {
    if (closed) return;
    const protocolVersion = maybeProtocolVersion(message);
    if (protocolVersion) http.setProtocolVersion?.(protocolVersion);
    writeToHost(message);
    renewDrainLimit();
    const answeredId = answeredIdOf(message);
    if (answeredId !== undefined) unanswered.delete(answeredId);
    void maybeFinish();
  };

  try {
    await http.start();
    input.once('close', onInputClose);
    output.once('close', onOutputClose);
    output.on('error', onOutputError);
    await stdio.start();
    if (output.destroyed || output.writableEnded) await closeBoth();
    else if (input.readableEnded) await onInputEnd();
    else if (input.destroyed) await closeBoth();
  } catch (err) {
    await closeBoth();
    throw err;
  }

  return { close: closeBoth };
}
