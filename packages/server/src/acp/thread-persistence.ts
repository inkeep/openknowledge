import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { type FileHandle, open, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  FIRST_MESSAGE_UNSEEN,
  firstMessageWaiting,
  isThreadSavedLogFailureReason,
  nextFirstMessageState,
  type QueuedMessage,
  type ThreadEvent,
  type ThreadInfo,
  type ThreadSavedLogFailureReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { resolveExistingNativeAncestor } from '../directory-root.ts';
import { classifyFilesystemErrno, errnoCodeOf, type FilesystemErrnoClass } from '../fs-errno.ts';
import {
  tracedAppendFile,
  tracedMkdir,
  tracedRename,
  tracedRm,
  tracedWriteFile,
} from '../fs-traced.ts';
import type { PinoLogger } from '../logger.ts';
import { isWithin } from './archive.ts';
import { isChatContextThreadDir } from './chat-context.ts';
import {
  stepThreadSavedLog,
  THREAD_SAVED_LOG_OPEN,
  type ThreadSavedLogEvent,
  type ThreadSavedLogFailure,
  type ThreadSavedLogState,
  type ThreadSavedLogStateKind,
  type ThreadSavedLogStep,
} from './thread-saved-log-machine.ts';
import { reportAcpRefusal, reportAcpTransition } from './transition-telemetry.ts';

const THREADS_SUBDIR = 'threads';
const META_VERSION = 1;
const STORED_PATH = 'docName';
const READ_CHUNK_SIZE = 512;
const LF = 0x0a;

export function acpThreadsDir(baseDir: string): string {
  return join(baseDir, THREADS_SUBDIR);
}

export function acpThreadStoreRoots(globalDir: string | null, localDir: string | null): string[] {
  return [globalDir, localDir].filter((dir) => dir !== null);
}

// oxlint-disable-next-line ok/no-raw-uuid-validator -- an agent chat thread ID is minted and stored on this machine, outside the Cloud registry
const MINTED_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isMintedThreadId(threadId: string): boolean {
  return MINTED_THREAD_ID.test(threadId);
}

export interface PersistedThreadMeta {
  version: typeof META_VERSION;
  info: ThreadInfo;
  sessionId: string | null;
  cwd: string;
  owner?: string;
  additionalDirectories?: string[];
  chatContextDir?: string;
  agentRef: { source: 'registry' | 'custom'; id: string };
  documentPath?: string;
  envFingerprint?: string | null;
  savedLogFailure?: ThreadSavedLogFailure;
  untitledTitle?: string;
  cloudAccountId?: string;
  afterUpdate?: AfterUpdate;
}

export interface AfterUpdate {
  readonly cutOffAtSeq?: number;
  readonly midTool?: true;
  readonly messages?: readonly QueuedMessage[];
}

export interface ResolvedEventLog {
  count: number;
  openTurn: { lastTs: number | null } | null;
  firstMessageUnsettled: boolean;
  userMessageDigests: ReadonlyMap<number, string>;
}

export function userMessageDigest(event: Extract<ThreadEvent, { kind: 'user_message' }>): string {
  return createHash('sha256')
    .update(JSON.stringify([event.content.trim(), event.shownAs ?? null, event.attachments ?? []]))
    .digest('base64');
}

export interface ThreadPersistenceStoreOptions {
  primaryDir: string;
  legacyDir?: string | null;
  cwd?: string | null;
  legacyCwds?: readonly string[];
  owner?: string;
  cwdRoots?: readonly string[];
  log: PinoLogger;
  onSavedLogBroken?: (threadId: string, failure: ThreadSavedLogFailure) => void;
}

interface SavedLogEntry {
  state: ThreadSavedLogState;
  since: number;
  tail: Promise<void>;
  removal: Promise<ThreadSavedLogStateKind>;
}

const APPEND: ThreadSavedLogEvent = { kind: 'append' };
const WRITE_META: ThreadSavedLogEvent = { kind: 'write-meta' };

const SAVED_LOG_REASON_BY_ERRNO_CLASS = {
  full: 'disk-full',
  readonly: 'not-writable',
  error: 'write-failed',
} as const satisfies Record<FilesystemErrnoClass, ThreadSavedLogFailureReason>;

export interface ThreadMetaReads {
  readonly only?: ReadonlySet<string>;
  readonly onUnread?: (name: string) => void;
}

export class ThreadPersistenceStore {
  private readonly primaryThreadsDir: string;
  private readonly legacyThreadsDir: string | null;
  private readonly cwd: string | null;
  private readonly legacyCwds: ReadonlySet<string>;
  private readonly owner: string | null;
  private readonly cwdRoots: readonly string[];
  private readonly log: PinoLogger;
  private readonly onSavedLogBroken:
    | ((threadId: string, failure: ThreadSavedLogFailure) => void)
    | null;
  private writeThreadsDir: string;
  private readonly homeByThread = new Map<string, string>();
  private readonly savedLogs = new Map<string, SavedLogEntry>();

  constructor(opts: ThreadPersistenceStoreOptions) {
    this.primaryThreadsDir = acpThreadsDir(opts.primaryDir);
    this.legacyThreadsDir = opts.legacyDir != null ? acpThreadsDir(opts.legacyDir) : null;
    this.cwd = opts.cwd ?? null;
    this.legacyCwds = new Set(opts.legacyCwds);
    this.owner = opts.owner ?? null;
    this.cwdRoots = opts.cwdRoots ?? [];
    this.log = opts.log;
    this.onSavedLogBroken = opts.onSavedLogBroken ?? null;
    this.writeThreadsDir = this.primaryThreadsDir;
  }

  private threadsDirFor(threadId: string): string {
    return this.homeByThread.get(threadId) ?? this.writeThreadsDir;
  }

  private pinHome(threadId: string): void {
    if (!this.homeByThread.has(threadId)) this.homeByThread.set(threadId, this.writeThreadsDir);
  }

  private entry(threadId: string): SavedLogEntry {
    let entry = this.savedLogs.get(threadId);
    if (entry === undefined) {
      entry = {
        state: THREAD_SAVED_LOG_OPEN,
        since: Date.now(),
        tail: Promise.resolve(),
        removal: Promise.resolve('open'),
      };
      this.savedLogs.set(threadId, entry);
    }
    return entry;
  }

  private step(
    threadId: string,
    entry: SavedLogEntry,
    event: ThreadSavedLogEvent,
  ): ThreadSavedLogStep {
    const { step, next } = stepThreadSavedLog(entry.state, event);
    if (step.kind === 'move' || step.kind === 'go-back') {
      const now = Date.now();
      reportAcpTransition(this.log, 'saved_log', {
        threadId,
        trigger: event.kind,
        from: entry.state.kind,
        to: next.kind,
        ...(next.kind === 'broken' ? { reason: next.failure.reason } : {}),
        durationMs: now - entry.since,
      });
      entry.state = next;
      entry.since = now;
    } else if (step.kind === 'refuse' && step.refusal !== 'log-broken') {
      reportAcpRefusal(this.log, 'saved_log', {
        threadId,
        trigger: event.kind,
        state: entry.state.kind,
        refusal: step.refusal,
      });
    }
    return step;
  }

  private admit(threadId: string, event: ThreadSavedLogEvent): SavedLogEntry | null {
    const entry = this.entry(threadId);
    return this.step(threadId, entry, event).kind === 'refuse' ? null : entry;
  }

  private chain(
    threadId: string,
    entry: SavedLogEntry,
    event: ThreadSavedLogEvent,
    write: () => Promise<void>,
  ): void {
    entry.tail = entry.tail.then(async () => {
      if (this.step(threadId, entry, event).kind === 'refuse') return;
      await write();
    });
  }

  savedLogState(threadId: string): ThreadSavedLogState {
    return this.savedLogs.get(threadId)?.state ?? THREAD_SAVED_LOG_OPEN;
  }

  async init(): Promise<void> {
    try {
      await tracedMkdir(this.primaryThreadsDir, {
        recursive: true,
        mode: cloudStateDirectoryMode(this.primaryThreadsDir),
      });
    } catch (err) {
      this.log.warn(
        { err, dir: this.primaryThreadsDir },
        '[acp-persist] primary threads dir unavailable',
      );
      if (this.legacyThreadsDir !== null) {
        this.writeThreadsDir = this.legacyThreadsDir;
        try {
          await tracedMkdir(this.legacyThreadsDir, { recursive: true });
        } catch (legacyErr) {
          this.log.error(
            { err: legacyErr, dir: this.legacyThreadsDir },
            '[acp-persist] legacy threads dir also unavailable; threads are memory-only',
          );
        }
      }
    }
  }

  eventsPath(threadId: string): string {
    return join(this.threadsDirFor(threadId), `${threadId}.ndjson`);
  }

  metaPath(threadId: string): string {
    return join(this.threadsDirFor(threadId), `${threadId}.meta.json`);
  }

  appendEvents(threadId: string, events: readonly ThreadEvent[]): void {
    if (events.length === 0) return;
    const entry = this.admit(threadId, APPEND);
    if (entry === null) return;
    this.pinHome(threadId);
    const lines = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
    this.chain(threadId, entry, APPEND, async () => {
      try {
        const path = this.eventsPath(threadId);
        const afterCutOffLine = await endsMidLine(path);
        await tracedAppendFile(path, afterCutOffLine ? `\n${lines}` : lines);
        if (afterCutOffLine) {
          this.log.warn({ threadId }, '[acp-persist] ended an incomplete trailing line');
        }
      } catch (err) {
        const failure: ThreadSavedLogFailure = {
          reason: SAVED_LOG_REASON_BY_ERRNO_CLASS[classifyFilesystemErrno(err)],
          since: Date.now(),
        };
        this.log.error(
          { err, threadId, reason: failure.reason },
          '[acp-persist] event append failed; the thread keeps later events in memory only',
        );
        const step = this.step(threadId, entry, { kind: 'append-failed', failure });
        if (step.kind === 'move') this.onSavedLogBroken?.(threadId, failure);
      }
    });
  }

  queueMetaWrite(threadId: string, meta: PersistedThreadMeta): void {
    void this.writeMeta(threadId, meta);
  }

  writeMeta(threadId: string, meta: PersistedThreadMeta): Promise<boolean> {
    const entry = this.admit(threadId, WRITE_META);
    if (entry === null) return Promise.resolve(false);
    this.pinHome(threadId);
    const { documentPath, ...rest } = meta;
    const body = `${JSON.stringify({ ...rest, [STORED_PATH]: documentPath }, null, 1)}\n`;
    const { promise: written, resolve } = Promise.withResolvers<boolean>();
    this.chain(threadId, entry, WRITE_META, async () => {
      const path = this.metaPath(threadId);
      const tmp = `${path}.tmp`;
      try {
        await tracedWriteFile(tmp, body);
        await tracedRename(tmp, path);
        resolve(true);
      } catch (err) {
        resolve(false);
        this.log.warn(
          { err, threadId, savedLog: entry.state.kind },
          '[acp-persist] meta write failed',
        );
        try {
          await tracedRm(tmp, { force: true });
        } catch {}
      }
    });
    const unsaved = () => resolve(false);
    void entry.tail.then(unsaved, unsaved);
    return written;
  }

  whenIdle(threadId: string): Promise<void> {
    return this.savedLogs.get(threadId)?.tail ?? Promise.resolve();
  }

  async whenAllIdle(): Promise<void> {
    const running = () =>
      [...this.savedLogs.values()].flatMap(({ tail, removal }) => [tail, removal]);
    let awaited: Promise<unknown>[];
    do {
      awaited = running();
      await Promise.allSettled(awaited);
    } while (running().some((work, i) => work !== awaited[i]));
  }

  async scan(reads: ThreadMetaReads = {}): Promise<PersistedThreadMeta[]> {
    const metas: PersistedThreadMeta[] = [];
    const seen = new Set<string>();
    const canonCwd = this.cwd !== null ? await canonicalPath(this.cwd) : null;
    const roots = canonCwd === null ? [] : this.cwdRoots.map(locatedPath);
    await this.scanDir(this.primaryThreadsDir, canonCwd, roots, metas, seen, reads);
    if (this.legacyThreadsDir !== null && this.legacyThreadsDir !== this.primaryThreadsDir) {
      await this.scanDir(this.legacyThreadsDir, null, [], metas, seen, reads);
    }
    return metas;
  }

  private async owns(
    meta: PersistedThreadMeta,
    threadId: string,
    canonCwd: string,
    roots: readonly string[],
  ): Promise<boolean> {
    if (this.owner !== null && meta.owner !== undefined) return meta.owner === this.owner;
    if (isOwnThreadCwd(canonCwd, threadId, await canonicalPath(meta.cwd))) return true;
    if (this.cwd !== null && isOwnThreadCwd(resolve(this.cwd), threadId, resolve(meta.cwd))) {
      return true;
    }
    if (roots.length === 0) return false;
    const located = locatedPath(meta.cwd);
    return roots.some((root) => isWithin(root, located));
  }

  private async scanDir(
    dir: string,
    canonCwd: string | null,
    roots: readonly string[],
    out: PersistedThreadMeta[],
    seen: Set<string>,
    { only, onUnread }: ThreadMetaReads,
  ): Promise<void> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log.warn({ err, dir }, '[acp-persist] could not read a threads dir');
      }
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.meta.json') || only?.has(name) === false) continue;
      const path = join(dir, name);
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch (err) {
        this.log.warn({ err, path }, '[acp-persist] skipping unreadable thread meta');
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') onUnread?.(name);
        continue;
      }
      let parsed: Partial<PersistedThreadMeta>;
      try {
        const { [STORED_PATH]: documentPath, ...meta } = JSON.parse(
          text,
        ) as Partial<PersistedThreadMeta> & { [STORED_PATH]?: string };
        parsed = { ...meta, ...(documentPath === undefined ? {} : { documentPath }) };
      } catch (err) {
        this.log.warn({ err, path }, '[acp-persist] skipping unreadable thread meta');
        continue;
      }
      if (
        parsed.version !== META_VERSION ||
        typeof parsed.info !== 'object' ||
        parsed.info === null ||
        typeof parsed.info.threadId !== 'string' ||
        typeof parsed.cwd !== 'string' ||
        typeof parsed.agentRef !== 'object' ||
        parsed.agentRef === null
      ) {
        this.log.warn({ path }, '[acp-persist] skipping unreadable thread meta');
        continue;
      }
      if (!isMintedThreadId(parsed.info.threadId) || name !== `${parsed.info.threadId}.meta.json`) {
        this.log.warn(
          { path },
          '[acp-persist] skipping a thread meta whose id OpenKnowledge did not mint',
        );
        continue;
      }
      if (typeof parsed.sessionId !== 'string' && parsed.sessionId !== null) {
        this.log.warn(
          { path, invalidSessionId: parsed.sessionId },
          '[acp-persist] thread meta has no usable session id; keeping the transcript as unresumable',
        );
        parsed.sessionId = null;
      }
      if (
        parsed.additionalDirectories !== undefined &&
        (!Array.isArray(parsed.additionalDirectories) ||
          !parsed.additionalDirectories.every(
            (directory) =>
              typeof directory === 'string' && isAbsolute(directory) && !directory.includes('\0'),
          ))
      ) {
        this.log.warn(
          { kind: 'invalid-session-directories' },
          '[acp-persist] skipping unreadable session directories',
        );
        continue;
      }
      if (
        parsed.chatContextDir !== undefined &&
        (typeof parsed.chatContextDir !== 'string' ||
          !isChatContextThreadDir(parsed.chatContextDir, parsed.info.threadId))
      ) {
        this.log.warn(
          { path, invalidChatContextDir: parsed.chatContextDir },
          '[acp-persist] thread meta has an unusable chatContextDir; ignoring it',
        );
        delete parsed.chatContextDir;
      }
      if (parsed.owner !== undefined && typeof parsed.owner !== 'string') {
        this.log.warn(
          { path, invalidOwner: parsed.owner },
          '[acp-persist] thread meta has an unusable owner; matching it to a project by its folder',
        );
        delete parsed.owner;
      }
      if (parsed.savedLogFailure !== undefined) {
        if (isSavedLogFailure(parsed.savedLogFailure)) {
          const { reason, since } = parsed.savedLogFailure;
          parsed.savedLogFailure = { reason, since };
        } else {
          this.log.warn(
            { path, invalidSavedLogFailure: parsed.savedLogFailure },
            '[acp-persist] thread meta has an unusable saved log failure; reading the chat without it',
          );
          delete parsed.savedLogFailure;
        }
      }
      if (parsed.afterUpdate !== undefined) {
        const afterUpdate = parseAfterUpdate(parsed.afterUpdate);
        if (afterUpdate !== null) parsed.afterUpdate = afterUpdate;
        else {
          this.log.warn(
            { path },
            '[acp-persist] thread meta has an unusable after-update record; reading the chat without it',
          );
          delete parsed.afterUpdate;
        }
      }
      const meta = parsed as PersistedThreadMeta;
      const threadId = meta.info.threadId;
      if (seen.has(threadId)) continue;
      const migratedCwd = this.cwd !== null && this.legacyCwds.has(meta.cwd);
      if (canonCwd !== null && !migratedCwd && !(await this.owns(meta, threadId, canonCwd, roots)))
        continue;
      seen.add(threadId);
      if (!this.homeByThread.has(threadId)) this.homeByThread.set(threadId, dir);
      out.push(migratedCwd && this.cwd !== null ? { ...meta, cwd: this.cwd } : meta);
    }
  }

  async resolveEventLog(threadId: string): Promise<ResolvedEventLog> {
    const path = this.eventsPath(threadId);
    const userMessageDigests = new Map<number, string>();
    if (!existsSync(path)) {
      return { count: 0, openTurn: null, firstMessageUnsettled: false, userMessageDigests };
    }
    let count = 0;
    let midTurn = false;
    let lastLine = '';
    let first = FIRST_MESSAGE_UNSEEN;
    await this.forEachLine(path, (line, complete) => {
      if (!complete && readEventLine(line) === null) {
        count += 1;
        return true;
      }
      lastLine = line;
      const waiting = firstMessageWaiting(first);
      if (line.startsWith('{"kind":"turn_started"')) {
        midTurn = true;
        if (waiting) first = nextFirstMessageState(first, parseEventLine(line), count);
      } else if (line.startsWith('{"kind":"turn_ended"')) midTurn = false;
      else if (line.startsWith('{"kind":"user_message"')) {
        const event = parseEventLine(line);
        if (event.kind === 'user_message') userMessageDigests.set(count, userMessageDigest(event));
        first = nextFirstMessageState(first, event, count);
      } else if (
        waiting &&
        (line.startsWith('{"kind":"status"') || line.startsWith('{"kind":"first_message_unsent"'))
      ) {
        first = nextFirstMessageState(first, parseEventLine(line), count);
      }
      count += 1;
      return true;
    });
    const firstMessageUnsettled = firstMessageWaiting(first);
    const openTurn = midTurn ? { lastTs: savedEventTs(lastLine) } : null;
    return { count, openTurn, firstMessageUnsettled, userMessageDigests };
  }

  async readEvents(
    threadId: string,
    fromSeq: number,
    toSeqExclusive: number,
    onChunk: (chunkFromSeq: number, events: ThreadEvent[]) => void,
  ): Promise<void> {
    const path = this.eventsPath(threadId);
    if (fromSeq >= toSeqExclusive || !existsSync(path)) return;
    let seq = fromSeq;
    let chunk: ThreadEvent[] = [];
    let chunkFrom = fromSeq;
    const flush = (): void => {
      if (chunk.length === 0) return;
      onChunk(chunkFrom, chunk);
      chunkFrom += chunk.length;
      chunk = [];
    };
    await this.forEachLine(
      path,
      (line) => {
        if (seq >= toSeqExclusive) return false;
        chunk.push(parseEventLine(line));
        if (chunk.length >= READ_CHUNK_SIZE) flush();
        seq += 1;
        return true;
      },
      fromSeq,
    );
    flush();
  }

  delete(threadId: string): Promise<ThreadSavedLogStateKind> {
    const entry = this.entry(threadId);
    if (this.step(threadId, entry, { kind: 'delete' }).kind === 'move') {
      entry.removal = this.removeFiles(threadId, entry);
    }
    return entry.removal;
  }

  private async removeFiles(
    threadId: string,
    entry: SavedLogEntry,
  ): Promise<ThreadSavedLogStateKind> {
    await entry.tail;
    const removed =
      (await this.removeFile(threadId, this.metaPath(threadId))) &&
      (await this.removeFile(threadId, this.eventsPath(threadId)));
    if (removed) this.homeByThread.delete(threadId);
    this.step(threadId, entry, { kind: removed ? 'removed' : 'remove-failed' });
    return entry.state.kind;
  }

  private async removeFile(threadId: string, path: string): Promise<boolean> {
    try {
      await tracedRm(path, { force: true });
      return true;
    } catch (err) {
      this.log.warn({ err, threadId, path }, '[acp-persist] thread file removal failed');
      return false;
    }
  }

  private async forEachLine(
    path: string,
    onLine: (line: string, complete: boolean) => boolean,
    skip = 0,
  ): Promise<void> {
    let unread = skip;
    let partial: Buffer[] = [];
    const chunks: AsyncIterable<Buffer> = createReadStream(path);
    for await (const bytes of chunks) {
      let start = 0;
      for (let end = bytes.indexOf(LF); end !== -1; end = bytes.indexOf(LF, start)) {
        if (unread > 0) {
          unread -= 1;
        } else {
          const rest = bytes.subarray(start, end);
          const whole = partial.length === 0 ? rest : Buffer.concat([...partial, rest]);
          const line = whole.toString('utf8');
          partial = [];
          if (!onLine(line, true)) return;
        }
        start = end + 1;
      }
      if (unread === 0) partial.push(bytes.subarray(start));
    }
    const cutOff = Buffer.concat(partial);
    if (cutOff.length > 0) onLine(cutOff.toString('utf8'), false);
  }
}

async function endsMidLine(path: string): Promise<boolean> {
  let file: FileHandle;
  try {
    file = await open(path);
  } catch (err) {
    if (errnoCodeOf(err) === 'ENOENT') return false;
    throw err;
  }
  try {
    const { size } = await file.stat();
    if (size === 0) return false;
    const { buffer } = await file.read(Buffer.alloc(1), 0, 1, size - 1);
    return buffer[0] !== LF;
  } finally {
    await file.close();
  }
}

function isSavedLogFailure(value: unknown): value is ThreadSavedLogFailure {
  if (typeof value !== 'object' || value === null) return false;
  const { reason, since } = value as Partial<Record<keyof ThreadSavedLogFailure, unknown>>;
  return (
    isThreadSavedLogFailureReason(reason) && typeof since === 'number' && Number.isFinite(since)
  );
}

function parseAfterUpdate(value: unknown): AfterUpdate | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { cutOffAtSeq, midTool, messages } = value as Partial<Record<keyof AfterUpdate, unknown>>;
  if (cutOffAtSeq !== undefined && !isSeq(cutOffAtSeq)) return null;
  if (midTool !== undefined && (midTool !== true || cutOffAtSeq === undefined)) return null;
  if (messages !== undefined && !isQueuedMessageList(messages)) return null;
  return {
    ...(cutOffAtSeq === undefined ? {} : { cutOffAtSeq }),
    ...(midTool === undefined ? {} : { midTool }),
    ...(messages === undefined ? {} : { messages }),
  };
}

function isQueuedMessageList(value: unknown): value is readonly QueuedMessage[] {
  return Array.isArray(value) && value.every(isQueuedMessage);
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isQueuedMessage(value: unknown): value is QueuedMessage {
  if (typeof value !== 'object' || value === null) return false;
  const { id, content, shownAs, attachments, resendOfSeq, ts, held } = value as Partial<
    Record<keyof QueuedMessage, unknown>
  >;
  return (
    typeof id === 'string' &&
    typeof content === 'string' &&
    typeof ts === 'number' &&
    Number.isFinite(ts) &&
    (shownAs === undefined || typeof shownAs === 'string') &&
    (attachments === undefined ||
      (Array.isArray(attachments) &&
        attachments.every(
          (part) => typeof part === 'object' && part !== null && typeof part.kind === 'string',
        ))) &&
    (resendOfSeq === undefined || isSeq(resendOfSeq)) &&
    (held === undefined || typeof held === 'boolean')
  );
}

function readEventLine(line: string): ThreadEvent | null {
  try {
    return JSON.parse(line) as ThreadEvent;
  } catch {
    return null;
  }
}

function savedEventTs(line: string): number | null {
  const ts: unknown = readEventLine(line)?.ts;
  return typeof ts === 'number' ? ts : null;
}

function parseEventLine(line: string): ThreadEvent {
  return readEventLine(line) ?? { kind: 'agent_stderr', line: '[unreadable log entry]', ts: 0 };
}

async function canonicalPath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return resolve(p);
  }
}

function locatedPath(p: string): string {
  try {
    const { ancestor, missingSegments } = resolveExistingNativeAncestor(p);
    return join(ancestor, ...missingSegments);
  } catch {
    return resolve(p);
  }
}

function isOwnThreadCwd(root: string, threadId: string, cwd: string): boolean {
  return cwd === root || isWithin(join(root, threadId), cwd);
}
