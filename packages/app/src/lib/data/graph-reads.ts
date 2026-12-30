import type { OrphanMode } from '@inkeep/openknowledge-core/constants/graph';
import { queryOptions, skipToken } from '@tanstack/react-query';
import { silenceMeansOffline } from '@/lib/cloud-network-error';
import {
  countBacklinks,
  listBacklinks,
  listForwardLinks,
  listHubs,
  listOrphans,
  readLinkGraph,
} from '@/lib/link-graph-client';
import { type BrainReadScope, brainReadKey } from './brain-read-scope';
import { channelReadPolicy, readFailedAgain, refetchOnReturnUnlessRefused } from './query-client';

function linkReadPolicy(...policy: Parameters<typeof channelReadPolicy>) {
  return {
    ...channelReadPolicy(...policy),
    refetchOnWindowFocus: refetchOnReturnUnlessRefused,
    refetchInterval: readFailedAgain,
  };
}

export function backlinksReadOptions(scope: BrainReadScope, path: string) {
  return queryOptions({
    ...linkReadPolicy(['files', 'backlinks', 'local-targets'], { diagnostic: 'backlinks' }),
    queryKey: brainReadKey(scope, ['brains', 'links', 'backlinks', 'list'], {
      brainId: scope.brainId,
      path,
    }),
    queryFn: ({ signal }) => listBacklinks(path, signal).catch(silenceMeansOffline),
  });
}

export function backlinkCountReadOptions(scope: BrainReadScope, path: string | null) {
  return queryOptions({
    ...linkReadPolicy(['files', 'backlinks', 'local-targets'], { diagnostic: 'backlink-count' }),
    queryKey: brainReadKey(scope, ['brains', 'links', 'backlinkCounts', 'get'], {
      brainId: scope.brainId,
      path,
    }),
    queryFn:
      path === null
        ? skipToken
        : async ({ signal }) => (await countBacklinks([path], signal)).get(path) ?? null,
  });
}

export function forwardLinksReadOptions(scope: BrainReadScope, path: string) {
  return queryOptions({
    ...linkReadPolicy(['files', 'backlinks', 'local-targets'], { diagnostic: 'forward-links' }),
    queryKey: brainReadKey(scope, ['brains', 'links', 'forward', 'list'], {
      brainId: scope.brainId,
      path,
    }),
    queryFn: ({ signal }) => listForwardLinks(path, signal).catch(silenceMeansOffline),
  });
}

export function orphansReadOptions(scope: BrainReadScope, mode: OrphanMode) {
  return queryOptions({
    ...linkReadPolicy(['files', 'graph'], { diagnostic: 'orphans' }),
    queryKey: brainReadKey(scope, ['brains', 'links', 'orphans', 'list'], {
      brainId: scope.brainId,
      mode,
    }),
    queryFn: ({ signal }) => listOrphans(mode, signal).catch(silenceMeansOffline),
  });
}

export function hubsReadOptions(scope: BrainReadScope, limit: number) {
  return queryOptions({
    ...linkReadPolicy(['files', 'graph'], { diagnostic: 'hubs' }),
    queryKey: brainReadKey(scope, ['brains', 'links', 'hubs', 'list'], {
      brainId: scope.brainId,
      limit,
    }),
    queryFn: ({ signal }) => listHubs(limit, signal).catch(silenceMeansOffline),
  });
}

export interface GraphFocus {
  readonly path: string;
  readonly degrees: number;
}

export function linkGraphReadOptions(scope: BrainReadScope, focus: GraphFocus | null) {
  return queryOptions({
    ...linkReadPolicy(['graph', 'files'], { diagnostic: 'link-graph' }),
    queryKey: brainReadKey(scope, ['brains', 'links', 'graph', 'get'], {
      brainId: scope.brainId,
      ...focus,
    }),
    queryFn: ({ signal }) => readLinkGraph(focus, signal).catch(silenceMeansOffline),
  });
}
