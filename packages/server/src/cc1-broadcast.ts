import type { Hocuspocus } from '@hocuspocus/server';
import {
  CC1_CONTRACT_VERSION,
  isManagedArtifactRoom,
  isReservedForUserTree,
  isStoredFileSessionName,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core/constants/cc1';
import { isEditableTextDocFile } from '@inkeep/openknowledge-core/constants/code-languages';
import { isExcalidrawDocFile, isMermaidDocFile } from '@inkeep/openknowledge-core/constants/upload';
import {
  type BrainOpenPhase,
  CC1_CHANNEL_AGENT_REPLY,
  CC1_CHANNEL_BRAIN_OPEN,
  CC1_CHANNEL_CONTENT,
  CC1_CHANNEL_DISK_ACK,
  CC1_CHANNEL_SERVER_INFO,
  CC1_CHANNEL_STILL_PRESENT,
  CC1_DISK_ACK_PATH,
  CC1_MAX_CONTENT_DOCS,
  CC1_MAX_SCOPED_DIRECTORIES,
  CC1AgentReplyPayloadSchema,
  CC1BrainOpenPayloadSchema,
  CC1ContentPayloadSchema,
  CC1DerivedViewPayloadSchema,
  CC1DiskAckPayloadSchema,
  CC1ServerInfoPayloadSchema,
  type CC1StillPresentPayload,
  type DerivedViewChannel,
  type KnownFolderSync,
} from '@inkeep/openknowledge-core/schemas/cc1';
import { isProjectSkillBundlePath } from '@inkeep/openknowledge-core/util/doc-name';
import { isSupportedDocFile } from './doc-extensions.ts';
import {
  incrementCC1Broadcast,
  incrementCC1BroadcastDrop,
  setCC1LastSeq,
  setCC1SubscriberCount,
} from './metrics.ts';
import { getLogger } from './runtime-logger.ts';

export const CC1_DEBOUNCE_MS = 100;

const SPREAD_FROM_CONNECTIONS = 50;
const SPREAD_MS_PER_CONNECTION = 5;
const MAX_SPREAD_MS = 10_000;

const CONTENT_SIGNAL_INTERVAL_MS = 1_000;

const MAX_DISK_ACK_SVS = 1000;

interface CC1PrincipalAudience {
  readonly principalId: string;
}

interface CC1PrincipalSetAudience {
  readonly principalIds: ReadonlySet<string>;
}

export type CC1Audience = CC1PrincipalAudience | CC1PrincipalSetAudience;

export interface ServerInfoFields {
  readonly currentBranch?: string | undefined;
  readonly projectOpen?: BrainOpenPhase | undefined;
  readonly folderSync?: KnownFolderSync | undefined;
  readonly reconnectSpreadMs?: number | undefined;
}

export interface CC1AgentReply {
  readonly threadId: string;
  readonly title: string | null;
  readonly agentName: string | null;
}

export type PersonalDerivedViewChannel = Extract<DerivedViewChannel, 'notifications'>;

export type BrainDerivedViewChannel = Exclude<DerivedViewChannel, PersonalDerivedViewChannel>;

interface SignalSubscriber {
  readonly context: unknown;
  sendStateless(payload: string): void;
}

function subscriberPrincipal(subscriber: { readonly context: unknown }): string | undefined {
  const principalId = (subscriber.context as { principalId?: unknown } | undefined)?.principalId;
  return typeof principalId === 'string' ? principalId : undefined;
}

function audienceAdmits(audience: CC1Audience, principalId: string | undefined): boolean {
  if (principalId === undefined) return false;
  return 'principalId' in audience
    ? principalId === audience.principalId
    : audience.principalIds.has(principalId);
}

function audienceIds(audience: CC1Audience): Iterable<string> {
  return 'principalId' in audience ? [audience.principalId] : audience.principalIds;
}

const SPREAD_CHANNELS: ReadonlySet<DerivedViewChannel> = new Set([
  'files',
  'backlinks',
  'graph',
  'tags',
  'local-targets',
]);

function refetchSpreadMs(channel: DerivedViewChannel, windows: number): number | undefined {
  return windows < SPREAD_FROM_CONNECTIONS || !SPREAD_CHANNELS.has(channel)
    ? undefined
    : Math.min(MAX_SPREAD_MS, windows * SPREAD_MS_PER_CONNECTION);
}

function derivedViewPayload(
  channel: DerivedViewChannel,
  seq: number,
  dirs?: readonly string[],
  spreadMs?: number,
): string {
  return JSON.stringify(
    CC1DerivedViewPayloadSchema.parse({
      v: CC1_CONTRACT_VERSION,
      ch: channel,
      seq,
      ...(dirs === undefined ? {} : { dirs: [...dirs].sort() }),
      ...(spreadMs === undefined ? {} : { spreadMs }),
    }),
  );
}

function diskAckPayload(documentPath: string, sv: Uint8Array, seq: number): string {
  return JSON.stringify(
    CC1DiskAckPayloadSchema.parse({
      v: CC1_CONTRACT_VERSION,
      ch: CC1_CHANNEL_DISK_ACK,
      seq,
      [CC1_DISK_ACK_PATH]: documentPath,
      sv: Buffer.from(sv).toString('base64'),
    }),
  );
}

function contentPayload(docs: readonly string[] | undefined, seq: number): string {
  return JSON.stringify(
    CC1ContentPayloadSchema.parse({
      v: CC1_CONTRACT_VERSION,
      ch: CC1_CHANNEL_CONTENT,
      seq,
      ...(docs === undefined ? {} : { docs }),
    }),
  );
}

function serverInfoPayload(serverInstanceId: string, fields: ServerInfoFields): string {
  return JSON.stringify(
    CC1ServerInfoPayloadSchema.parse({
      v: CC1_CONTRACT_VERSION,
      ch: CC1_CHANNEL_SERVER_INFO,
      seq: 0,
      serverInstanceId,
      ...(fields.currentBranch === undefined ? {} : { currentBranch: fields.currentBranch }),
      ...(fields.projectOpen === undefined ? {} : { projectOpen: fields.projectOpen }),
      ...(fields.folderSync === undefined ? {} : { folderSync: fields.folderSync }),
      ...(fields.reconnectSpreadMs === undefined
        ? {}
        : { reconnectSpreadMs: fields.reconnectSpreadMs }),
    }),
  );
}

export interface CC1SignalScope {
  readonly dirs: readonly string[];
}

export function directoryScopeOf(entryPaths: readonly string[]): CC1SignalScope {
  return {
    dirs: [
      ...new Set(
        entryPaths.map((path) => {
          const trimmed = path.replace(/\/+$/, '');
          const slash = trimmed.lastIndexOf('/');
          return slash < 0 ? '' : trimmed.slice(0, slash);
        }),
      ),
    ],
  };
}

export function skillBundleScopeOf(documentNames: readonly string[]): CC1SignalScope | undefined {
  const skillFiles = documentNames.filter(isProjectSkillBundlePath);
  return skillFiles.length === 0 ? undefined : directoryScopeOf(skillFiles);
}

export { CC1_CONTRACT_VERSION, SYSTEM_DOC_NAME };

export function isSystemDoc(documentName: string): boolean {
  return documentName === SYSTEM_DOC_NAME;
}

export function isManagedArtifactDoc(documentName: string): boolean {
  return isManagedArtifactRoom(documentName);
}

export function isMermaidDoc(documentName: string): boolean {
  return isMermaidDocFile(documentName);
}

export function isExcalidrawDoc(documentName: string): boolean {
  return isExcalidrawDocFile(documentName);
}

export function isEditableTextDoc(documentName: string): boolean {
  if (isSupportedDocFile(documentName) || isManagedArtifactRoom(documentName)) return false;
  return isEditableTextDocFile(documentName);
}

export function isStoredFileSessionDoc(documentName: string): boolean {
  return isStoredFileSessionName(documentName);
}

export function isTextOnlyDoc(documentName: string): boolean {
  if (isStoredFileSessionDoc(documentName)) return true;
  if (isSupportedDocFile(documentName) || isManagedArtifactRoom(documentName)) return false;
  return (
    isMermaidDoc(documentName) || isExcalidrawDoc(documentName) || isEditableTextDoc(documentName)
  );
}

export { isReservedForUserTree };

export function isLinkIndexExcludedDoc(documentName: string): boolean {
  return isSystemDoc(documentName) || isStoredFileSessionDoc(documentName);
}

export function isLinkSourceExcludedDoc(documentName: string): boolean {
  return isSystemDoc(documentName) || isTextOnlyDoc(documentName);
}

export function isPersistenceExcludedDoc(documentName: string): boolean {
  return (
    isSystemDoc(documentName) || isManagedArtifactDoc(documentName) || isTextOnlyDoc(documentName)
  );
}

export function stillPresentPayload(clients: CC1StillPresentPayload['clients']): string {
  return JSON.stringify({
    v: CC1_CONTRACT_VERSION,
    ch: CC1_CHANNEL_STILL_PRESENT,
    seq: 0,
    clients,
  } satisfies CC1StillPresentPayload);
}

export class CC1Broadcaster {
  private readonly hocuspocus: Hocuspocus;
  private readonly seqs = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly scopes = new Map<string, Set<string> | null>();
  private readonly log = getLogger('cc1');
  private warnedMissing = false;
  private readonly latestDiskAckSVs = new Map<string, Uint8Array>();
  private readonly signalledTo = new Map<
    DerivedViewChannel,
    CC1PrincipalSetAudience | 'everyone'
  >();
  private signalledDocs: ReadonlySet<string> | null = new Set();
  private contentTimer: ReturnType<typeof setTimeout> | null = null;
  private contentDocs: Set<string> | null = new Set();
  private contentEmittedAt = Number.NEGATIVE_INFINITY;

  constructor(hocuspocus: Hocuspocus) {
    this.hocuspocus = hocuspocus;
  }

  private heldWindows: (() => number) | undefined;

  countHeldWindows(count: () => number): void {
    this.heldWindows = count;
  }

  openWindows(joined: number): number {
    return Math.max(joined, this.heldWindows?.() ?? 0);
  }

  private folderChange: ((docs?: readonly string[]) => void) | undefined;

  onFolderChange(listener: (docs?: readonly string[]) => void): void {
    this.folderChange = listener;
  }

  signal(channel: BrainDerivedViewChannel, audience?: CC1Audience, scope?: CC1SignalScope): void {
    this.schedule(channel, audience, scope);
  }

  signalPeople(channel: PersonalDerivedViewChannel, audience: CC1Audience): void {
    this.schedule(channel, audience, undefined);
  }

  private schedule(
    channel: DerivedViewChannel,
    audience: CC1Audience | undefined,
    scope: CC1SignalScope | undefined,
  ): void {
    const audienceKey =
      audience === undefined
        ? '*'
        : 'principalId' in audience
          ? `one:${JSON.stringify(audience.principalId)}`
          : `set:${JSON.stringify([...audience.principalIds].sort())}`;
    const timerKey = `${channel}\u0000${audienceKey}`;
    const globalKey = `${channel}\u0000*`;
    if (audience === undefined) {
      for (const [key, timer] of this.timers) {
        if (key.startsWith(`${channel}\u0000`)) {
          clearTimeout(timer);
          this.timers.delete(key);
          if (key !== timerKey) this.mergeScope(timerKey, this.scopes.get(key));
          if (key !== timerKey) this.scopes.delete(key);
        }
      }
    } else if (this.timers.has(globalKey)) {
      this.mergeScope(globalKey, scope === undefined || scope.dirs.length === 0 ? null : scope);
      return;
    }
    this.mergeScope(timerKey, scope === undefined || scope.dirs.length === 0 ? null : scope);
    const existing = this.timers.get(timerKey);
    if (existing !== undefined) {
      clearTimeout(existing);
    }

    this.timers.set(
      timerKey,
      setTimeout(() => {
        this.timers.delete(timerKey);
        const pending = this.scopes.get(timerKey);
        this.scopes.delete(timerKey);
        if (channel === 'files' && audience === undefined) this.folderChange?.();
        this.broadcast(
          channel,
          audience,
          pending === undefined || pending === null ? undefined : [...pending],
        );
      }, CC1_DEBOUNCE_MS),
    );
  }

  private mergeScope(
    timerKey: string,
    scope: CC1SignalScope | Set<string> | null | undefined,
  ): void {
    if (scope === undefined) return;
    const existing = this.scopes.get(timerKey);
    if (existing === null) return;
    if (scope === null) {
      this.scopes.set(timerKey, null);
      return;
    }
    const merged = existing ?? new Set<string>();
    for (const dir of scope instanceof Set ? scope : scope.dirs) merged.add(dir);
    this.scopes.set(timerKey, merged.size > CC1_MAX_SCOPED_DIRECTORIES ? null : merged);
  }

  private broadcast(
    channel: DerivedViewChannel,
    audience?: CC1Audience,
    dirs?: readonly string[],
  ): void {
    this.noteSignalled(channel, audience);
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        if (!this.warnedMissing) {
          this.log.warn(
            {},
            `[cc1] __system__ document not found — broadcasts will be dropped until it is materialized`,
          );
          this.warnedMissing = true;
        }
        incrementCC1BroadcastDrop();
        return;
      }

      const seq = (this.seqs.get(channel) ?? 0) + 1;
      this.seqs.set(channel, seq);

      doc.broadcastStateless(
        derivedViewPayload(
          channel,
          seq,
          dirs,
          audience === undefined
            ? refetchSpreadMs(channel, this.openWindows(doc.getConnectionsCount()))
            : undefined,
        ),
        audience === undefined
          ? undefined
          : (connection) => audienceAdmits(audience, subscriberPrincipal(connection)),
      );

      incrementCC1Broadcast();
      setCC1LastSeq(channel, seq);
      setCC1SubscriberCount(doc.getConnectionsCount());
    } catch (err) {
      this.log.error({ err, channel }, '[cc1] broadcast failed');
    }
  }

  private noteSignalled(channel: DerivedViewChannel, audience: CC1Audience | undefined): void {
    const earlier = this.signalledTo.get(channel);
    if (earlier === 'everyone') return;
    this.signalledTo.set(
      channel,
      audience === undefined
        ? 'everyone'
        : { principalIds: new Set([...(earlier?.principalIds ?? []), ...audienceIds(audience)]) },
    );
  }

  private noteContentSignalled(docs: readonly string[] | undefined): void {
    if (this.signalledDocs === null) return;
    const named = docs === undefined ? null : new Set([...this.signalledDocs, ...docs]);
    this.signalledDocs = named !== null && named.size <= CC1_MAX_CONTENT_DOCS ? named : null;
  }

  repeatSignals(subscriber: SignalSubscriber): void {
    const principalId = subscriberPrincipal(subscriber);
    for (const [channel, audience] of this.signalledTo) {
      if (audience !== 'everyone' && !audienceAdmits(audience, principalId)) continue;
      subscriber.sendStateless(
        derivedViewPayload(
          channel,
          this.seqs.get(channel) ?? 0,
          undefined,
          audience === 'everyone'
            ? refetchSpreadMs(channel, this.openWindows(this.subscriberCount))
            : undefined,
        ),
      );
    }
    for (const [documentPath, sv] of this.latestDiskAckSVs)
      subscriber.sendStateless(
        diskAckPayload(documentPath, sv, this.seqs.get(CC1_CHANNEL_DISK_ACK) ?? 0),
      );
    if (this.signalledDocs?.size === 0) return;
    subscriber.sendStateless(
      contentPayload(
        this.signalledDocs === null ? undefined : [...this.signalledDocs].sort(),
        this.seqs.get(CC1_CHANNEL_CONTENT) ?? 0,
      ),
    );
  }

  sendServerInfo(
    subscriber: SignalSubscriber,
    serverInstanceId: string,
    fields: ServerInfoFields = {},
  ): void {
    subscriber.sendStateless(serverInfoPayload(serverInstanceId, fields));
  }

  emitServerInfo(serverInstanceId: string, fields: ServerInfoFields = {}): void {
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        if (!this.warnedMissing) {
          this.log.warn({}, `[cc1] __system__ document not found at emitServerInfo — dropped`);
          this.warnedMissing = true;
        }
        incrementCC1BroadcastDrop();
        return;
      }
      doc.broadcastStateless(serverInfoPayload(serverInstanceId, fields));
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_SERVER_INFO, 0);
    } catch (err) {
      this.log.error({ err }, '[cc1] emitServerInfo failed');
    }
  }

  emitProjectOpen(phase: BrainOpenPhase): void {
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        if (!this.warnedMissing) {
          this.log.warn({}, `[cc1] __system__ document not found at emitProjectOpen — dropped`);
          this.warnedMissing = true;
        }
        incrementCC1BroadcastDrop();
        return;
      }
      const seq = (this.seqs.get(CC1_CHANNEL_BRAIN_OPEN) ?? 0) + 1;
      this.seqs.set(CC1_CHANNEL_BRAIN_OPEN, seq);
      const payload = CC1BrainOpenPayloadSchema.parse({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_BRAIN_OPEN,
        seq,
        ...phase,
      });
      doc.broadcastStateless(JSON.stringify(payload));
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_BRAIN_OPEN, seq);
    } catch (err) {
      this.log.error({ err }, '[cc1] emitProjectOpen failed');
    }
  }

  restoreDiskAck(documentPath: string, sv: Uint8Array): void {
    if (this.latestDiskAckSVs.has(documentPath)) return;
    this.emitDiskAck(documentPath, sv);
  }

  emitDiskAck(documentPath: string, sv: Uint8Array): void {
    this.latestDiskAckSVs.delete(documentPath);
    this.latestDiskAckSVs.set(documentPath, sv);
    if (this.latestDiskAckSVs.size > MAX_DISK_ACK_SVS) {
      const oldest = this.latestDiskAckSVs.keys().next().value;
      if (oldest !== undefined) {
        this.latestDiskAckSVs.delete(oldest);
      }
    }
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        if (!this.warnedMissing) {
          this.log.warn({}, `[cc1] __system__ document not found at emitDiskAck — dropped`);
          this.warnedMissing = true;
        }
        incrementCC1BroadcastDrop();
        return;
      }
      const seq = (this.seqs.get(CC1_CHANNEL_DISK_ACK) ?? 0) + 1;
      this.seqs.set(CC1_CHANNEL_DISK_ACK, seq);
      doc.broadcastStateless(diskAckPayload(documentPath, sv, seq));
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_DISK_ACK, seq);
    } catch (err) {
      this.log.error({ err, documentPath }, '[cc1] emitDiskAck failed');
    }
  }

  emitAgentReply(reply: CC1AgentReply, audience: CC1Audience): void {
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        incrementCC1BroadcastDrop();
        return;
      }
      const seq = (this.seqs.get(CC1_CHANNEL_AGENT_REPLY) ?? 0) + 1;
      this.seqs.set(CC1_CHANNEL_AGENT_REPLY, seq);
      const payload = CC1AgentReplyPayloadSchema.parse({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_AGENT_REPLY,
        seq,
        threadId: reply.threadId,
        title: reply.title,
        agentName: reply.agentName,
      });
      doc.broadcastStateless(JSON.stringify(payload), (connection) =>
        audienceAdmits(audience, subscriberPrincipal(connection)),
      );
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_AGENT_REPLY, seq);
    } catch (err) {
      this.log.error({ err }, '[cc1] agent reply signal failed');
    }
  }

  noteContentChanged(documentPath: string): void {
    if (isReservedForUserTree(documentPath)) return;
    if (this.contentDocs !== null) {
      this.contentDocs.add(documentPath);
      if (this.contentDocs.size > CC1_MAX_CONTENT_DOCS) this.contentDocs = null;
    }
    if (this.contentTimer !== null) return;
    const delay = Math.max(
      CC1_DEBOUNCE_MS,
      this.contentEmittedAt + CONTENT_SIGNAL_INTERVAL_MS - Date.now(),
    );
    this.contentTimer = setTimeout(() => {
      this.contentTimer = null;
      const docs = this.contentDocs;
      this.contentDocs = new Set();
      this.contentEmittedAt = Date.now();
      const changed = docs === null ? undefined : [...docs].sort();
      this.folderChange?.(changed);
      this.emitContent(changed);
    }, delay);
  }

  private emitContent(docs: readonly string[] | undefined): void {
    this.noteContentSignalled(docs);
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        incrementCC1BroadcastDrop();
        return;
      }
      const seq = (this.seqs.get(CC1_CHANNEL_CONTENT) ?? 0) + 1;
      this.seqs.set(CC1_CHANNEL_CONTENT, seq);
      doc.broadcastStateless(contentPayload(docs, seq));
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_CONTENT, seq);
    } catch (err) {
      this.log.error({ err }, '[cc1] content signal failed');
    }
  }

  getLatestDiskAckSVsAsBase64(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [documentPath, sv] of this.latestDiskAckSVs) {
      out[documentPath] = Buffer.from(sv).toString('base64');
    }
    return out;
  }

  get subscriberCount(): number {
    const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
    return doc ? doc.getConnectionsCount() : 0;
  }

  destroy(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.scopes.clear();
    if (this.contentTimer !== null) clearTimeout(this.contentTimer);
    this.contentTimer = null;
  }
}
