import type { DocMapping } from './custody-store.ts';

export type IncomingChange =
  | {
      readonly kind: 'edit';
      readonly docId: string;
      readonly from: string;
      readonly revision: string;
    }
  | { readonly kind: 'move' | 'outgoing'; readonly docId: string; readonly from: string }
  | {
      readonly kind: 'leave';
      readonly docId: string;
      readonly from: string;
      readonly heldBy: readonly IncomingRef[];
    }
  | { readonly kind: 'arrive'; readonly documentPath: string; readonly at: string };

export type IncomingRef = { readonly docId: string } | { readonly documentPath: string };

export interface IncomingCustody {
  readonly mapping: (docId: string) => DocMapping | null;
  readonly heldAt: (relPath: string) => boolean;
  readonly current: (docId: string, contentHash: DocMapping['contentHash']) => boolean;
  readonly pushing: (docId: string) => boolean;
  readonly stuck: (docId: string) => boolean;
  readonly stuckName: (documentPath: string) => boolean;
  readonly unreadable: (error: unknown) => void;
}

type ChangeState = 'waiting' | 'stuck' | 'landed';

type HolderVerdicts = Map<readonly IncomingRef[], boolean>;

function keyOf(ref: IncomingRef): string {
  return 'docId' in ref ? `doc:${ref.docId}` : `name:${ref.documentPath}`;
}

export class IncomingChanges {
  readonly #custody: IncomingCustody;
  #estimate = 0;
  readonly #changes = new Map<string, IncomingChange>();
  readonly #stuck = new Set<string>();

  constructor(custody: IncomingCustody) {
    this.#custody = custody;
  }

  startListing(estimate: number): void {
    for (const change of this.#changes.values())
      if (change.kind !== 'outgoing' && change.kind !== 'edit') this.drop(change);
    this.#estimate = estimate;
  }

  clearOutgoing(): void {
    for (const change of this.#changes.values()) if (change.kind === 'outgoing') this.drop(change);
  }

  track(changes: Iterable<IncomingChange>): void {
    this.#estimate = 0;
    const holders: HolderVerdicts = new Map();
    for (const change of changes) {
      const key = keyOf(change);
      if (change.kind === 'edit' && this.#changes.get(key)?.kind === 'outgoing') continue;
      this.#changes.set(key, change);
      this.#check(key, holders);
    }
  }

  drop(ref: IncomingRef): void {
    const key = keyOf(ref);
    this.#changes.delete(key);
    this.#stuck.delete(key);
  }

  settle(ref: IncomingRef): void {
    this.#check(keyOf(ref), new Map());
  }

  settleAll(): void {
    const holders: HolderVerdicts = new Map();
    for (const key of this.#changes.keys()) this.#check(key, holders);
  }

  get remaining(): number {
    let moving = this.#estimate;
    let arriving = 0;
    let leaving = 0;
    for (const [key, change] of this.#changes) {
      if (this.#stuck.has(key) || ('docId' in change && this.#custody.pushing(change.docId)))
        continue;
      if (change.kind === 'arrive') arriving += 1;
      else if (change.kind === 'leave') leaving += 1;
      else moving += 1;
    }
    return moving + Math.max(arriving, leaving);
  }

  #check(key: string, holders: HolderVerdicts): void {
    const change = this.#changes.get(key);
    if (change === undefined) return;
    const state = this.#readState(change, holders);
    if (state === 'landed') this.drop(change);
    else if (state === 'stuck') this.#stuck.add(key);
    else this.#stuck.delete(key);
  }

  #readState(change: IncomingChange, holders: HolderVerdicts): ChangeState {
    try {
      return this.#stateOf(change, holders);
    } catch (error) {
      this.#custody.unreadable(error);
      return 'waiting';
    }
  }

  #stateOf(change: IncomingChange, holders: HolderVerdicts): ChangeState {
    if (change.kind === 'arrive') {
      if (this.#custody.heldAt(change.at)) return 'landed';
      return this.#custody.stuckName(change.documentPath) ? 'stuck' : 'waiting';
    }
    const mapping = this.#custody.mapping(change.docId);
    if (mapping?.relPath !== change.from) return 'landed';
    if (
      change.kind === 'edit' &&
      (mapping.remoteRevision !== change.revision ||
        this.#custody.current(change.docId, mapping.contentHash))
    )
      return 'landed';
    if (this.#custody.stuck(change.docId)) return 'stuck';
    if (change.kind === 'leave' && this.#heldOnlyByStuck(change.heldBy, holders)) return 'stuck';
    return 'waiting';
  }

  #heldOnlyByStuck(heldBy: readonly IncomingRef[], holders: HolderVerdicts): boolean {
    const known = holders.get(heldBy);
    if (known !== undefined) return known;
    const verdict = heldBy.length > 0 && heldBy.every(this.#refStuck);
    holders.set(heldBy, verdict);
    return verdict;
  }

  readonly #refStuck = (ref: IncomingRef): boolean =>
    'docId' in ref ? this.#custody.stuck(ref.docId) : this.#custody.stuckName(ref.documentPath);
}
