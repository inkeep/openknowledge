import type { Readable, Writable } from 'node:stream';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CancelledNotificationSchema,
  type JSONRPCMessage,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';
import { createCappedStdioTransport } from '../shared/stdin-message-cap.ts';

interface BridgeStdioToHttpMcpOptions {
  stderr?: NodeJS.WritableStream;
  stdin?: Readable;
  stdout?: Writable;
  onclose?: () => void;
  createStdioTransport?: (stdin: Readable | undefined, stdout: Writable | undefined) => Transport;
  createHttpTransport: (url: URL) => Transport;
}

function requestIdOf(message: JSONRPCMessage): RequestId | undefined {
  return 'method' in message && 'id' in message ? message.id : undefined;
}

function maybeProtocolVersion(message: JSONRPCMessage): string | undefined {
  if (!message || typeof message !== 'object' || !('result' in message)) return undefined;
  const result = message.result;
  if (!result || typeof result !== 'object' || !('protocolVersion' in result)) return undefined;
  const version = result.protocolVersion;
  return typeof version === 'string' ? version : undefined;
}

function toErrorResponse(id: RequestId, err: unknown): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32000,
      message: err instanceof Error ? err.message : String(err),
    },
  };
}

export async function bridgeStdioToHttpMcp(
  endpointUrl: string,
  opts: BridgeStdioToHttpMcpOptions,
): Promise<{ close: () => Promise<void> }> {
  const input = opts.stdin ?? process.stdin;
  const stderr = opts.stderr ?? process.stderr;
  const stdio: Transport = opts.createStdioTransport
    ? opts.createStdioTransport(opts.stdin, opts.stdout)
    : createCappedStdioTransport(input, opts.stdout, (line) =>
        stderr.write(`[mcp-shim] ${line}\n`),
      );
  const http = opts.createHttpTransport(new URL(endpointUrl));

  const pending = new Map<RequestId | symbol, JSONRPCMessage>();
  let closed = false;

  const closeBoth = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    input.off('end', onInputEnd);
    input.off('close', onInputEnd);
    pending.clear();
    opts.onclose?.();
    await Promise.allSettled([stdio.close(), http.close()]);
  };

  function onInputEnd(): void {
    void closeBoth();
  }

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
    try {
      await http.send(message);
    } catch (err) {
      if (closed) return;
      const id = requestIdOf(message);
      if (id === undefined) {
        stderr.write(
          `[mcp-shim] failed to forward stdio notification: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return;
      }
      try {
        await stdio.send(toErrorResponse(id, err));
      } catch (sendErr) {
        stderr.write(
          `[mcp-shim] failed to write stdio error response: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}\n`,
        );
      }
    }
  }

  let forwarding = false;
  async function drain(): Promise<void> {
    forwarding = true;
    for (const [key, message] of pending) {
      pending.delete(key);
      await forward(message);
    }
    forwarding = false;
  }

  stdio.onmessage = (message) => {
    if (closed) return;
    const cancelledId = CancelledNotificationSchema.safeParse(message).data?.params.requestId;
    if (cancelledId !== undefined && !('id' in message)) {
      if (!pending.delete(cancelledId)) void forward(message);
      return;
    }
    pending.set(requestIdOf(message) ?? Symbol(), message);
    if (!forwarding) void drain();
  };

  http.onmessage = (message) => {
    if (closed) return;
    const protocolVersion = maybeProtocolVersion(message);
    if (protocolVersion) http.setProtocolVersion?.(protocolVersion);
    void stdio.send(message).catch((err) => {
      stderr.write(
        `[mcp-shim] failed to write stdio response: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    });
  };

  try {
    await http.start();
    input.once('end', onInputEnd);
    input.once('close', onInputEnd);
    await stdio.start();
    if (input.readableEnded || input.destroyed) await closeBoth();
  } catch (err) {
    await closeBoth();
    throw err;
  }

  return { close: closeBoth };
}
