import { currentCloudBrainUrl, parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import { IdempotencyKeySchema } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';
import { ConvertProblemError, ConvertStoppedError } from './errors.ts';
import { ConvertDestinationSchema, sameDestination } from './move-request.ts';

const BrainRefSchema = z.strictObject({
  kind: z.enum(['folder', 'app-only']),
  projectDir: z.string().min(1),
  contentDir: z.string().min(1).nullable(),
  name: z.string(),
});

const JournalEntrySchema = z.strictObject({
  attemptId: z.string().min(1),
  state: z.enum(['converting', 'sealed', 'converted', 'clearing']),
  projectPath: z.string().min(1),
  project: BrainRefSchema,
  projectUrl: z.string().min(1),
  cloudProjectId: z.string().min(1),
  projectName: z.string(),
  at: z.number(),
});

const CreationSchema = z.strictObject({
  idempotencyKey: IdempotencyKeySchema,
  request: ConvertDestinationSchema,
});
const PendingCreateSchema = CreationSchema.extend({
  state: z.literal('creating'),
  attemptId: z.string().min(1),
});

const MoveSchema = z.strictObject({
  owner: z.union([CreationSchema, z.strictObject({ localBrainId: z.string().min(1) })]),
  local: z.enum(['untouched', 'held', 'releasing', 'released']),
  upload: z.union([
    z.enum(['none', 'uploading', 'unknown']),
    z.strictObject({ expectedDigest: z.string().min(1) }),
  ]),
});

const ResumeSchema = z.strictObject({
  estimatedScratchBytes: z.number().int().nonnegative().optional(),
  exportDigest: z.string().regex(/^[0-9a-f]{64}$/),
  include: z.strictObject({
    history: z.boolean(),
    comments: z.boolean(),
    attachments: z.boolean(),
    settings: z.boolean(),
  }),
  branches: z
    .array(z.strictObject({ coverageRoot: z.string(), branchRef: z.string().min(1) }))
    .optional(),
  maxFileBytes: z.number().int().positive(),
  lockDir: z.string().min(1),
});

const CreationHint = PendingCreateSchema.pick({ state: true, request: true }).strip();
const MoveOwnerHint = MoveSchema.pick({ owner: true }).strip();
const AttemptHint = JournalEntrySchema.pick({ attemptId: true }).strip();

const SourceHint = JournalEntrySchema.pick({ projectPath: true }).strip();
const FolderDestination = JournalEntrySchema.pick({
  cloudProjectId: true,
  projectUrl: true,
})
  .extend({ project: z.object({ kind: z.literal('folder') }) })
  .strip();

const StoredJournalSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.unknown()),
  clearing: z.array(z.string()).default([]),
  accepted: z.record(z.string(), z.unknown()).default({}),
  moves: z.record(z.string(), z.unknown()).default({}),
  resumes: z.record(z.string(), z.unknown()).default({}),
});
type StoredJournal = z.infer<typeof StoredJournalSchema>;

const AcceptedBrainSchema = z.string().min(1).optional();
const StoredEntrySchema = z.discriminatedUnion('state', [JournalEntrySchema, PendingCreateSchema]);
type PendingCreate = z.infer<typeof PendingCreateSchema> & { cloudProjectId?: string };
export type Move = z.infer<typeof MoveSchema>;
export type MoveResume = z.infer<typeof ResumeSchema>;
export type ConversionJournalEntry = z.infer<typeof JournalEntrySchema> & {
  move?: Move;
  resume?: MoveResume;
};
type Entry = PendingCreate | ConversionJournalEntry;

export function sourceBrainId(move: Pick<Move, 'owner'>): string {
  return 'request' in move.owner ? move.owner.request.localBrainId : move.owner.localBrainId;
}

type CreationScope = Pick<
  PendingCreate['request'],
  'userId' | 'localBrainId' | 'projectPath' | 'origin' | 'description'
>;

interface MoveSource {
  readonly brainId: string;
  readonly projectPath: string;
}

function matchesSource(entry: ConversionJournalEntry, source: MoveSource): boolean {
  return entry.move
    ? entry.move.local !== 'released' && sourceBrainId(entry.move) === source.brainId
    : entry.projectPath === source.projectPath;
}

export interface ConversionJournalStore {
  readonly read: () => string | null;
  readonly write: (contents: string) => void;
}

export interface ConversionJournal {
  list(source?: MoveSource): readonly ConversionJournalEntry[];
  get(attemptId: string): ConversionJournalEntry | undefined;
  pendingCreates(scope?: CreationScope): readonly PendingCreate[];
  requestRelease(
    brainUrl: string,
    at: number,
  ): {
    readonly matches: readonly ConversionJournalEntry[];
    readonly damaged: boolean;
  };
  beginCreate(entry: PendingCreate): PendingCreate;
  accepted(attemptId: string, cloudProjectId: string): void;
  upsert(entry: ConversionJournalEntry): void;
  remove(attemptId: string): void;
}

interface UnreadableJournal {
  readonly entries: unknown[];
  readonly clearing: string[];
  readonly accepted: Readonly<Record<string, unknown>>;
  readonly moves: Readonly<Record<string, unknown>>;
  readonly resumes: Readonly<Record<string, unknown>>;
}

function readEntry(candidate: unknown, stored: StoredJournal): Entry | null {
  const entry = StoredEntrySchema.safeParse(candidate);
  if (!entry.success) return null;
  const { attemptId } = entry.data;
  if (entry.data.state === 'creating') {
    const accepted = AcceptedBrainSchema.safeParse(stored.accepted[attemptId]);
    if (!accepted.success) return null;
    return { ...entry.data, ...(accepted.data && { cloudProjectId: accepted.data }) };
  }
  const move = MoveSchema.optional().safeParse(stored.moves[attemptId]);
  if (!move.success) return null;
  const clearing = stored.clearing.includes(attemptId);
  const resume = ResumeSchema.safeParse(stored.resumes[attemptId]);
  return {
    ...entry.data,
    state: clearing ? 'clearing' : entry.data.state,
    projectUrl: currentCloudBrainUrl(entry.data.projectUrl),
    ...(move.data && { move: move.data }),
    ...(resume.success && { resume: resume.data }),
  };
}

export function createConversionJournal(store: ConversionJournalStore): ConversionJournal {
  function load(): { entries: Entry[]; unreadable: UnreadableJournal } {
    let stored: StoredJournal;
    try {
      const raw = store.read();
      if (raw === null)
        return {
          entries: [],
          unreadable: { entries: [], clearing: [], accepted: {}, moves: {}, resumes: {} },
        };
      stored = StoredJournalSchema.parse(JSON.parse(raw));
    } catch (cause) {
      throw new ConvertProblemError('journal-unreadable', 'Cannot read the conversion journal.', {
        cause,
      });
    }
    const entries: Entry[] = [];
    const unreadable: unknown[] = [];
    for (const candidate of stored.entries) {
      const entry = readEntry(candidate, stored);
      if (entry) entries.push(entry);
      else unreadable.push(candidate);
    }
    const readable = new Set(entries.map(({ attemptId }) => attemptId));
    const others = (metadata: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(metadata).filter(([id]) => !readable.has(id)));
    return {
      entries,
      unreadable: {
        entries: unreadable,
        clearing: stored.clearing.filter((id) => !readable.has(id)),
        accepted: others(stored.accepted),
        moves: others(stored.moves),
        resumes: others(stored.resumes),
      },
    };
  }

  function save({ entries: records, unreadable }: ReturnType<typeof load>): void {
    const clearing = [...unreadable.clearing];
    const moves = { ...unreadable.moves };
    const resumes = { ...unreadable.resumes };
    const accepted = { ...unreadable.accepted };
    const entries = records.map((record) => {
      if (record.state === 'creating') {
        const { cloudProjectId, ...entry } = record;
        if (cloudProjectId !== undefined) accepted[entry.attemptId] = cloudProjectId;
        return entry;
      }
      const { move, resume, ...entry } = record;
      if (move) moves[entry.attemptId] = move;
      if (resume) resumes[entry.attemptId] = resume;
      if (entry.state !== 'clearing') return entry;
      clearing.push(entry.attemptId);
      return { ...entry, state: 'sealed' };
    });
    store.write(
      `${JSON.stringify({ version: 1, entries: [...entries, ...unreadable.entries], clearing, accepted, moves, ...(Object.keys(resumes).length > 0 && { resumes }) }, null, 2)}\n`,
    );
  }

  function byId(data: ReturnType<typeof load>, attemptId: string) {
    if (
      data.unreadable.entries.some(
        (raw) => AttemptHint.safeParse(raw).data?.attemptId === attemptId,
      )
    )
      throw new ConvertProblemError('journal-unreadable', 'Cannot verify the saved move.');
    return data.entries.find((entry) => entry.attemptId === attemptId);
  }

  function creations(
    data: ReturnType<typeof load>,
    matches?: (request: PendingCreate['request']) => boolean,
  ) {
    if (matches) {
      for (const raw of data.unreadable.entries) {
        const hint = CreationHint.safeParse(raw).data;
        if (hint && matches(hint.request))
          throw new ConvertProblemError('journal-unreadable', 'Cannot verify the saved creation.');
      }
    }
    return data.entries.filter(
      (entry): entry is PendingCreate =>
        entry.state === 'creating' && (!matches || matches(entry.request)),
    );
  }

  return {
    list(source) {
      const { entries, unreadable } = load();
      if (source) {
        for (const raw of unreadable.entries) {
          const id = AttemptHint.safeParse(raw).data?.attemptId;
          const move = id && MoveOwnerHint.safeParse(unreadable.moves[id]).data;
          if (
            move
              ? sourceBrainId(move) === source.brainId
              : SourceHint.safeParse(raw).data?.projectPath === source.projectPath
          )
            throw new ConvertProblemError('journal-unreadable', 'Cannot verify the saved move.');
        }
      }
      return entries.filter(
        (entry): entry is ConversionJournalEntry =>
          entry.state !== 'creating' && (!source || matchesSource(entry, source)),
      );
    },
    get(attemptId) {
      const entry = byId(load(), attemptId);
      return entry?.state === 'creating' ? undefined : entry;
    },
    pendingCreates(scope) {
      return creations(
        load(),
        scope &&
          ((request) =>
            request.userId === scope.userId &&
            request.localBrainId === scope.localBrainId &&
            request.projectPath === scope.projectPath &&
            request.origin === scope.origin &&
            request.description === scope.description),
      );
    },
    requestRelease(brainUrl, at) {
      const data = load();
      const address = parseCloudBrainUrl(brainUrl);
      const matches: ConversionJournalEntry[] = [];
      let damaged = false;
      const targets = (entry: Pick<ConversionJournalEntry, 'projectUrl' | 'cloudProjectId'>) =>
        currentCloudBrainUrl(entry.projectUrl) === address?.projectUrl &&
        entry.cloudProjectId === address.projectId;
      for (const entry of data.entries) {
        if (entry.state === 'creating' || entry.project.kind !== 'folder' || !targets(entry))
          continue;
        entry.state = 'clearing';
        entry.at = at;
        matches.push(entry);
      }
      for (const raw of data.unreadable.entries) {
        const destination = FolderDestination.safeParse(raw).data;
        if (!destination || !targets(destination)) continue;
        const id = AttemptHint.safeParse(raw).data?.attemptId;
        damaged = true;
        if (id && !data.unreadable.clearing.includes(id)) data.unreadable.clearing.push(id);
      }
      if (damaged || matches.length > 0) save(data);
      return { matches, damaged };
    },
    beginCreate(entry) {
      const data = load();
      const [pending] = creations(data, (request) => sameDestination(request, entry.request));
      const creation = pending === undefined ? entry : { ...pending, attemptId: entry.attemptId };
      data.entries = data.entries.filter((existing) => existing !== pending);
      data.entries.push(creation);
      save(data);
      return creation;
    },
    accepted(attemptId, cloudProjectId) {
      const data = load();
      const pending = byId(data, attemptId);
      if (
        pending?.state !== 'creating' ||
        (pending.cloudProjectId !== undefined && pending.cloudProjectId !== cloudProjectId)
      )
        throw new ConvertProblemError(
          'create-unconfirmed',
          'Cloud creation returned a different brain.',
        );
      pending.cloudProjectId = cloudProjectId;
      save(data);
    },
    upsert(entry) {
      const data = load();
      const current = byId(data, entry.attemptId);
      if (current?.state === 'clearing' && entry.state !== 'clearing')
        throw new ConvertStoppedError('The folder is being restored.');
      data.entries = data.entries.filter((existing) => existing !== current);
      data.entries.push(entry);
      save(data);
    },
    remove(attemptId) {
      const data = load();
      const entries = data.entries.filter((entry) => entry.attemptId !== attemptId);
      if (entries.length !== data.entries.length) save({ ...data, entries });
    },
  };
}
