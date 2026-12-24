import { isUrlPathSafeVersionId } from '@inkeep/openknowledge-core';
import {
  DocumentVersionEntrySchema,
  DocumentVersionSchema,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';

const NON_HEX = 'cloud-v1_2026.08~z';

describe('a non-hex version identifier survives every relaxed seam-served layer', () => {
  test('layer 3 — the history-version route format gate accepts it', () => {
    expect(isUrlPathSafeVersionId(NON_HEX)).toBe(true);
  });

  test('layer 3b — the public version read takes it as input and returns it', () => {
    const read = listPublicApiProcedures(publicApiContract).find(
      ({ route }) => route.operationId === 'brains_documents_versions_get',
    );
    expect(
      read?.input?.safeParse({
        brainId: 'local',
        documentId: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
        version: NON_HEX,
      }).success,
    ).toBe(true);
    expect(
      DocumentVersionSchema.safeParse({
        brainId: 'brain',
        documentId: 'document',
        version: NON_HEX,
        previousVersion: null,
        startedAt: '2026-08-04T00:00:00Z',
        endedAt: '2026-08-04T00:00:00Z',
        rename: null,
        contributors: [{ createdBy: null, actor: null }],
        summaries: [],
        content: '',
      }).success,
    ).toBe(true);
    expect(
      DocumentVersionEntrySchema.safeParse({
        brainId: 'brain',
        documentId: 'document',
        version: NON_HEX,
        previousVersion: NON_HEX,
        startedAt: '2026-08-04T00:00:00Z',
        endedAt: '2026-08-04T00:00:00Z',
        rename: null,
        contributors: [{ createdBy: null, actor: null }],
        summaries: [],
      }).success,
    ).toBe(true);
  });
});
