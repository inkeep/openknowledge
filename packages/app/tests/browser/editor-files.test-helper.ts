import { beforeEach, vi } from 'vitest';
import { latestDocumentListRequest } from '@/lib/document-list-requests';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import { filePageAnswer } from '@/test-utils/file-items.test-helper';
import { stubApiRoutes } from '../foundation/api-routes.test-helper';

export function withEmptyFileList() {
  beforeEach(({ onTestFinished }) => {
    const previous = latestDocumentListRequest();
    stubApiRoutes({
      '/v1/brains/local/files': () => filePageAnswer([]),
      '/v1/brains/local/tags': () => Response.json({ items: [], nextCursor: null }),
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    onTestFinished(async () => {
      if (latestDocumentListRequest() !== previous) await fetchDocumentListShared();
    });
  });
}
