import { execFileSync, spawn } from 'node:child_process';
import { onTestFinished, vi } from 'vitest';
import {
  CLI_ENTRY,
  type HostHome,
} from '../../../background-host/testing/host-process.test-helper.ts';

export const MODERN = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'relay-test', version: '1' },
};

interface Answer {
  readonly id?: number | string | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: {
    readonly tools?: readonly { readonly name: string }[];
    readonly isError?: boolean;
    readonly structuredContent?: {
      readonly stdout?: string;
      readonly error?: { readonly code: string; readonly data?: Record<string, unknown> };
    };
  };
  readonly error?: { readonly code: number; readonly data?: Record<string, unknown> };
}

export function openSession(hostHome: HostHome & { entry?: string }, ...options: string[]) {
  const argv = options.includes('mcp') ? options : [...options, 'mcp'];
  const child = spawn(process.execPath, [hostHome.entry ?? CLI_ENTRY, ...argv], {
    cwd: hostHome.home,
    env: hostHome.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let exit: string | undefined;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('error', (error) => {
    stderr += `${error.message}\n`;
  });
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code, signal) => {
      exit = signal === null ? `exit ${code}` : `signal ${signal}`;
      resolve();
    });
  });
  const waitFor = async <T extends object>(
    read: () => T | undefined,
    label: string,
    timeout: number,
  ): Promise<T> => {
    try {
      return await vi.waitUntil(
        () => {
          const result = read();
          if (result === undefined && exit !== undefined) throw new Error(`CLI ended with ${exit}`);
          return result;
        },
        { timeout, interval: 20 },
      );
    } catch (cause) {
      throw new Error(
        `Waiting for ${label} (CLI ${exit ?? 'still running'}): ${stderr.trim() || '(no stderr)'}`,
        { cause },
      );
    }
  };
  onTestFinished(async () => {
    child.stdin.end();
    await closed;
  });
  const received: Answer[] = [];
  let buffer = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      received.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  let nextId = 0;
  const send = (message: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = async (method: string, params: object = {}) => {
    const id = ++nextId;
    send({ id, method, params });
    return waitFor(
      () => received.find((answer) => answer.id === id),
      `CLI reply to ${method} (${id})`,
      60_000,
    );
  };
  const run = async (command: string, meta?: object) => {
    const answer = await request('tools/call', {
      name: 'exec',
      arguments: { brain: 'projects/notes', command },
      ...(meta === undefined ? {} : { _meta: meta }),
    });
    return answer.result?.structuredContent?.stdout;
  };
  const initialize = async () => {
    const answer = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'relay-test', version: '1' },
    });
    send({ method: 'notifications/initialized' });
    return answer;
  };
  const startSleep = (id: string, meta?: object) =>
    send({
      id,
      method: 'tools/call',
      params: {
        name: 'exec',
        arguments: { brain: 'projects/notes', command: 'sleep 30' },
        ...(meta === undefined ? {} : { _meta: meta }),
      },
    });
  const cancel = (requestId: string) =>
    send({ method: 'notifications/cancelled', params: { requestId } });
  return {
    stdin: child.stdin,
    pid: child.pid ?? 0,
    received,
    send,
    request,
    waitFor,
    run,
    initialize,
    startSleep,
    cancel,
  };
}

export function childrenOf(pid: number): string[] {
  return execFileSync('ps', ['-Aww', '-o', 'ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${pid} `) && line.includes(CLI_ENTRY));
}
