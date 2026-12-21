import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const BrainSummarySchema = z.object({
  version: z.literal(1),
  brainId: z.string(),
  name: z.string(),
  rootPath: z.string(),
  rootIdentity: z.object({
    device: z.string(),
    inode: z.string(),
    volumeUuid: z.string().nullable(),
    birthNs: z.string().nullable(),
  }),
  state: z.enum(['preparing', 'active', 'paused']),
  lastOpenedAtIso: z.iso.datetime().nullable(),
});

export type BrainSummary = z.infer<typeof BrainSummarySchema>;

export function brainSummaryPath(brainDirectory: string): string {
  return join(brainDirectory, 'summary.json');
}

function readSummaryFile(brainDirectory: string): unknown {
  let stored: unknown;
  try {
    stored = JSON.parse(readFileSync(brainSummaryPath(brainDirectory), 'utf8'));
  } catch {
    return null;
  }
  return stored;
}

const DisplaySummarySchema = BrainSummarySchema.pick({ version: true, brainId: true }).extend({
  name: z.string().catch(''),
  rootPath: z.string().catch(''),
  lastOpenedAtIso: z.iso.datetime().nullable().catch(null),
});

export function readBrainSummary(
  brainDirectory: string,
  purpose: 'display',
): z.output<typeof DisplaySummarySchema> | null;
export function readBrainSummary(brainDirectory: string): BrainSummary | null;
export function readBrainSummary(brainDirectory: string, purpose?: 'display') {
  const parsed = (purpose === 'display' ? DisplaySummarySchema : BrainSummarySchema).safeParse(
    readSummaryFile(brainDirectory),
  );
  return parsed.success ? parsed.data : null;
}
