import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import { WORKSPACE_KINDS } from '@inkeep/openknowledge-core/public-api-values';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import { z } from 'zod';

const PendingFolderBrainSchema = z.looseObject({
  folder: z.string(),
  origin: z.string(),
  workspaceId: z.string(),
  workspaceAlias: z.string(),
  workspaceKind: z.enum(WORKSPACE_KINDS).nullable().optional(),
  name: z.string(),
  alias: z.string(),
  idempotencyKey: z.string(),
  brainId: z.string().nullable(),
});

export type PendingFolderBrain = z.infer<typeof PendingFolderBrainSchema>;

const FolderApprovalSchema = z.object({
  accountId: z.string().min(1),
  workspaceAlias: z.string(),
  workspaceKind: z.enum(WORKSPACE_KINDS).nullable(),
  name: z.string(),
  alias: z.string().optional(),
  freeAlias: z.string().optional(),
  idempotencyKey: z.string(),
  replacesKey: z.string().optional(),
  brainId: z.string().nullable(),
});

export type FolderApproval = z.infer<typeof FolderApprovalSchema>;

const FolderUploadQuestionSchema = z.looseObject({
  id: z.string(),
  workspaceId: z.string(),
  approval: FolderApprovalSchema.optional(),
});

const NamedFolderBrainSchema = z.looseObject({
  brainId: z.string(),
  workspaceId: z.string(),
  workspaceAlias: z.string(),
  name: z.string(),
  alias: z.string(),
});

const FolderUploadDestinationSchema = z.looseObject({
  folder: z.string(),
  origin: z.string(),
  workspaceId: z.string().nullable(),
  nameRequired: z.boolean(),
  asked: z.string(),
  question: FolderUploadQuestionSchema.optional(),
  namedBrains: z.array(NamedFolderBrainSchema).optional(),
});

export type FolderUploadDestination = z.infer<typeof FolderUploadDestinationSchema>;

const PendingFileSchema = z.object({
  version: z.literal(1),
  records: z.record(z.string(), z.unknown()),
  destinations: z.record(z.string(), z.unknown()).optional(),
});

type PendingFile = {
  readonly records: Record<string, unknown>;
  readonly destinations: Record<string, unknown>;
};

export interface PendingFolderBrains {
  get(folder: string): PendingFolderBrain | null;
  put(record: PendingFolderBrain): void;
  drop(folder: string): void;
  linked(folder: string, brainUrl: string): void;
  destination(folder: string): FolderUploadDestination | null;
  setDestination(destination: FolderUploadDestination): void;
}

export function pendingFolderBrainsPath(dataDir: string): string {
  return join(dataDir, 'pending-folder-brains.json');
}

export function pendingFolderBrains(dataDir: string): PendingFolderBrains {
  const path = pendingFolderBrainsPath(dataDir);
  const empty: PendingFile = { records: {}, destinations: {} };
  const read = (): PendingFile => {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return empty;
    }
    const parsed = PendingFileSchema.safeParse(raw);
    return parsed.success
      ? { records: parsed.data.records, destinations: parsed.data.destinations ?? {} }
      : empty;
  };
  const write = (file: PendingFile) => {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(
      path,
      `${JSON.stringify({ version: 1, records: file.records, destinations: file.destinations }, null, 2)}\n`,
      { mode: 0o600 },
    );
  };
  return {
    get: (folder) => {
      const parsed = PendingFolderBrainSchema.safeParse(read().records[folder]);
      return parsed.success ? parsed.data : null;
    },
    put: (record) => {
      const file = read();
      write({ ...file, records: { ...file.records, [record.folder]: record } });
    },
    drop: (folder) => {
      const file = read();
      const { [folder]: dropped, ...records } = file.records;
      const record = PendingFolderBrainSchema.safeParse(dropped);
      const entry = FolderUploadDestinationSchema.safeParse(file.destinations[folder]);
      if (
        record.success &&
        entry.success &&
        entry.data.question?.approval?.idempotencyKey === record.data.idempotencyKey
      ) {
        delete entry.data.question.approval;
        file.destinations[folder] = entry.data;
      }
      write({ ...file, records });
    },
    linked: (folder, brainUrl) => {
      const { records, destinations } = read();
      const brain = parseCloudBrainUrl(brainUrl);
      const finished = new Set([folder]);
      if (brain !== null) {
        for (const [path, raw] of Object.entries(records)) {
          const record = PendingFolderBrainSchema.safeParse(raw);
          if (
            record.success &&
            record.data.origin === brain.origin &&
            record.data.brainId === brain.projectId
          )
            finished.add(path);
        }
      }
      let changed = false;
      for (const path of finished) {
        if (PendingFolderBrainSchema.safeParse(records[path]).success) {
          delete records[path];
          changed = true;
        }
        const entry = FolderUploadDestinationSchema.safeParse(destinations[path]);
        if (!entry.success || (!entry.data.question && !entry.data.nameRequired)) continue;
        changed = true;
        destinations[path] = {
          ...entry.data,
          workspaceId: entry.data.question?.workspaceId ?? entry.data.workspaceId,
          nameRequired: false,
          asked: randomUUID(),
          question: undefined,
        };
      }
      if (changed) write({ records, destinations });
    },
    destination: (folder) => {
      const parsed = FolderUploadDestinationSchema.safeParse(read().destinations[folder]);
      return parsed.success ? parsed.data : null;
    },
    setDestination: (destination) => {
      const file = read();
      write({
        ...file,
        destinations: { ...file.destinations, [destination.folder]: destination },
      });
    },
  };
}
