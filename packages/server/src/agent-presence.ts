import type { Hocuspocus } from '@hocuspocus/server';
import {
  type AgentPresenceEntry,
  displayNameFromClientName,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import { isPresenceEligibleAgentId } from './agent-id.ts';
import { LONGEST_BRAIN_WINDOW_MS } from './broadcast-window.ts';
import { incrementAgentPresenceMutationError } from './metrics.ts';
import { getLogger } from './runtime-logger.ts';

const AGENT_PRESENCE_STALE_MS = 5_000;

export const BROADCASTER_EVICTION_MS = AGENT_PRESENCE_STALE_MS * 4;

export interface AgentPresenceOptions {
  readonly evictionMs?: number;
  readonly expiry?: 'always' | 'while-watched';
}

export class AgentPresenceBroadcaster {
  private readonly hocuspocus: Hocuspocus;
  private readonly log = getLogger('agent-presence');
  private readonly evictionMs: number;
  private readonly expiresWhileWatchedOnly: boolean;
  private warnedMissing = false;
  private destroyed = false;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private readonly setObservers = new Set<(agentId: string) => void>();
  private readonly returnObservers = new Set<(agentId: string) => void>();
  private readonly identityDerived = new Set<string>();
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(hocuspocus: Hocuspocus, options: AgentPresenceOptions = {}) {
    this.hocuspocus = hocuspocus;
    this.evictionMs = options.evictionMs ?? BROADCASTER_EVICTION_MS;
    this.expiresWhileWatchedOnly = options.expiry === 'while-watched';
  }

  setPresence(
    agentId: string,
    entry: AgentPresenceEntry,
    keyOrigin: 'sent' | 'identity' = 'sent',
  ): void {
    if (!isPresenceEligibleAgentId(agentId)) return;
    this.stopSettling(agentId);
    let evictedCount = 0;
    const mutated = this.mutateAgentPresence((current) => {
      const now = Date.now();
      const next: Record<string, AgentPresenceEntry> = {};
      for (const [id, e] of Object.entries(current)) {
        if (now - e.ts >= this.evictionMs && id !== agentId) {
          evictedCount++;
          continue;
        }
        next[id] = e;
      }
      next[agentId] = { ...entry, displayName: displayNameFromClientName(entry.displayName) };
      return next;
    });
    if (mutated) {
      this.log.debug(
        { agentId, action: 'set', currentDoc: entry.currentDoc, ts: entry.ts },
        '[agent-presence] set',
      );
      if (evictedCount > 0) {
        this.log.info(
          { evictedCount, thresholdMs: this.evictionMs },
          '[agent-presence] evicted stale entries',
        );
      }
      if (keyOrigin === 'identity') this.identityDerived.add(agentId);
      for (const observe of this.setObservers) observe(agentId);
    }
  }

  isIdentityDerived(agentId: string): boolean {
    return this.identityDerived.has(agentId);
  }

  observePresenceSet(observer: (agentId: string) => void): () => void {
    this.setObservers.add(observer);
    return () => this.setObservers.delete(observer);
  }

  observeReturn(observer: (agentId: string) => void): () => void {
    this.returnObservers.add(observer);
    return () => this.returnObservers.delete(observer);
  }

  announceReturn(agentId: string): void {
    for (const observe of this.returnObservers) observe(agentId);
  }

  clearPresence(agentId: string, { untouchedSince = Number.POSITIVE_INFINITY } = {}): void {
    if (!isPresenceEligibleAgentId(agentId)) return;
    const existing = this.getPresenceMap()[agentId];
    if (!existing || existing.ts > untouchedSince) return;
    this.stopSettling(agentId);
    const brain = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
    if (existing.mode === 'writing' && brain?.flushDelay) brain.flush();
    const mutated = this.mutateAgentPresence((current) => {
      const { [agentId]: _dropped, ...rest } = current;
      return rest;
    });
    if (mutated) {
      this.log.info(
        { agentId, action: 'clear', currentDoc: null, ts: Date.now() },
        '[agent-presence] clear',
      );
    }
  }

  touchMode(agentId: string, mode: AgentPresenceEntry['mode']): void {
    if (!isPresenceEligibleAgentId(agentId)) return;
    this.stopSettling(agentId);
    const at = Date.now();
    if (mode === 'writing' || !this.hocuspocus.documents.get(SYSTEM_DOC_NAME)?.flushDelay) {
      this.applyMode(agentId, mode, at);
      return;
    }
    this.applyMode(agentId, 'unchanged', at);
    this.settling.set(
      agentId,
      setTimeout(() => {
        this.settling.delete(agentId);
        this.applyMode(agentId, mode, at);
      }, LONGEST_BRAIN_WINDOW_MS),
    );
  }

  private stopSettling(agentId: string): void {
    clearTimeout(this.settling.get(agentId));
    this.settling.delete(agentId);
  }

  private applyMode(
    agentId: string,
    mode: AgentPresenceEntry['mode'] | 'unchanged',
    at: number,
  ): void {
    const touched: { currentDoc: string | null; ts: number }[] = [];
    let existed = false;
    const mutated = this.mutateAgentPresence((current) => {
      const existing = current[agentId];
      if (!existing) return current;
      existed = true;
      const ts = Math.max(existing.ts, at);
      touched.push({ currentDoc: existing.currentDoc, ts });
      const next = mode === 'unchanged' ? existing.mode : mode;
      return { ...current, [agentId]: { ...existing, mode: next, ts } };
    });
    const record = touched[0];
    if (mutated && record) {
      this.log.debug(
        { agentId, action: 'touchMode', currentDoc: record.currentDoc, ts: record.ts, mode },
        '[agent-presence] touchMode',
      );
    } else if (!existed) {
      this.log.debug(
        { agentId, action: 'touchMode', mode, reason: 'entry-missing' },
        '[agent-presence] touchMode skipped — no entry for agentId',
      );
    }
  }

  bumpPresenceTs(agentId: string): void {
    if (!isPresenceEligibleAgentId(agentId)) return;
    let touchedTs: number | null = null;
    this.mutateAgentPresence((current) => {
      const existing = current[agentId];
      if (!existing) return current;
      const ts = Date.now();
      touchedTs = ts;
      const stoppedWriting =
        existing.docTs !== undefined && ts - existing.docTs >= AGENT_PRESENCE_STALE_MS;
      const mode = stoppedWriting ? 'idle' : existing.mode;
      return { ...current, [agentId]: { ...existing, mode, ts } };
    });
    if (touchedTs !== null) {
      this.log.debug({ agentId, action: 'bumpTs', ts: touchedTs }, '[agent-presence] bumpTs');
    }
  }

  getPresenceMap(): Record<string, AgentPresenceEntry> {
    const awareness = this.resolveAwareness();
    if (!awareness) return {};
    const state = awareness.getLocalState() as {
      agentPresence?: Record<string, AgentPresenceEntry>;
    };
    return state?.agentPresence ?? {};
  }

  reviewExpiry(): void {
    if (this.expiresWhileWatchedOnly) this.scheduleExpiry(this.getPresenceMap());
  }

  destroy(): void {
    this.destroyed = true;
    if (this.expiry !== undefined) clearTimeout(this.expiry);
    this.expiry = undefined;
    for (const agentId of this.settling.keys()) this.stopSettling(agentId);
  }

  private watched(): boolean {
    return (this.hocuspocus.documents.get(SYSTEM_DOC_NAME)?.connections.size ?? 0) > 0;
  }

  private scheduleExpiry(presence: Record<string, AgentPresenceEntry>): void {
    if (this.expiry !== undefined) clearTimeout(this.expiry);
    this.expiry = undefined;
    const entries = Object.values(presence);
    if (this.destroyed || entries.length === 0) return;
    if (this.expiresWhileWatchedOnly && !this.watched()) return;
    const newest = Math.max(...entries.map((entry) => entry.ts));
    this.expiry = setTimeout(
      () => {
        this.expiry = undefined;
        this.expireStale();
      },
      Math.max(0, newest + this.evictionMs - Date.now()),
    );
  }

  private expireStale(): void {
    const awareness = this.resolveAwareness();
    if (this.destroyed || !awareness) return;
    const { agentPresence, ...rest } = (awareness.getLocalState() ?? {}) as {
      agentPresence?: Record<string, AgentPresenceEntry>;
    };
    const now = Date.now();
    const live = Object.fromEntries(
      Object.entries(agentPresence ?? {}).filter(([, entry]) => now - entry.ts < this.evictionMs),
    );
    this.forgetIdentityDerivedOutside(live);
    if (Object.keys(live).length > 0) {
      awareness.setLocalState({ ...rest, agentPresence: live });
      this.scheduleExpiry(live);
    } else awareness.setLocalState(Object.keys(rest).length > 0 ? rest : null);
  }

  private mutateAgentPresence(
    update: (current: Record<string, AgentPresenceEntry>) => Record<string, AgentPresenceEntry>,
  ): boolean {
    if (this.destroyed) return false;
    const awareness = this.resolveAwareness();
    if (!awareness) return false;
    try {
      const existing = (awareness.getLocalState() ?? {}) as {
        agentPresence?: Record<string, AgentPresenceEntry>;
      };
      const current = existing.agentPresence ?? {};
      const nextPresence = update(current);
      awareness.setLocalState({ ...existing, agentPresence: nextPresence });
      this.forgetIdentityDerivedOutside(nextPresence);
      this.scheduleExpiry(nextPresence);
      return true;
    } catch (err) {
      incrementAgentPresenceMutationError();
      this.log.error({ err }, '[agent-presence] awareness mutation failed');
      return false;
    }
  }

  private forgetIdentityDerivedOutside(presence: Record<string, AgentPresenceEntry>): void {
    for (const agentId of this.identityDerived)
      if (!Object.hasOwn(presence, agentId)) this.identityDerived.delete(agentId);
  }

  private resolveAwareness(): DocumentWithAwareness['awareness'] | null {
    const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
    if (!doc) {
      if (!this.warnedMissing) {
        this.log.warn(
          {},
          '[agent-presence] __system__ document not found — presence updates will be dropped until it is materialized',
        );
        this.warnedMissing = true;
      }
      return null;
    }
    if (this.warnedMissing) {
      this.log.info(
        {},
        '[agent-presence] __system__ document now available — resuming presence updates',
      );
      this.warnedMissing = false;
    }
    return getAwareness(doc);
  }
}

type DocumentWithAwareness = {
  awareness: {
    getLocalState: () => Record<string, unknown> | null;
    setLocalState: (state: Record<string, unknown> | null) => void;
  };
};

function getAwareness(doc: unknown): DocumentWithAwareness['awareness'] | null {
  const awareness = (doc as DocumentWithAwareness | undefined)?.awareness;
  return awareness ?? null;
}
