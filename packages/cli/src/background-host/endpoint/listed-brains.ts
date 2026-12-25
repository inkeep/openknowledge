import { basename } from 'node:path';
import type {
  LocalBrainUnavailableReason,
  LocalListedBrain,
} from '@inkeep/openknowledge-core/local-api';
import { epochMillisToIso } from '@inkeep/openknowledge-core/public-api';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import type { FirstImportStatus } from '../../brain-checks/first-import.ts';
import type { CheckedBrain } from '../../brain-checks/questions.ts';

type CheckedAvailability =
  | Exclude<LocalListedBrain['availability'], { kind: 'unavailable' | 'unknown' }>
  | { kind: 'unavailable'; reason: LocalBrainUnavailableReason };

type DiscoveryReason = Extract<LocalBrainEntry, { readonly kind: 'unavailable' }>['reason'];

const unavailable = (reason: LocalBrainUnavailableReason): CheckedAvailability => ({
  kind: 'unavailable',
  reason,
});

const AVAILABILITY_BY_REASON: Readonly<Record<DiscoveryReason, CheckedAvailability | null>> = {
  converted: null,
  'unknown-layout': null,
  'import-incomplete': { kind: 'setup_incomplete' },
  'not-yet-named': { kind: 'available' },
  'folder-missing': unavailable('folder-missing'),
  'folder-changed': unavailable('folder-missing'),
  'folder-unreadable': { kind: 'unchecked' },
  'marker-unreadable': { kind: 'unchecked' },
  'database-busy': { kind: 'unchecked' },
  'not-answered': { kind: 'unchecked' },
  'folder-newer-release': unavailable('newer-version'),
  'newer-schema': unavailable('newer-version'),
  'corrupt-database': unavailable('damaged'),
  'binding-refused': { kind: 'unchecked' },
  'record-unreadable': { kind: 'unchecked' },
  'unreadable-database': { kind: 'unchecked' },
  'legacy-database-only': null,
};

const AVAILABILITY_BY_FIRST_IMPORT: Readonly<Record<FirstImportStatus, CheckedAvailability>> = {
  running: { kind: 'setting_up' },
  'not-running': { kind: 'setup_incomplete' },
  unreadable: { kind: 'setup_incomplete' },
};

const firstImportAvailability = (status: FirstImportStatus | undefined): CheckedAvailability =>
  AVAILABILITY_BY_FIRST_IMPORT[status ?? 'unreadable'];

export function classifyCheckedBrain({ entry, firstImport }: CheckedBrain) {
  const folder =
    entry.contentRoot ?? (entry.kind === 'unavailable' ? entry.displayFolder : undefined) ?? null;
  const availability: CheckedAvailability | null =
    entry.kind === 'imported'
      ? entry.opening
        ? firstImportAvailability(firstImport)
        : { kind: 'available' }
      : entry.reason === 'import-incomplete' && folder !== null
        ? firstImportAvailability(firstImport)
        : AVAILABILITY_BY_REASON[entry.reason];
  if (availability === null || entry.projectId === undefined) return null;
  return {
    id: entry.projectId,
    name: entry.name ?? (folder === null ? (entry.alias ?? entry.projectId) : basename(folder)),
    folder,
    availability,
  };
}

export function countByAvailability(
  brains: readonly LocalListedBrain[],
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const { availability } of brains) {
    const state = availability.kind === 'unavailable' ? availability.reason : availability.kind;
    counts[state] = (counts[state] ?? 0) + 1;
  }
  return counts;
}

export function listedBrains(checked: readonly CheckedBrain[]): LocalListedBrain[] {
  return checked.flatMap((record): LocalListedBrain[] => {
    const brain = classifyCheckedBrain(record);
    if (brain === null) return [];
    const { entry } = record;
    return [
      {
        ...brain,
        description: entry.description ?? '',
        lastOpenedAt:
          entry.lastOpenedAt === undefined ? null : epochMillisToIso(entry.lastOpenedAt),
        createdAt: entry.createdAt === undefined ? null : epochMillisToIso(entry.createdAt),
      },
    ];
  });
}
