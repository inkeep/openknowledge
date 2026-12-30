import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';

export interface ImportAttempt {
  readonly brainId: string;
  readonly made: boolean;
}

const MADE = 'made';

export function importAttemptText({ brainId, made }: ImportAttempt): string {
  return made ? `${brainId}\n${MADE}` : brainId;
}

export function parseImportAttempt(text: string): ImportAttempt | undefined {
  const [brainId = '', origin] = text.split('\n');
  return isSafePathSegment(brainId) ? { brainId, made: origin === MADE } : undefined;
}
