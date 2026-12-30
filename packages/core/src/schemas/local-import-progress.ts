import { z } from 'zod';
import { UNOPENABLE_CAUSES } from './local-brain-deletion.ts';

export const LOCAL_IMPORT_PROGRESS_FILE = 'import-progress.json';

export const LOCAL_IMPORT_PROGRESS_STALE_MS = 60_000;

export const LocalImportProgressSchema = z.object({
  phase: z.enum(['scanning', 'importing', 'verifying', 'activating']),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

export type LocalImportProgress = Readonly<z.infer<typeof LocalImportProgressSchema>>;

export const LocalImportProgressRecordSchema = z.strictObject({
  formatVersion: z.literal(1),
  pid: z.number().int().positive(),
  ...LocalImportProgressSchema.shape,
  startedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export type LocalImportProgressRecord = z.infer<typeof LocalImportProgressRecordSchema>;

export function parseLocalImportProgress(raw: string): LocalImportProgressRecord | null {
  try {
    const parsed = LocalImportProgressRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function isLocalImportProgressFresh(
  record: LocalImportProgressRecord,
  now: number,
  staleMs = LOCAL_IMPORT_PROGRESS_STALE_MS,
): boolean {
  return now - record.updatedAt <= staleMs;
}

export const START_ERROR_MARKER = 'OK_START_ERROR ';

export const LOCAL_BRAIN_OPEN_ERROR_CODES = {
  converted: 'brain-converted',
  databaseMissing: 'brain-database-missing',
  folderCopy: 'brain-folder-copy',
  importCheckFailed: 'import-check-failed',
  newerRelease: 'folder-newer-release',
  openElsewhere: 'brain-open-elsewhere',
} as const;

const BRAIN_OPEN_REFUSAL_CODES = [
  'brain-from-earlier-version',
  'converged-brain-unreadable',
  'brain-database-damaged',
  'brain-rebuild-deferred',
  'folder-sync-paused',
  'unsafe-brain-metadata',
  'unreadable-brain-metadata',
  'unsupported-project-filesystem',
] as const;

export type BrainOpenRefusalCode = (typeof BRAIN_OPEN_REFUSAL_CODES)[number];

export function isBrainOpenRefusalCode(code: unknown): code is BrainOpenRefusalCode {
  return BRAIN_OPEN_REFUSAL_CODES.some((refusal) => refusal === code);
}

export function isBrainOpenRefusedError(
  error: unknown,
): error is Error & { readonly code: BrainOpenRefusalCode } {
  return error instanceof Error && 'code' in error && isBrainOpenRefusalCode(error.code);
}

export const conversionNoticeFields = {
  state: z.enum(['converting', 'converted']),
  projectUrl: z.string().min(1),
};

export type CloudConversionNotice = z.infer<z.ZodObject<typeof conversionNoticeFields>>;

export function cloudMoveMessage(subject: string, conversion: CloudConversionNotice): string {
  return conversion.state === 'converted'
    ? `${subject} moved to OpenKnowledge Cloud: ${conversion.projectUrl}`
    : `${subject} is moving to OpenKnowledge Cloud (${conversion.projectUrl}); it is unavailable until the move finishes.`;
}

export function cloudMoveRefusalLines(conversion: CloudConversionNotice): string[] {
  return conversion.state === 'converted'
    ? [
        'This brain moved to OpenKnowledge Cloud, so it no longer starts as a local brain.',
        `Open it in the cloud: ${conversion.projectUrl}`,
      ]
    : [
        'This brain is being moved to OpenKnowledge Cloud, so it cannot start as a local brain right now.',
        `Cloud brain: ${conversion.projectUrl}`,
        'Wait for the move to finish in the OpenKnowledge app, or stop the move there.',
      ];
}

const LockFileRefusalSchema = z.object({
  reason: z.enum(['foreign-owner', 'read-error', 'remove-error', 'busy']),
  lockPath: z.string().min(1),
});

export const ServerLockRefusalSchema = z.discriminatedUnion('reason', [
  LockFileRefusalSchema,
  z.object({
    reason: z.literal('directory-obstruction'),
    lockPath: z.string().min(1),
    directory: z.string().min(1),
  }),
]);

export type ServerLockRefusal = z.infer<typeof ServerLockRefusalSchema>;

const recordRefusal = z.enum(['unfinished', 'unbound', 'unreadable']).optional();

export const openRefusalDetails = [
  {
    recordRefusal,
    lockRefusal: ServerLockRefusalSchema.optional(),
    unopenableCause: z.never().optional(),
  },
  { recordRefusal, lockRefusal: z.never().optional(), unopenableCause: z.enum(UNOPENABLE_CAUSES) },
] as const;

const StartErrorMarkerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('project-database-missing'),
    databasePath: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('project-open-refused'),
    message: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('project-folder-copy'),
    message: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('project-open-elsewhere'),
    message: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('project-converted'),
    conversion: z.strictObject(conversionNoticeFields),
  }),
]);

const START_HOLDER_FOLDER_MARKER = 'OK_START_HOLDER_FOLDER ';
const StartHolderFolderSchema = z.object({ holderFolder: z.string().min(1) });
const START_LOCK_REFUSAL_MARKER = 'OK_START_LOCK_REFUSAL ';
const START_UNOPENABLE_CAUSE_MARKER = 'OK_START_UNOPENABLE_CAUSE ';

const StartLockRefusalSchema = LockFileRefusalSchema.extend({ code: z.string().optional() });
export type StartLockRefusal = z.infer<typeof StartLockRefusalSchema>;
const StartUnopenableCauseSchema = z.object({ cause: z.enum(UNOPENABLE_CAUSES) });
type UnopenableCause = z.infer<typeof StartUnopenableCauseSchema>['cause'];

type WireStartError = z.infer<typeof StartErrorMarkerSchema>;
type OpenRefusal = Extract<WireStartError, { kind: 'project-open-refused' }>;
type OpenElsewhere = Extract<WireStartError, { kind: 'project-open-elsewhere' }>;
export type StartErrorMarker =
  | Exclude<WireStartError, OpenRefusal | OpenElsewhere>
  | (OpenElsewhere & { holderFolder?: string })
  | (OpenRefusal &
      (
        | { lockRefusal?: StartLockRefusal; unopenableCause?: never }
        | { lockRefusal?: never; unopenableCause?: UnopenableCause }
      ));

export function formatStartErrorMarker(marker: StartErrorMarker): string {
  if (marker.kind === 'project-open-elsewhere') {
    const { kind, message, holderFolder } = marker;
    const detail = holderFolder
      ? `${START_HOLDER_FOLDER_MARKER}${JSON.stringify({ holderFolder })}\n`
      : '';
    return `${detail}${START_ERROR_MARKER}${JSON.stringify({ kind, message })}\n`;
  }
  if (marker.kind === 'project-open-refused') {
    const { kind, message, lockRefusal, unopenableCause } = marker;
    const detail = lockRefusal
      ? `${START_LOCK_REFUSAL_MARKER}${JSON.stringify(lockRefusal)}\n`
      : unopenableCause
        ? `${START_UNOPENABLE_CAUSE_MARKER}${JSON.stringify({ cause: unopenableCause })}\n`
        : '';
    return `${detail}${START_ERROR_MARKER}${JSON.stringify({ kind, message })}\n`;
  }
  return `${START_ERROR_MARKER}${JSON.stringify(marker)}\n`;
}

function readDetail<T>(line: string, marker: string, schema: z.ZodType<T>): T | undefined {
  if (!line.startsWith(marker)) return undefined;
  try {
    return schema.safeParse(JSON.parse(line.slice(marker.length))).data;
  } catch {
    return undefined;
  }
}

export function isStartRecordLine(line: string): boolean {
  if (line.startsWith(START_ERROR_MARKER)) return findStartErrorMarker(line) !== null;
  return (
    readDetail(line, START_HOLDER_FOLDER_MARKER, StartHolderFolderSchema) !== undefined ||
    readDetail(line, START_LOCK_REFUSAL_MARKER, StartLockRefusalSchema) !== undefined ||
    readDetail(line, START_UNOPENABLE_CAUSE_MARKER, StartUnopenableCauseSchema) !== undefined
  );
}

export function findStartErrorMarker(output: string): StartErrorMarker | null {
  let end = output.length;
  while (end > 0) {
    const previousEnd = output.lastIndexOf('\n', end - 1);
    const line = output.slice(previousEnd + 1, end);
    end = previousEnd;
    const start = line.indexOf(START_ERROR_MARKER);
    if (start < 0) continue;
    try {
      const parsed = StartErrorMarkerSchema.safeParse(
        JSON.parse(line.slice(start + START_ERROR_MARKER.length)),
      );
      if (!parsed.success) continue;
      if (
        end > 0 &&
        (parsed.data.kind === 'project-open-refused' ||
          parsed.data.kind === 'project-open-elsewhere')
      ) {
        const previousStart = output.lastIndexOf('\n', end - 1) + 1;
        const previous = output.slice(previousStart, end);
        if (parsed.data.kind === 'project-open-elsewhere') {
          const detail = readDetail(previous, START_HOLDER_FOLDER_MARKER, StartHolderFolderSchema);
          return { ...parsed.data, ...detail };
        }
        const { kind, message } = parsed.data;
        const lockRefusal = readDetail(previous, START_LOCK_REFUSAL_MARKER, StartLockRefusalSchema);
        if (lockRefusal) return { kind, message, lockRefusal };
        const unopenable = readDetail(
          previous,
          START_UNOPENABLE_CAUSE_MARKER,
          StartUnopenableCauseSchema,
        );
        if (unopenable) return { kind, message, unopenableCause: unopenable.cause };
      }
      return parsed.data;
    } catch {}
  }
  return null;
}
