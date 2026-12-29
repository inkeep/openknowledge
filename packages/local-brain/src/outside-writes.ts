import {
  CustodyStore,
  type DocKey,
  equalPublicationBytes,
  type FileObservation,
} from '@inkeep/openknowledge-daemon';
import { watcherClock } from '@inkeep/openknowledge-server';
import type { BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { isDisplacedVersion } from './displaced-versions.ts';
import { documentPathOfFile, lexicalDocClass } from './document-class.ts';
import type { LocalFileProposal } from './file-intake.ts';
import { endsBefore, SLOWEST_WRITE_MS } from './hidden-text.ts';
import type { ImportedFile } from './inventory.ts';

export interface OutsideWriteWaits {
  readonly quietMs: number;
  readonly unfinishedMs: number;
}

const WAITS: OutsideWriteWaits = { quietMs: 2_000, unfinishedMs: SLOWEST_WRITE_MS };
const MAX_WAIT_MS = 60_000;

interface OutsideWrite extends DocKey {
  relPath: string;
  readonly epoch: string | undefined;
  readonly identity: string;
  readonly modifiedNs: string;
  readonly hash: string;
  newWriting: boolean;
  readonly waiting: QuietPeriod | undefined;
}

interface QuietPeriod {
  readonly quietAt: number;
  saveBy: number | undefined;
  awaitedMove?: string | undefined;
  readonly empty: boolean;
  readonly pageKeepsText?: boolean;
  readonly cut: boolean;
  readonly closing?: true;
}

function saveDeadline(waiting: QuietPeriod, empty: boolean): number {
  return empty ? Infinity : (waiting.saveBy ?? Infinity);
}

function dueAt(waiting: QuietPeriod): number {
  return Math.min(waiting.quietAt, saveDeadline(waiting, waiting.empty));
}

function isAwaited({ pageKeepsText, saveBy, awaitedMove }: QuietPeriod): boolean {
  return pageKeepsText === true || saveBy !== undefined || awaitedMove !== undefined;
}

function beginsWith(bytes: Uint8Array, start: Uint8Array): boolean {
  return equalPublicationBytes(bytes.subarray(0, start.byteLength), start);
}

function asNewWriting(proposal: LocalFileProposal): LocalFileProposal {
  return { ...proposal, keepNewer: { exempt: () => true } };
}

function ageOf(file: ImportedFile): number {
  return Date.now() - Number(BigInt(file.changedNs) / 1_000_000n);
}

export class OutsideWrites {
  readonly #clock = watcherClock();
  readonly #writes = new Map<string, OutsideWrite>();
  readonly #waits: OutsideWriteWaits;

  constructor(waits: OutsideWriteWaits = WAITS) {
    this.#waits = waits;
  }

  rememberFile(file: ImportedFile, key: DocKey): void {
    const known = this.#writes.get(key.docId);
    const newWriting = known?.newWriting === true && known.hash === file.contentHash;
    this.#remember(file, key, undefined, newWriting);
  }

  rememberNewFile(file: ImportedFile, key: DocKey): void {
    const cut = file.bytes.length === 0;
    const quiet = cut ? this.#waits.unfinishedMs : this.#waits.quietMs;
    const quietAt = this.#clock.monotonicNow() + quiet;
    this.#remember(
      file,
      key,
      ageOf(file) < quiet ? { quietAt, saveBy: undefined, empty: cut, cut } : undefined,
    );
  }

  #remember(
    file: ImportedFile,
    key: DocKey,
    waiting: QuietPeriod | undefined,
    newWriting = false,
  ): void {
    if (file.docClass !== 'markdown') return;
    this.#writes.set(key.docId, {
      ...key,
      relPath: file.relPath,
      epoch: undefined,
      identity: `${file.device}:${file.inode}`,
      modifiedNs: file.modifiedNs,
      hash: file.contentHash,
      newWriting,
      waiting,
    });
  }

  delayFor(documents: readonly string[], includeCuts: boolean): number | undefined {
    let delay: number | undefined;
    for (const docId of documents) {
      const waiting = this.#writes.get(docId)?.waiting;
      if (waiting?.cut && !waiting.closing && !includeCuts) continue;
      delay = Math.max(delay ?? 0, waiting ? dueAt(waiting) - this.#clock.monotonicNow() : 0);
    }
    return delay;
  }

  shortDelay(docId: string): number | undefined {
    return this.delayFor([docId], false);
  }

  beginClose(): boolean {
    let delaysSave = false;
    for (const [docId, write] of this.#writes) {
      const { waiting } = write;
      if (!waiting || waiting.pageKeepsText) continue;
      if (waiting.saveBy !== undefined) delaysSave = true;
      if (!waiting.cut || waiting.closing) continue;
      const quietAt = waiting.quietAt - this.#waits.unfinishedMs + this.#waits.quietMs;
      this.#writes.set(docId, { ...write, waiting: { ...waiting, closing: true, quietAt } });
    }
    return delaysSave;
  }

  holds(docId: string): boolean {
    const waiting = this.#writes.get(docId)?.waiting;
    return waiting !== undefined && dueAt(waiting) > this.#clock.monotonicNow();
  }

  waitingOnEmpty(docId: string): boolean {
    return this.#writes.get(docId)?.waiting?.empty === true;
  }

  startMoveWait(docId: string, path: string): boolean {
    const write = this.#writes.get(docId);
    if (!write?.waiting) return false;
    if (documentPathOfFile(write.relPath) === path) {
      write.waiting.awaitedMove = undefined;
      return false;
    }
    if (write.waiting.awaitedMove === path || !this.holds(docId)) return false;
    write.waiting.awaitedMove = path;
    return true;
  }

  delaysSave(docId: string): boolean {
    const write = this.#writes.get(docId);
    if (!write?.waiting || !this.holds(docId)) return false;
    write.waiting.saveBy ??= this.#clock.monotonicNow() + MAX_WAIT_MS;
    return true;
  }

  settledInPlace(docId: string): void {
    const waiting = this.#writes.get(docId)?.waiting;
    if (waiting) waiting.saveBy = undefined;
  }

  nextDelay(since: number): number | undefined {
    let earliest = Infinity;
    for (const { waiting } of this.#writes.values()) {
      if (waiting && isAwaited(waiting) && dueAt(waiting) > since)
        earliest = Math.min(earliest, dueAt(waiting));
    }
    return earliest === Infinity ? undefined : Math.max(0, earliest - this.#clock.monotonicNow());
  }

  replaced(docId: string): void {
    this.#writes.delete(docId);
  }

  renamedOnDisk(docId: string, relPath: string): void {
    const write = this.#writes.get(docId);
    if (write) write.relPath = relPath;
  }

  forgetMissing(seen: ReadonlySet<string>): void {
    for (const [docId, { relPath }] of this.#writes) {
      if (!seen.has(relPath) && !this.holds(docId)) this.#writes.delete(docId);
    }
  }

  observe(
    tx: BrainTransaction,
    file: ImportedFile,
    proposal: LocalFileProposal,
    renamedFrom = file.relPath,
  ): LocalFileProposal | undefined {
    const { relPath, contentHash: hash, bytes } = file;
    const {
      docId,
      expectedHead: { epoch },
    } = proposal;
    const workspaceId = `${proposal.bindingId}:${proposal.generation}:${proposal.bindingEpoch}`;
    const identity = `${file.device}:${file.inode}`;
    const prior = this.#writes.get(docId);
    const previous =
      prior?.workspaceId === workspaceId &&
      (prior.epoch === undefined || prior.epoch === epoch) &&
      prior.identity === identity
        ? prior
        : undefined;
    if (
      file.docClass !== 'markdown' &&
      !previous?.waiting &&
      lexicalDocClass(renamedFrom) !== 'markdown'
    )
      return proposal;
    const now = this.#clock.monotonicNow();
    if (previous?.modifiedNs === file.modifiedNs && previous.hash === hash) {
      previous.relPath = relPath;
      const { waiting } = previous;
      if (waiting?.empty) {
        previous.newWriting ||= proposal.keepNewer?.exempt() === true;
        if (waiting.pageKeepsText && now < waiting.quietAt) return undefined;
      }
      if (waiting && now >= waiting.quietAt)
        this.#writes.set(docId, { ...previous, waiting: undefined });
      return previous.newWriting ? asNewWriting(proposal) : proposal;
    }

    this.#writes.delete(docId);
    const age = ageOf(file);
    const key = { workspaceId, docId };
    if (age >= this.#waits.unfinishedMs && !previous) {
      this.rememberFile(file, key);
      return proposal;
    }
    const custody = CustodyStore.fromTransaction(tx);
    const mapping = custody.readMapping(key);
    const base = custody.readBase(key);
    if (!base || !mapping) return proposal;
    let before = base.baseBytes;
    const bornLater =
      file.birthNs !== null &&
      mapping.fileBirth !== undefined &&
      mapping.fileBirth !== null &&
      BigInt(file.birthNs) > BigInt(mapping.fileBirth);
    if (mapping.fileIdentity !== identity || bornLater) {
      const publication = custody.readPublication(key);
      if (publication?.relPath !== relPath || publication.stagedIdentity !== identity) {
        this.rememberFile(file, key);
        return proposal;
      }
      before = publication.incomingBytes;
    }
    const sameBytes = equalPublicationBytes(before, bytes);
    const published = sameBytes ? custody.readAcknowledgedFile(key) : null;
    const active = previous?.waiting;
    const changed =
      !sameBytes ||
      previous !== undefined ||
      (published?.fileIdentity === identity && published.mtimeNs !== file.modifiedNs);
    const empty = bytes.length === 0;
    const writesOn = active !== undefined && now - Math.max(0, age) < active.quietAt;
    const cut = (writesOn && active.cut) || empty || (!sameBytes && endsBefore(bytes, before));
    const quietAt = now + (cut ? this.#waits.unfinishedMs : this.#waits.quietMs);
    const olderCopy =
      (empty || !sameBytes) &&
      isDisplacedVersion(tx, key, bytes) &&
      proposal.keepNewer?.exempt() !== true;
    const goesOn = previous?.newWriting === true && beginsWith(bytes, before);
    const newWriting = goesOn || (!sameBytes && !olderCopy);
    const waiting =
      changed && (active || age < quietAt - now)
        ? {
            quietAt,
            saveBy: active?.saveBy,
            awaitedMove: active?.awaitedMove,
            empty,
            pageKeepsText: empty && olderCopy,
            cut,
          }
        : undefined;
    this.#writes.set(docId, {
      workspaceId,
      docId,
      relPath,
      epoch,
      identity,
      modifiedNs: file.modifiedNs,
      hash,
      newWriting,
      waiting,
    });
    if (waiting?.pageKeepsText) return undefined;
    return newWriting ? asNewWriting(proposal) : proposal;
  }

  mayReplace(
    key: DocKey,
    path: string,
    observed: FileObservation,
    published: FileObservation | null,
  ): boolean {
    const write = this.#writes.get(key.docId);
    if (write?.workspaceId === key.workspaceId && write.identity === observed.fileIdentity) {
      if (write.modifiedNs === observed.mtimeNs) return !this.delaysSave(key.docId);
      if (write.waiting) {
        this.delaysSave(key.docId);
        return this.#clock.monotonicNow() >= saveDeadline(write.waiting, observed.size === 0);
      }
    }
    if (lexicalDocClass(path) !== 'markdown') return true;
    if (Date.now() - Number(BigInt(observed.ctimeNs) / 1_000_000n) >= this.#waits.quietMs)
      return true;
    return (
      write?.identity !== observed.fileIdentity &&
      (published?.fileIdentity !== observed.fileIdentity || published.mtimeNs === observed.mtimeNs)
    );
  }
}
