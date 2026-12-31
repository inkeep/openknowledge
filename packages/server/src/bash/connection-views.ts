import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { copyDetachedFromSource } from '../detached-string.ts';
import {
  type CollaborationPersistence,
  DUPLICATE_WINDOW_MS,
  type StoredHeadVersion,
} from '../storage/providers.ts';
import type { BrainCommandResult } from './brain-shell.ts';
import type { ReadLogEntry } from './crdt-fs.ts';

type SilentOrPrinted = Pick<BrainCommandResult, 'stdout' | 'stderr'>;

export interface SeenHeadVersion extends StoredHeadVersion {
  readonly shownThrough?: number;
  readonly unshown?: boolean;
}

export interface SeenDocument {
  readonly documentPath: DocumentPath;
  readonly version: SeenHeadVersion | undefined;
  readonly unread?: boolean;
}

export interface Note extends SeenHeadVersion {
  readonly readAt: number;
}

type Admitted = Note | { readonly epoch: null; readonly seq: null };

type SeenVersion = Admitted & {
  readonly at: number;
  readonly order: number;
};

const UNKNOWN: Admitted = { epoch: null, seq: null };

const DEFAULT_LIMITS = {
  sessionPaths: 8192,
  memberEntries: 16_384,
  memberBytes: 4 * 1024 * 1024,
  brainEntries: 24_576,
  brainBytes: 6 * 1024 * 1024,
};

function older(prior: StoredHeadVersion, version: StoredHeadVersion): boolean {
  return prior.epoch === version.epoch && prior.seq > version.seq;
}

function whatWasShown(
  notes: readonly SeenHeadVersion[],
  seq: number,
): Pick<SeenHeadVersion, 'shownThrough' | 'unshown'> {
  const limits = (of: readonly SeenHeadVersion[]) =>
    of.map((note) => note.shownThrough ?? note.seq);
  const shown = limits(notes.filter((note) => !note.unshown));
  const unshown = shown.length === 0;
  const through = unshown ? Math.min(...limits(notes)) : Math.max(...shown);
  return {
    ...(through < seq ? { shownThrough: through } : {}),
    ...(unshown ? { unshown } : {}),
  };
}

const wasAnswered = (note: Note) => note.readAt > -Infinity;

function joined(prior: Note, read: Note, start: number): Note | undefined {
  if (prior.epoch !== read.epoch) return read;
  const isOlder = older(prior, read);
  const counts = prior.readAt > start;
  const keepsPrior = wasAnswered(read) ? isOlder && counts : isOlder || wasAnswered(prior);
  const { epoch, seq } = keepsPrior ? prior : read;
  const shown = whatWasShown([prior, read], seq);
  const movesNoLimit = shown.shownThrough === prior.shownThrough && shown.unshown === prior.unshown;
  if (isOlder && counts && movesNoLimit) return undefined;
  return { epoch, seq, ...shown, readAt: Math.max(prior.readAt, read.readAt) };
}

function entryBytes(path: DocumentPath, version: Admitted): number {
  return 160 + 2 * (path.length + (version.epoch?.length ?? 0));
}

class Member {
  readonly id: string | null;
  readonly overhead: number;
  readonly sessions = new Map<string, Session>();
  entries = 0;
  bytes = 0;
  evicted: number;

  constructor(id: string | null, evicted: number) {
    this.id = id === null ? null : copyDetachedFromSource(id);
    this.evicted = evicted;
    this.overhead = 256 + 2 * (id?.length ?? 0);
  }
}

class Session {
  readonly member: Member;
  readonly id: string;
  readonly overhead: number;
  readonly paths = new Map<DocumentPath, SeenVersion>();
  lastAt = -Infinity;
  ordered = true;
  evicted: number;

  constructor(member: Member, id: string) {
    this.member = member;
    this.evicted = member.evicted;
    this.id = copyDetachedFromSource(id);
    this.overhead = 512 + 2 * id.length;
  }
}

export interface SeenSnapshot {
  readonly documentPath: DocumentPath;
  readonly version: SeenHeadVersion;
}

export interface ConnectionView {
  windowStart(): number;
  lastSeen(connection: string, documentPath: DocumentPath): SeenHeadVersion | undefined;
  lastNoted(connection: string, documentPath: DocumentPath): Note | undefined;
  seenBy(connection: string): SeenSnapshot[];
  mark(): number;
  remember(connection: string, seen: Iterable<SeenDocument>, since?: number): void;
}

export class ConnectionViews implements ConnectionView {
  private readonly members = new Map<string | null, Member>();
  private readonly now: () => number;
  private readonly limits: typeof DEFAULT_LIMITS;
  private entries = 0;
  private bytes = 0;
  private order = 0;
  private earliest = Infinity;
  private evicted = -1;

  constructor(now: () => number = Date.now, bounds: Partial<typeof DEFAULT_LIMITS> = {}) {
    this.now = now;
    this.limits = { ...DEFAULT_LIMITS, ...bounds };
  }

  forMember(id: string | null): ConnectionView {
    if (id === null)
      return {
        windowStart: () => this.windowStart(),
        lastSeen: () => undefined,
        lastNoted: () => undefined,
        seenBy: () => [],
        mark: () => this.mark(),
        remember: () => {},
      };
    return {
      windowStart: () => this.windowStart(),
      lastSeen: (connection, path) => this.lastSeenBy(id, connection, path),
      lastNoted: (connection, path) => this.lastNotedBy(id, connection, path),
      seenBy: (connection) => this.snapshot(id, connection),
      mark: () => this.mark(),
      remember: (connection, seen, since) => this.record(id, connection, seen, since),
    };
  }

  windowStart(): number {
    return this.now() - DUPLICATE_WINDOW_MS;
  }

  mark(): number {
    return this.order;
  }

  lastSeen(connection: string, documentPath: DocumentPath): SeenHeadVersion | undefined {
    return this.lastSeenBy(null, connection, documentPath);
  }

  lastNoted(connection: string, documentPath: DocumentPath): Note | undefined {
    return this.lastNotedBy(null, connection, documentPath);
  }

  seenBy(connection: string): SeenSnapshot[] {
    return this.snapshot(null, connection);
  }

  remember(connection: string, seen: Iterable<SeenDocument>, since?: number): void {
    this.record(null, connection, seen, since);
  }

  private lastNotedBy(
    owner: string | null,
    connection: string,
    documentPath: DocumentPath,
  ): Note | undefined {
    const entry = this.members.get(owner)?.sessions.get(connection)?.paths.get(documentPath);
    if (!entry || entry.epoch === null || entry.at <= this.windowStart()) return undefined;
    const { epoch, seq, shownThrough, unshown, readAt } = entry;
    return { epoch, seq, shownThrough, unshown, readAt };
  }

  private lastSeenBy(
    owner: string | null,
    connection: string,
    documentPath: DocumentPath,
  ): SeenHeadVersion | undefined {
    const note = this.lastNotedBy(owner, connection, documentPath);
    if (!note || note.readAt <= this.windowStart()) return undefined;
    const { epoch, seq, shownThrough, unshown } = note;
    return { epoch, seq, shownThrough, unshown };
  }

  private snapshot(owner: string | null, connection: string): SeenSnapshot[] {
    const snapshot: SeenSnapshot[] = [];
    const session = this.members.get(owner)?.sessions.get(connection);
    for (const documentPath of session?.paths.keys() ?? []) {
      const version = this.lastSeenBy(owner, connection, documentPath);
      if (version) snapshot.push({ documentPath, version });
    }
    return snapshot;
  }

  private release(session: Session, path: DocumentPath, entry: SeenVersion) {
    const { member } = session;
    session.paths.delete(path);
    member.entries--;
    this.entries--;
    const bytes = entryBytes(path, entry);
    member.bytes -= bytes;
    this.bytes -= bytes;
  }

  private remove(session: Session, path: DocumentPath, entry: SeenVersion, evicted = false) {
    const { member } = session;
    if (evicted) session.evicted = this.order++;
    this.release(session, path, entry);
    let bytes = 0;
    if (session.paths.size === 0) {
      member.sessions.delete(session.id);
      member.evicted = Math.max(member.evicted, session.evicted);
      bytes += session.overhead;
    }
    if (member.entries === 0) {
      this.members.delete(member.id);
      this.evicted = Math.max(this.evicted, member.evicted);
      bytes += member.overhead;
    }
    member.bytes -= bytes;
    this.bytes -= bytes;
  }

  private drop(session: Session) {
    for (const [path, entry] of session.paths) this.remove(session, path, entry, true);
  }

  private prune(start: number) {
    if (this.earliest > start) return;
    this.earliest = Infinity;
    for (const member of this.members.values()) {
      for (const session of member.sessions.values()) {
        for (const [path, entry] of session.paths) {
          if (entry.at <= start) this.remove(session, path, entry);
          else {
            this.earliest = Math.min(this.earliest, entry.at);
            if (session.ordered) break;
          }
        }
      }
    }
  }

  private aboveShare(cap: number, usage: (member: Member) => number): Member | undefined {
    let largest = cap / this.members.size;
    let holder: Member | undefined;
    for (const member of this.members.values()) {
      const used = usage(member);
      if (used > largest) {
        largest = used;
        holder = member;
      }
    }
    return holder;
  }

  private removeOldest(session: Session) {
    for (const [path, entry] of session.paths) {
      this.remove(session, path, entry, true);
      return;
    }
  }

  private trimMember(session: Session) {
    const { member } = session;
    const { memberEntries, memberBytes } = this.limits;
    const isOver = () => member.entries > memberEntries || member.bytes > memberBytes;
    if (!isOver()) return;
    for (const other of member.sessions.values()) {
      if (other === session || !isOver()) break;
      this.drop(other);
    }
    while (isOver()) this.removeOldest(session);
  }

  private trimLargest(cap: number, usage: (member: Member) => number) {
    const coldest = this.aboveShare(cap, usage)?.sessions.values().next().value;
    if (coldest) this.removeOldest(coldest);
  }

  private trimBrain() {
    const { brainBytes, brainEntries } = this.limits;
    while (this.bytes > brainBytes) this.trimLargest(brainBytes, (member) => member.bytes);
    if (this.entries > brainEntries) this.trimLargest(brainEntries, (member) => member.entries);
  }

  private admitted(
    member: Member | undefined,
    connection: string,
    seen: Iterable<SeenDocument>,
    since: number | undefined,
    at: number,
  ): Map<DocumentPath, Admitted> {
    const session = member?.sessions.get(connection);
    const evicted = session?.evicted ?? member?.evicted ?? this.evicted;
    const overlaps = (order: number) => since !== undefined && order >= since;
    const admitted = new Map<DocumentPath, Admitted>();
    const start = at - DUPLICATE_WINDOW_MS;
    for (const { documentPath, version, unread } of seen) {
      if (!version) continue;
      const read: Note = { ...version, readAt: unread ? -Infinity : at };
      const earlier = admitted.get(documentPath);
      const stored = session?.paths.get(documentPath);
      let next: Admitted | undefined;
      if (earlier !== undefined)
        next = earlier.epoch === null ? undefined : joined(earlier, read, start);
      else if (stored === undefined) next = overlaps(evicted) ? UNKNOWN : read;
      else if (stored.epoch === null) next = overlaps(stored.order) ? UNKNOWN : read;
      else next = joined(stored, read, start);
      if (next === undefined) continue;
      admitted.delete(documentPath);
      admitted.set(documentPath, next);
    }
    return admitted;
  }

  private record(
    owner: string | null,
    connection: string,
    seen: Iterable<SeenDocument>,
    since: number | undefined,
  ): void {
    const at = this.now();
    this.prune(at - DUPLICATE_WINDOW_MS);
    const admitted = this.admitted(this.members.get(owner), connection, seen, since, at);
    if (admitted.size === 0) return;
    const member = this.members.get(owner) ?? new Member(owner, this.evicted);
    const session = member.sessions.get(connection) ?? new Session(member, connection);
    const { sessionPaths, memberBytes, brainBytes } = this.limits;
    const available = Math.min(memberBytes, brainBytes) - session.overhead - member.overhead;
    let touched = false;
    for (const [documentPath, version] of admitted) {
      const prior = session.paths.get(documentPath);
      let bytes = entryBytes(documentPath, version);
      if (bytes > available) {
        if (prior) this.remove(session, documentPath, prior, true);
        continue;
      }
      if (prior) this.release(session, documentPath, prior);
      else if (session.paths.size >= sessionPaths) this.removeOldest(session);
      if (!this.members.has(member.id)) {
        this.members.set(member.id, member);
        bytes += member.overhead;
      }
      const joining = !member.sessions.has(session.id);
      if (joining) bytes += session.overhead;
      if (!touched || joining) {
        member.sessions.delete(session.id);
        member.sessions.set(session.id, session);
        if (at < session.lastAt) session.ordered = false;
        session.lastAt = at;
        touched = true;
      }
      const order = this.order++;
      session.paths.set(
        storedDocumentPath(copyDetachedFromSource(documentPath)),
        version.epoch === null
          ? { epoch: null, seq: null, at, order }
          : { ...version, epoch: copyDetachedFromSource(version.epoch), at, order },
      );
      this.earliest = Math.min(this.earliest, at);
      member.entries++;
      member.bytes += bytes;
      this.bytes += bytes;
      this.entries++;
      this.trimMember(session);
      this.trimBrain();
    }
  }
}

export interface BrainConnection {
  readonly id: string;
  readonly apiSession?: string;
  readonly views: ConnectionView;
}

export function shownShortOf(
  connection: BrainConnection | undefined,
  path: DocumentPath,
  { epoch, seq }: StoredHeadVersion,
  alsoShown: readonly (SeenHeadVersion | undefined)[] = [],
): Pick<SeenHeadVersion, 'shownThrough' | 'unshown'> {
  const noted = connection?.views.lastNoted(connection.id, path);
  const notes = [noted, ...alsoShown].flatMap((note) => (note?.epoch === epoch ? [note] : []));
  return whatWasShown(notes, seq);
}

export function basesWithWhatWasShown(
  { id, views }: BrainConnection,
  base: ReadonlyMap<string, SeenHeadVersion>,
): Map<string, SeenHeadVersion> {
  return new Map(
    [...base].map(([path, named]) => {
      const note = views.lastNoted(id, storedDocumentPath(path));
      const isKnown =
        note && wasAnswered(note) && note.epoch === named.epoch && named.seq <= note.seq;
      if (!isKnown) return [path, named];
      const { epoch, seq } = named;
      const predatesNote = note.unshown && seq <= (note.shownThrough ?? note.seq - 1);
      const saysItself = named.shownThrough !== undefined || predatesNote;
      return [path, { epoch, seq, ...whatWasShown(saysItself ? [note, named] : [note], seq) }];
    }),
  );
}

export function readsAsShown<Read extends ReadLogEntry>(
  connection: BrainConnection | undefined,
  { reads, stdout, stderr }: SilentOrPrinted & { readonly reads: readonly Read[] },
  base: ReadonlyMap<string, SeenHeadVersion> | undefined,
): (Read & SeenDocument)[] {
  const printed = stdout !== '' || stderr !== '';
  return reads.map((read) => {
    const { documentPath, version } = read;
    if (!version) return read;
    const shown =
      printed || read.limit
        ? read.limit
        : shownShortOf(connection, documentPath, version, [base?.get(documentPath)]);
    return shown ? { ...read, version: { ...version, ...shown } } : read;
  });
}

export function shownInBoth(first: SeenHeadVersion, second: SeenHeadVersion): SeenHeadVersion {
  if (first.epoch !== second.epoch) return second;
  const { epoch, seq } = older(first, second) ? first : second;
  return { epoch, seq, ...whatWasShown([first, second], seq) };
}

export function recalling(
  views: ConnectionView,
  recalled: ReadonlyMap<DocumentPath, SeenHeadVersion>,
): ConnectionView {
  const lastNoted = (connection: string, path: DocumentPath): Note | undefined => {
    const note = views.lastNoted(connection, path);
    const told = recalled.get(path);
    if (told === undefined || (note && note.epoch !== told.epoch)) return note;
    const start = views.windowStart();
    const prior = { ...told, readAt: start + 1 };
    return note ? (joined(prior, note, start) ?? prior) : prior;
  };
  const lastSeen = (connection: string, path: DocumentPath): SeenHeadVersion | undefined => {
    const note = lastNoted(connection, path);
    return note?.epoch === recalled.get(path)?.epoch && note
      ? { epoch: note.epoch, seq: note.seq, ...whatWasShown([note], note.seq) }
      : views.lastSeen(connection, path);
  };
  return {
    windowStart: () => views.windowStart(),
    mark: () => views.mark(),
    remember: (connection, seen, since) => views.remember(connection, seen, since),
    lastNoted,
    lastSeen,
    seenBy: (connection) => [
      ...views.seenBy(connection).filter(({ documentPath }) => !recalled.has(documentPath)),
      ...[...recalled.keys()].flatMap((documentPath) => {
        const version = lastSeen(connection, documentPath);
        return version ? [{ documentPath, version }] : [];
      }),
    ],
  };
}

export function rememberReads(
  connection: BrainConnection,
  output: Pick<BrainCommandResult, 'reads' | 'stdout' | 'stderr'>,
  since: number | undefined,
  base: ReadonlyMap<string, SeenHeadVersion> | undefined,
): void {
  connection.views.remember(connection.id, readsAsShown(connection, output, base), since);
}

export function asLimit({ documentPath, version }: SeenDocument): SeenDocument {
  return { documentPath, version: version && { ...version, unshown: true }, unread: true };
}

export function countAsRead(
  { id, views }: BrainConnection,
  reads: readonly SeenDocument[],
  movedDocs: readonly { readonly from: string; readonly to: DocumentPath }[],
): void {
  const movedTo = new Map(movedDocs.map(({ from, to }) => [from, to]));
  const answered = reads.flatMap((read) => {
    const documentPath = movedTo.get(read.documentPath);
    return documentPath === undefined ? [read] : [read, { ...read, documentPath }];
  });
  const isStillNoted = ({ documentPath, version }: SeenDocument) =>
    version !== undefined && views.lastNoted(id, documentPath)?.epoch === version.epoch;
  views.remember(id, answered.filter(isStillNoted));
}

export function sessionsOf({ id, apiSession }: BrainConnection): string[] {
  return apiSession === undefined ? [id] : [id, apiSession];
}

export async function docsWrittenRecentlyBy(
  connection: BrainConnection,
  ledger: Required<Pick<CollaborationPersistence, 'recentlyWrittenDocs'>>,
): Promise<DocumentPath[]> {
  const since = connection.views.windowStart();
  const written = await Promise.all(
    sessionsOf(connection).map((session) => ledger.recentlyWrittenDocs(session, since)),
  );
  return written.flat();
}
