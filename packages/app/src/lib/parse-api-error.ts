import type { ProblemType } from '@inkeep/openknowledge-core/schemas/api';
import type { Refusal } from './brain-call-failure';

const BRAIN_OPEN_FAILED = 'urn:openknowledge:error:brain-open-failed' satisfies ProblemType;

interface RfcProblemBody {
  type?: unknown;
  committed?: unknown;
  strandedDocs?: unknown;
  assetPath?: unknown;
}

export function isFailedOpenRefusal(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false;
  return (body as RfcProblemBody).type === BRAIN_OPEN_FAILED;
}

export function refusedBeforeApplying({ type, data }: Refusal): boolean {
  return data.committed === false || type === 'brain-open-failed';
}

export function appliedBeforeFailing(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false;
  return (body as RfcProblemBody).committed === true;
}

export interface StrandedAssetReferences {
  readonly assetPath: string;
  readonly docs: readonly string[];
}

export function parseStrandedDocs(body: unknown): StrandedAssetReferences | null {
  if (body === null || typeof body !== 'object') return null;
  const { strandedDocs, assetPath } = body as RfcProblemBody;
  if (!Array.isArray(strandedDocs) || typeof assetPath !== 'string' || assetPath === '')
    return null;
  const docs = strandedDocs.filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  );
  return docs.length === 0 ? null : { assetPath, docs };
}
