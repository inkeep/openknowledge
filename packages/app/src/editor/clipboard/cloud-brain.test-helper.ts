import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { knownRows } from '@inkeep/openknowledge-core/public-api';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { expect, onTestFinished, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { pageBrainReadScope } from '@/lib/data/brain-read-scope';
import {
  cloudBrainAnswer,
  cloudWorkspaceListAnswer,
} from '@/lib/data/clients/cloud-answers.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { shareBrainReadOptions, shareWorkspacesReadOptions } from '@/lib/share/share-reads';
import { documentIndexOf } from '../document-index';
import {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';

export const CLOUD_BRAIN_ADDRESS = 'https://cloud.example/team/guide';

export function openCloudBrain({
  pages: paths,
  files = [],
  confirmed = true,
}: {
  readonly pages: readonly string[];
  readonly files?: readonly string[];
  readonly confirmed?: boolean;
}): void {
  const server = parseCloudServer('https://cloud.example') ?? expect.unreachable();
  const brainId = parseCloudBrainId('11111111-1111-4111-8111-111111111111') ?? expect.unreachable();
  const workspaceId = 'workspace';
  vi.stubGlobal('okDesktop', { config: { cloudServer: server } });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    switchBrainScope({ brainPath: null });
  });
  enterBrain({
    brain: { host: 'cloud', account: { server, accountId: 'reader' }, workspaceId, brainId },
    name: 'Guide',
  });
  const scope = pageBrainReadScope();
  queryClient.setQueryData(
    shareBrainReadOptions(scope, { includeUsage: false }).queryKey,
    cloudBrainAnswer({ brainId, workspaceId, alias: 'guide' }),
  );
  queryClient.setQueryData(shareWorkspacesReadOptions(scope).queryKey, {
    items: knownRows(cloudWorkspaceListAnswer([{ workspaceId, alias: 'team' }]).items),
    nextCursor: null,
  });
  const pages = createTargetNamespace('document', paths);
  setPageListCache({
    pages,
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    folderPaths: createTargetNamespace(
      'folder',
      paths.map((path) => path.slice(0, path.lastIndexOf('/'))),
    ),
    assetPaths: createTargetNamespace('file', files),
    documentIndex: documentIndexOf(new Set(paths.map(storedDocumentPath)), true),
    confirmed,
  });
}
