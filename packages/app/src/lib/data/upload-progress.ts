import { queryOptions, useQueries } from '@tanstack/react-query';
import { createConcurrencyLimiter } from '@/components/command-palette-filters';
import { reservedUploadPaths } from '@/components/file-tree-pending-uploads';
import { useAssetUploadStatuses } from '@/lib/asset-upload-status';
import { connectBrainApi } from '@/lib/brain-api-support';
import { isCloudHost } from '@/lib/brain-capabilities';
import { pollWhileActive } from '@/lib/page-polling';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { toDate } from '@/lib/time';
import {
  type BrainReadScope,
  brainReadKey,
  refuseAnotherBrain,
  useBrainReadScope,
} from './brain-read-scope';
import { queryClient } from './query-client';

const IDLE_MS = 15 * 60_000;
const CHECK_AGAIN_MS = 5 * 60_000;
// precedent #project-scope-as-one-unit app-wide: one limit for the progress reads of every view. It holds no brain data.
const limitReads = createConcurrencyLimiter(4);

type StoppedUploadState = 'stalled' | 'incomplete';

interface ListedUpload {
  readonly path: string;
  readonly modified: string;
}

export function uploadProgressReadOptions(scope: BrainReadScope, { path, modified }: ListedUpload) {
  const listedAt = toDate(modified)?.getTime() ?? 0;
  const initial = { stopped: null, checkAt: listedAt + IDLE_MS };
  return queryOptions<{ stopped: StoppedUploadState | null; checkAt: number | null }>({
    queryKey: brainReadKey(scope, ['brains', 'assets', 'lookup'], {
      brainId: scope.brainId,
      path,
      modified,
    }),
    initialData: initial,
    initialDataUpdatedAt: listedAt,
    staleTime: ({ state }) => (state.dataUpdateCount === 0 ? IDLE_MS : CHECK_AGAIN_MS),
    gcTime: 0,
    meta: { diagnostic: 'upload-progress' },
    queryFn: ({ signal }) =>
      limitReads(signal, async () => {
        refuseAnotherBrain(scope);
        const { api, brainId } = await connectBrainApi('full', { scope: takeBrainRequestScope() });
        const asset = await api.brains.assets.lookup({ brainId, path }, { signal });
        const progress = toDate(asset.updatedAt);
        if (asset.status !== 'uploading' || progress === null)
          return { stopped: asset.status === 'incomplete' ? 'incomplete' : null, checkAt: null };
        const checkAt = progress.getTime() + IDLE_MS;
        return { stopped: checkAt <= Date.now() ? 'stalled' : null, checkAt };
      }),
    refetchInterval: pollWhileActive(({ state }) => {
      const { stopped, checkAt } = state.data ?? initial;
      if (checkAt === null || state.fetchStatus !== 'idle') return false;
      if (stopped !== null || state.status === 'error') return CHECK_AGAIN_MS;
      return Math.max(1, checkAt - Date.now());
    }),
  });
}

export function useStoppedUploads(
  uploads: readonly ListedUpload[],
): ReadonlyMap<string, StoppedUploadState> {
  const scope = useBrainReadScope();
  const statuses = useAssetUploadStatuses(uploads.length > 0);
  const reserved = reservedUploadPaths(statuses);
  const remote = uploads.filter(({ path }) => !reserved.has(path));
  const reads = useQueries(
    {
      queries: isCloudHost()
        ? remote.map((upload) => uploadProgressReadOptions(scope, upload))
        : [],
    },
    queryClient,
  );
  return new Map(
    remote.flatMap(({ path }, index) => {
      const stopped = reads[index]?.data.stopped;
      return stopped ? [[path, stopped] as const] : [];
    }),
  );
}
