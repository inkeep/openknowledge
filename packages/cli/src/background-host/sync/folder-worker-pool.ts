import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  CRASH_WINDOW_MS,
  type FolderBindingManagerDeps,
  type FolderWorkerMessage,
  readFolderMessage,
  writeFolderMessage,
} from '@inkeep/openknowledge-daemon/bindings';

const MAX_WORKERS = 2;

type FolderHost = ReturnType<FolderBindingManagerDeps['forkHost']>;

interface Session {
  stateDir: string;
  timedOut: boolean;
  receive(message: FolderWorkerMessage): void;
  exit(code: number | null, shared?: 'shared'): void;
}

interface Worker {
  child: ChildProcess;
  isolated: boolean;
  sessions: Map<number, Session>;
}

export function createFolderWorkerPool(
  forkWorker: () => ChildProcess,
  log: (text: string) => void,
  holdFolderEdit?: () => () => void,
): FolderBindingManagerDeps['forkHost'] {
  const workers = new Set<Worker>();
  const waiting = new Set<() => void>();
  let nextChannel = 0;

  let split: { candidates: Set<string>; isolated: Set<string>; until: number } | undefined;

  function isolateAfterCrash(worker: Worker) {
    const lost = [...worker.sessions.values()].map((session) => session.stateDir);
    const now = Date.now();
    const previous = split;
    const repeated =
      previous && now < previous.until ? lost.filter((key) => previous.candidates.has(key)) : [];
    const candidates = repeated.length ? repeated : lost;
    split = {
      candidates: new Set(candidates),
      isolated: new Set(candidates.slice(0, Math.ceil(candidates.length / 2))),
      until: now + CRASH_WINDOW_MS,
    };
    for (const survivor of workers) survivor.isolated = false;
  }

  function killIfTimedOut(worker: Worker): boolean {
    for (const session of worker.sessions.values()) if (!session.timedOut) return false;
    const { child } = worker;
    try {
      const alreadyGone = !child.killed && !child.kill('SIGKILL');
      if (alreadyGone)
        log(`folder sync worker was already gone at its stop deadline pid=${child.pid}`);
      return true;
    } catch (error) {
      log(`folder sync worker could not be stopped pid=${child.pid}: ${String(error)}`);
      return false;
    }
  }

  function startWorker(isolated = false): Worker {
    const child = forkWorker();
    const worker: Worker = { child, isolated, sessions: new Map() };
    let retiring = false;
    workers.add(worker);
    child.on('message', (raw) => {
      const message = readFolderMessage(raw) as FolderWorkerMessage;
      const session = worker.sessions.get(message.channel);
      if (!session) return;
      if (message.type !== 'folder-exit') {
        session.receive(message);
        return;
      }
      if (worker.sessions.size === 1) {
        retiring = true;
        if (child.connected) child.disconnect();
        return;
      }
      worker.sessions.delete(message.channel);
      session.exit(message.code);
      killIfTimedOut(worker);
    });
    child.once('exit', (code, signal) => {
      workers.delete(worker);
      if (!retiring && !child.killed) {
        log(
          `folder sync worker exited unexpectedly pid=${child.pid} code=${code} signal=${signal} folders=${worker.sessions.size}`,
        );
        isolateAfterCrash(worker);
      }
      const shared = worker.sessions.size > 1 ? 'shared' : undefined;
      for (const session of worker.sessions.values()) session.exit(code, shared);
      worker.sessions.clear();
      for (const resume of waiting) resume();
    });
    return worker;
  }

  function reserve(stateDir: string) {
    if (split && Date.now() >= split.until) split = undefined;
    if (split) {
      const isolated = split.isolated.has(stateDir);
      for (const worker of workers) {
        if (worker.isolated === isolated && worker.child.connected && !worker.child.killed)
          return worker;
      }
      return workers.size < MAX_WORKERS ? startWorker(isolated) : undefined;
    }
    if (workers.size < MAX_WORKERS) return startWorker();
    let selected: Worker | undefined;
    for (const worker of workers) {
      if (!worker.child.connected || worker.child.killed) continue;
      if (!selected || worker.sessions.size < selected.sessions.size) selected = worker;
    }
    return selected;
  }

  return (_entry, stateDir) => {
    let worker = reserve(stateDir);
    const channel = ++nextChannel;
    const events = new EventEmitter<{ message: [unknown]; exit: [number | null, 'shared'?] }>();
    let unsaved: (() => void) | undefined;
    const session: Session = {
      stateDir,
      timedOut: false,
      receive(message) {
        if (message.type === 'shutdown-pending') {
          session.timedOut = false;
          unsaved ??= holdFolderEdit?.();
        }
        if (message.type === 'shutdown-settled') {
          unsaved?.();
          unsaved = undefined;
        }
        events.emit('message', message);
      },
      exit(code, shared) {
        unsaved?.();
        if (shared) events.emit('exit', code, shared);
        else events.emit('exit', code);
      },
    };
    const queued: Parameters<FolderHost['postMessage']>[0][] = [];

    function postMessage(message: Parameters<FolderHost['postMessage']>[0]) {
      if (!worker) {
        if (message.type === 'shutdown') {
          if (waiting.delete(resume)) session.exit(0);
        } else if (waiting.has(resume)) queued.push(message);
        return;
      }
      if (!worker.sessions.has(channel) || !worker.child.connected) return;
      worker.child.send(writeFolderMessage({ ...message, channel }), (error) => {
        if (error) log(`folder sync child did not receive a message: ${error.message}`);
      });
    }

    function resume() {
      try {
        worker = reserve(stateDir);
      } catch (error) {
        waiting.delete(resume);
        events.emit('message', {
          type: 'error',
          kind: 'startup',
          message: error instanceof Error ? error.message : String(error),
        });
        session.exit(1);
        return;
      }
      if (!worker) return;
      waiting.delete(resume);
      worker.sessions.set(channel, session);
      for (const message of queued) postMessage(message);
      queued.length = 0;
    }

    if (worker) worker.sessions.set(channel, session);
    else waiting.add(resume);
    return {
      postMessage,
      on: events.on.bind(events),
      get killed() {
        return worker?.child.killed === true;
      },
      kill() {
        if (!worker?.sessions.has(channel)) return false;
        session.timedOut = true;
        return killIfTimedOut(worker);
      },
    };
  };
}
