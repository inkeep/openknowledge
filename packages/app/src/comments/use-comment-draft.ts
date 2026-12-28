import type { CommentOperation } from '@inkeep/openknowledge-core/comments-api';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { pageBrainKey, subscribePageBrain } from '@/lib/storage-scope';
import { type CommentAudience, normalizeCommentDraftAudience } from './comment-audience';
import { registerCommentDraftFlush } from './comment-draft-lifecycle';
import {
  type CommentDraftRecord,
  clearCommentDraft,
  commentDraftStorageFailure,
  enqueueCommentOperation,
  listCommentDrafts,
  loadCommentDraftState,
  openCommentDraftSession,
  sameCommentDraftScope,
  saveCommentDraft,
  setAsideUnreadableCommentDraft,
  subscribeCommentDraftChanges,
} from './comment-draft-repository';
import { resolveCommentDraftBackendId } from './comment-draft-scope';
import { announceCommentOutboxEnqueued } from './outbox-enqueued';
import { reportOutboxRecordTransition } from './outbox-record-telemetry';

type Scope = Parameters<typeof openCommentDraftSession>[0];
type Session = Awaited<ReturnType<typeof openCommentDraftSession>>;
type DraftInput = Parameters<typeof saveCommentDraft>[1];
type Value = DraftInput['value'];
export type OfferedDraft = { docId: string | null; value: Value };
export type CommentDraftOptions = Omit<DraftInput, 'value'> & {
  find?: (drafts: readonly CommentDraftRecord[]) => CommentDraftRecord | undefined;
  offered?: OfferedDraft;
  initialValue?: Value;
  audience?: CommentAudience;
  enabled?: boolean;
};

const emptyValue: Value = { body: '', mentions: [] };
const scopes = new Map<string, Scope>();

function withoutSent(value: Value, sent: Value | null): Value {
  if (sent === null) return value;
  const body = value.body.slice(sent.body.length).replace(/^(?:\\\n|\s)+/, '');
  const cut = value.body.length - body.length;
  const mentions = value.mentions.filter(({ end }) => end > cut);
  if (mentions.some(({ start }) => start < cut)) return value;
  return {
    ...value,
    body,
    mentions: mentions.map((mention) => ({
      ...mention,
      start: mention.start - cut,
      end: mention.end - cut,
    })),
  };
}

export function useCommentDraftScope(): Scope | null {
  const context = useOptionalDocumentContext();
  const backendId = useSyncExternalStore(
    subscribePageBrain,
    resolveCommentDraftBackendId,
    () => undefined,
  );
  const brainKey = useSyncExternalStore(subscribePageBrain, pageBrainKey, () => null);
  const principalId = context?.principal?.id;
  if (!principalId || !brainKey || !backendId || typeof window === 'undefined') return null;
  const candidate: Scope = { backendId, brainKey, principalId };
  const key = JSON.stringify(candidate);
  const existing = scopes.get(key);
  if (existing) return existing;
  scopes.set(key, candidate);
  return candidate;
}

class DraftController {
  private listeners = new Set<() => void>();
  private session: Session | null = null;
  private diskRevision: number | null = null;
  private persistedRevision = 0;
  private persistedBody = '';
  private following = Promise.resolve();
  private resaving = false;
  private started: Promise<void> | null = null;
  private saving: Promise<void> | null = null;
  private sent: Value | null = null;
  private id: string;
  private unregisterFlush: (() => void) | null = null;
  private invalidated = false;
  private active = false;
  private originalMessage: DraftInput['originalMessage'];
  state: {
    value: Value;
    revision: number;
    restored: boolean;
    ready: boolean;
    error: Error | null;
    originalMessage: DraftInput['originalMessage'];
    dirty: boolean;
    waitingOn: 'account' | null;
  };

  readonly key: string;
  readonly scope: Scope | null;
  private options: CommentDraftOptions;

  constructor(key: string, scope: Scope | null, options: CommentDraftOptions) {
    this.key = key;
    this.scope = scope;
    this.options = options;
    this.id = options.id;
    this.originalMessage = options.originalMessage;
    this.state = {
      value: this.withAudience(options.initialValue ?? emptyValue),
      revision: 0,
      restored: false,
      ready: false,
      error: null,
      originalMessage: options.originalMessage,
      dirty: false,
      waitingOn: null,
    };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.state;
  watch = () => {
    this.active = true;
    const unsubscribe = subscribeCommentDraftChanges((event) => {
      if (
        event.kind === 'retry-requested' ||
        event.backendId !== this.scope?.backendId ||
        event.principalId !== this.scope.principalId
      )
        return;
      if (event.kind === 'changed') {
        if (event.draftId === this.id)
          this.following = this.following.then(this.follow).catch(() => {});
        return;
      }
      this.invalidated = true;
      this.update({ value: emptyValue, dirty: false, restored: false });
    });
    return () => {
      this.active = false;
      unsubscribe();
    };
  };
  dispose = () => {
    this.unregisterFlush?.();
    this.unregisterFlush = null;
  };
  private withAudience(value: Value): Value {
    const audience = this.options.audience;
    return audience === undefined ? value : normalizeCommentDraftAudience(audience, value);
  }
  private derived(next: typeof this.state): typeof this.state {
    const unsaved = !this.invalidated && next.revision !== this.persistedRevision;
    return {
      ...next,
      dirty: next.dirty && this.canPersist(),
      waitingOn: this.awaitsAccount() && unsaved ? 'account' : null,
    };
  }
  private update(patch: Partial<typeof this.state>) {
    this.state = this.derived({ ...this.state, ...patch });
    if (this.active && this.state.dirty && !this.unregisterFlush)
      this.unregisterFlush = registerCommentDraftFlush(this.flush);
    if (!this.state.dirty) this.dispose();
    for (const listener of this.listeners) listener();
  }
  canPersist(): boolean {
    return this.scope !== null && this.options.enabled !== false;
  }
  private awaitsAccount(): boolean {
    return this.scope === null && this.options.enabled !== false;
  }
  hasUnsavedValue(): boolean {
    return !this.invalidated && (this.resaving || this.state.revision !== this.persistedRevision);
  }
  private failed(error: unknown): never {
    const failure = error instanceof Error ? error : new Error(String(error));
    this.update({ error: failure });
    throw failure;
  }
  start = (): Promise<void> => {
    if (this.started) return this.started;
    if (this.unreadable) return Promise.reject(this.state.error);
    this.started = this.initialize();
    return this.started;
  };
  get unreadable() {
    return (
      !this.invalidated &&
      this.session !== null &&
      !this.state.ready &&
      this.state.error !== null &&
      commentDraftStorageFailure(this.state.error) === 'schema'
    );
  }
  setAside = async (beforeDismiss: () => void) => {
    if (!this.unreadable || !this.session) return;
    const revision = await setAsideUnreadableCommentDraft(this.session, this.id);
    if (this.invalidated) return;
    if (revision === null && !this.hasUnsavedValue()) {
      this.started = this.initialize(beforeDismiss);
      return this.started;
    }
    this.diskRevision = revision;
    this.started = Promise.resolve();
    this.markReady(beforeDismiss);
    await this.flush();
  };
  private markReady(beforeDismiss?: () => void) {
    if (this.active) beforeDismiss?.();
    this.update({ ready: true, error: null });
  }
  private async load(session: Session): ReturnType<typeof loadCommentDraftState> {
    const stored = await loadCommentDraftState(session, this.id);
    if (!this.options.find) return stored;
    const found = this.options.find(await listCommentDrafts(session));
    if (found && (this.state.revision === 0 || found.id === this.id)) {
      this.id = found.id;
      this.session = { ...session, scope: found.scope };
      return { record: found, revision: found.revision };
    }
    return stored.record ? { record: null, revision: null } : stored;
  }
  private async initialize(beforeDismiss?: () => void) {
    if (this.options.enabled === false) this.showOffered();
    if (!this.scope || this.options.enabled === false) return;
    try {
      this.session = await openCommentDraftSession(this.scope, this.id);
      const loaded = await this.load(this.session);
      if (this.invalidated) return;
      const record = loaded.record;
      this.diskRevision = loaded.revision;
      this.persistedBody = record?.value.body ?? '';
      if (record && this.state.revision === 0) {
        this.originalMessage = record.originalMessage;
        const value = this.withAudience(record.value);
        const changed = value !== record.value;
        this.update({
          value,
          revision: changed ? 1 : 0,
          dirty: changed,
          restored: true,
          originalMessage: record.originalMessage,
        });
      } else this.showOffered();
      this.markReady(beforeDismiss);
    } catch (error) {
      this.started = null;
      this.failed(error);
    }
  }
  private showOffered() {
    const { offered } = this.options;
    if (!offered || this.state.revision !== 0) return;
    const unsaved = offered.docId === null;
    this.update({
      value: this.withAudience(offered.value),
      revision: unsaved ? 1 : 0,
      dirty: unsaved,
    });
  }
  get draftId(): string {
    return this.options.id;
  }
  carryUnscoped(value: Value, revision: number) {
    this.state = this.derived({
      ...this.state,
      value: this.withAudience(value),
      revision,
      dirty: true,
    });
  }
  setValue = (value: Value) => {
    if (this.invalidated) return;
    if (this.sent !== null && !value.body.startsWith(this.sent.body)) this.sent = null;
    this.update({
      value: this.withAudience(value),
      revision: this.state.revision + 1,
      dirty: true,
    });
    void this.flush().catch(() => {});
  };
  flush = async (): Promise<void> => {
    if (this.options.enabled === false || !this.hasUnsavedValue()) return;
    if (this.awaitsAccount()) throw new Error('Comment recovery is waiting for the account.');
    try {
      await this.start();
      if (!this.session) throw new Error('Comment recovery identity is unavailable.');
      if (this.saving) {
        await this.saving;
        return this.flush();
      }
      this.saving = this.saveLatest();
      try {
        await this.saving;
      } finally {
        this.saving = null;
      }
    } catch (error) {
      this.failed(error);
    }
  };
  private follow = async (): Promise<void> => {
    const { kind, find } = this.options;
    if (kind === 'reply' || kind === 'edit') return;
    await this.saving?.catch(() => {});
    if (!this.session) return;
    const { record, revision } = await loadCommentDraftState(this.session, this.id);
    if (this.saving) return await this.follow();
    if (!this.state.ready || revision === this.diskRevision) return;
    if (record && find && !find([record])) return;
    const { value: shown } = this.state;
    const isNewText = shown.body !== '' && shown.body !== this.persistedBody;
    if (record !== null && shown.body !== '' && (isNewText || this.hasUnsavedValue())) return;
    if (isNewText) {
      this.diskRevision = revision;
      return await this.flush();
    }
    const value = record?.value ?? { ...shown, body: '', mentions: [] };
    this.diskRevision = revision;
    this.persistedBody = value.body;
    this.persistedRevision = this.state.revision + 1;
    this.update({
      value: this.withAudience(value),
      revision: this.persistedRevision,
      dirty: false,
      error: null,
    });
  };
  private async saveLatest() {
    const session = this.session;
    if (!session) return;
    while (this.hasUnsavedValue()) {
      const { value, revision } = this.state;
      if (value.body.length === 0) {
        if (this.diskRevision !== null) {
          const cleared = await clearCommentDraft(session, this.id, this.diskRevision);
          if (!cleared) throw new Error('Another window changed this comment.');
          this.diskRevision += 1;
        }
      } else {
        const result = await saveCommentDraft(
          session,
          {
            ...this.options,
            id: this.id,
            value,
            originalMessage: this.originalMessage,
          },
          this.diskRevision,
        );
        this.id = result.record.id;
        this.diskRevision = result.record.revision;
      }
      this.persistedRevision = revision;
      this.persistedBody = value.body;
      this.resaving = false;
      this.update({ error: null, dirty: this.persistedRevision !== this.state.revision });
    }
  }
  discard = async (revision: number): Promise<boolean> => {
    try {
      return await this.clearValue(revision);
    } catch {
      return false;
    }
  };
  private async clearValue(revision: number): Promise<boolean> {
    if (revision !== this.state.revision) return false;
    if (!this.scope) {
      this.persistedRevision = revision;
      this.update({ value: emptyValue, restored: false, dirty: false, error: null });
      return true;
    }
    try {
      await this.flush();
      if (revision !== this.state.revision) return false;
      if (this.session && this.diskRevision !== null) {
        const session = this.session;
        const diskRevision = this.diskRevision;
        this.saving = (async () => {
          if (!(await clearCommentDraft(session, this.id, diskRevision))) {
            throw new Error('Another window changed this comment.');
          }
          this.diskRevision = diskRevision + 1;
        })();
        try {
          await this.saving;
        } finally {
          this.saving = null;
        }
      }
      if (revision !== this.state.revision) return false;
      this.update({
        value: { ...this.state.value, body: '', mentions: [] },
        restored: false,
      });
      return true;
    } catch (error) {
      this.failed(error);
    }
  }
  enqueue = async (
    revision: number,
    operation: CommentOperation,
    anchor?: { from: number; to: number; text: string },
    {
      onQueued,
      takeOutSent,
      ...queueOptions
    }: {
      readonly writesMark?: boolean;
      readonly onQueued?: () => void;
      readonly takeOutSent?: () => boolean;
    } = {},
  ): Promise<boolean> => {
    if (revision !== this.state.revision) return false;
    await this.flush();
    if (this.state.value.body !== this.persistedBody) {
      this.resaving = true;
      await this.flush();
    }
    if (revision !== this.state.revision || !this.session || this.diskRevision === null)
      return false;
    const session = this.session;
    const diskRevision = this.diskRevision;
    this.sent = this.state.value;
    const queueing = Promise.withResolvers<void>();
    this.saving = queueing.promise;
    try {
      const { record, replaced } = await enqueueCommentOperation(
        session,
        this.id,
        diskRevision,
        operation,
        anchor,
        queueOptions,
      );
      reportOutboxRecordTransition(operation.operationId, 'queued', 'enqueued');
      for (const operationId of replaced)
        reportOutboxRecordTransition(operationId, 'discarded', 'replaced');
      this.diskRevision = diskRevision + 1;
      this.persistedRevision = revision;
      this.persistedBody = '';
      flushSync(() => {
        announceCommentOutboxEnqueued({ scope: session.scope, record, replaced });
        if (revision === this.state.revision) {
          this.update({
            value: { ...this.state.value, body: '', mentions: [] },
            restored: false,
            dirty: false,
            error: null,
          });
        } else if (operation.kind !== 'edit' && !(this.active && takeOutSent?.())) {
          this.update({ value: withoutSent(this.state.value, this.sent) });
        }
        onQueued?.();
      });
      return true;
    } finally {
      this.sent = null;
      this.saving = null;
      queueing.resolve();
    }
  };
}

export function useCommentDraft(options: CommentDraftOptions) {
  const scope = useCommentDraftScope();
  const key = JSON.stringify([
    scope,
    options.id,
    options.docId,
    options.enabled !== false,
    options.audience?.canChoose,
  ]);
  const [controller, setController] = useState(() => new DraftController(key, scope, options));
  if (controller.key !== key) {
    const next = new DraftController(key, scope, options);
    const identityJustResolved = controller.scope === null && scope !== null;
    const sameOwner =
      controller.scope === null ||
      (scope !== null && sameCommentDraftScope(controller.scope, scope));
    const sameDraftRebound = controller.draftId === options.id && sameOwner;
    if ((identityJustResolved || sameDraftRebound) && controller.hasUnsavedValue()) {
      next.carryUnscoped(controller.state.value, controller.state.revision);
    }
    setController(next);
  }
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  useEffect(() => {
    const unwatch = controller.watch();
    void controller
      .start()
      .then(() => controller.flush())
      .catch(() => {});
    return () => {
      unwatch();
      controller.dispose();
    };
  }, [controller]);
  return {
    ...state,
    latest: controller.snapshot,
    setAside: controller.unreadable ? controller.setAside : null,
    setValue: controller.setValue,
    flush: controller.flush,
    discard: controller.discard,
    enqueue: controller.enqueue,
  };
}
