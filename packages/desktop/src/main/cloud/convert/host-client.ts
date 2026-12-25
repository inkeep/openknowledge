import type {
  ConvertHostIncoming,
  ConvertHostOutgoing,
  ConvertHostRequest,
  ConvertHostResults,
} from '../../../shared/convert-host-protocol.ts';
import type { ConvertHostClient } from './coordinator.ts';
import { ConvertHostRequestError } from './errors.ts';

export interface ConvertHostProcess {
  postMessage(message: ConvertHostIncoming): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  kill(): boolean;
}

interface Pending {
  readonly step: ConvertHostRequest['kind'];
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly onProgress: ((done: number, total: number) => void) | undefined;
}

type ConvertHostLifecycle =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly child: ConvertHostProcess }
  | { readonly kind: 'closed'; readonly reason: ConvertHostClosedReason };

type ConvertHostClosedReason =
  | { readonly kind: 'disposed' }
  | { readonly kind: 'exited'; readonly code: number | null };

function closedMessage(reason: ConvertHostClosedReason): string {
  return reason.kind === 'disposed'
    ? 'The conversion helper was closed'
    : `The conversion helper stopped: it exited unexpectedly (code ${reason.code ?? 'none'})`;
}

function isOutgoing(value: unknown): value is ConvertHostOutgoing {
  if (typeof value !== 'object' || value === null) return false;
  const { type, id } = value as { type?: unknown; id?: unknown };
  return (type === 'progress' || type === 'response') && typeof id === 'string';
}

export function createConvertHostClient(options: {
  readonly fork: () => ConvertHostProcess;
  readonly nativeBindingRoot: string | null;
  readonly randomUUID: () => string;
}): ConvertHostClient {
  let lifecycle: ConvertHostLifecycle = { kind: 'idle' };
  const pending = new Map<string, Pending>();

  function close(reason: ConvertHostClosedReason): void {
    lifecycle = { kind: 'closed', reason };
    const error = { name: 'Error', message: closedMessage(reason), code: null };
    for (const entry of pending.values())
      entry.reject(new ConvertHostRequestError(error, entry.step));
    pending.clear();
  }

  function ensure(): ConvertHostProcess {
    if (lifecycle.kind === 'closed') throw new Error(closedMessage(lifecycle.reason));
    if (lifecycle.kind === 'running') return lifecycle.child;
    const forked = options.fork();
    forked.on('message', (message: unknown) => {
      if (!isOutgoing(message)) return;
      const entry = pending.get(message.id);
      if (entry === undefined) return;
      if (message.type === 'progress') {
        entry.onProgress?.(message.done, message.total);
        return;
      }
      pending.delete(message.id);
      if (message.ok) entry.resolve(message.result);
      else entry.reject(new ConvertHostRequestError(message.error, entry.step));
    });
    forked.on('exit', (code: number | null) => {
      if (lifecycle.kind === 'running' && lifecycle.child === forked)
        close({ kind: 'exited', code });
    });
    lifecycle = { kind: 'running', child: forked };
    return forked;
  }

  return {
    get closed() {
      return lifecycle.kind === 'closed';
    },
    request<K extends ConvertHostRequest['kind']>(
      request: Extract<ConvertHostRequest, { kind: K }>,
      onProgress?: (done: number, total: number) => void,
    ): Promise<ConvertHostResults[K]> {
      return new Promise<ConvertHostResults[K]>((resolve, reject) => {
        let process: ConvertHostProcess;
        try {
          process = ensure();
        } catch (err) {
          reject(err);
          return;
        }
        const id = options.randomUUID();
        pending.set(id, {
          step: request.kind,
          resolve: (value) => resolve(value as ConvertHostResults[K]),
          reject,
          onProgress,
        });
        process.postMessage({
          type: 'request',
          id,
          request,
          nativeBindingRoot: options.nativeBindingRoot,
        });
      });
    },
    dispose(mode = 'shutdown'): void {
      const previous = lifecycle;
      if (previous.kind === 'closed') return;
      close({ kind: 'disposed' });
      if (previous.kind === 'idle') return;
      if (mode === 'terminate' && previous.child.kill()) return;
      try {
        previous.child.postMessage({ type: 'shutdown' });
      } catch {
        previous.child.kill();
      }
    },
  };
}
