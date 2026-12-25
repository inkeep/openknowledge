import type { PublicApiOutputs, Warning } from '@inkeep/openknowledge-core/public-api';
import { replyWarnings } from '@inkeep/openknowledge-core/public-api';
import type { SiteBuildErrorCode } from '@inkeep/openknowledge-core/public-api-values';

type SitePage = PublicApiOutputs['brains']['site']['pages']['get'];
type SitePageList = PublicApiOutputs['brains']['site']['pages']['list'];
type SiteSnapshot = PublicApiOutputs['brains']['site']['snapshots']['get'];

export type SiteRequest = 'read-page' | 'publish' | 'read-build' | 'unpublish';

type BuildEnd =
  | { readonly status: 'ready'; readonly warnings?: readonly Warning[] }
  | { readonly status: 'failed'; readonly errorCode: SiteBuildErrorCode };

interface SiteDocument {
  readonly id: string;
  readonly title: string;
  readonly source: () => string;
}

interface Build {
  readonly document: SiteDocument;
  readonly sourceHash: string;
  snapshot: SiteSnapshot;
}

type NextAnswer =
  | { readonly kind: 'refused'; readonly refusal: Response }
  | { readonly kind: 'slow'; readonly released: Promise<void> }
  | { readonly kind: 'late'; readonly released: Promise<void>; readonly lost?: Response };

export interface SiteRoutes {
  readonly answer: (request: Request) => Promise<Response | null>;
  readonly asked: (kind: SiteRequest) => number;
  readonly refuseNext: (kind: SiteRequest, refusal: Response) => void;
  readonly answerNextSlowly: (kind: SiteRequest) => () => void;
  readonly deliverNextLate: (kind: SiteRequest, lost?: Response) => () => void;
  readonly buildAtOnce: (end: BuildEnd) => void;
  readonly startBuild: (documentId: string) => Promise<void>;
  readonly finishBuild: (documentId: string, end: BuildEnd) => void;
  readonly publishNow: (documentId: string) => Promise<void>;
  readonly unpublishNow: (documentId: string) => void;
  readonly addressOf: (documentId: string) => string;
}

const PUBLISHER = { id: 'user-alex', name: 'Alex', image: null, email: 'alex@example.test' };

function now(): string {
  return new Date().toISOString();
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function siteRoutes(brainId: string, documents: readonly SiteDocument[]): SiteRoutes {
  const pages = new Map<string, SitePage>();
  const builds = new Map<string, Build>();
  const counts: Record<SiteRequest, number> = {
    'read-page': 0,
    publish: 0,
    'read-build': 0,
    unpublish: 0,
  };
  const next = new Map<SiteRequest, NextAnswer>();
  let atOnce: BuildEnd | null = null;

  const pageOf = (documentId: string): SitePage => {
    const page = pages.get(documentId);
    if (page === undefined) throw new Error(`${documentId} has no page on the site`);
    return page;
  };
  const changePage = (documentId: string, change: Partial<SitePage>): SitePage => {
    const changed = { ...pageOf(documentId), ...change };
    pages.set(documentId, changed);
    return changed;
  };
  const retireLive = (documentId: string) => {
    const live = builds.get(pageOf(documentId).liveSnapshotId ?? '');
    if (live !== undefined) live.snapshot = { ...live.snapshot, status: 'retained', url: null };
  };

  const startBuild = async (documentId: string): Promise<Build> => {
    const document = documents.find(({ id }) => id === documentId);
    if (document === undefined) throw new Error(`the stand-in site has no document ${documentId}`);
    const sourceHash = await sha256(document.source());
    const pageId = pages.get(documentId)?.id ?? crypto.randomUUID();
    const snapshot: SiteSnapshot = {
      id: `n${builds.size + 1}`,
      siteId: 'site-handbook',
      pageId,
      status: 'queued',
      url: null,
      errorCode: null,
      startedAt: now(),
      endedAt: null,
    };
    const build: Build = { document, sourceHash, snapshot };
    builds.set(snapshot.id, build);
    const known = pages.get(documentId);
    pages.set(documentId, {
      id: pageId,
      documentId,
      documentPath: null,
      url: `https://handbook-calm-river.openknowledge.page/${pageId}`,
      liveSnapshotId: null,
      liveSourceHash: null,
      publishedAt: null,
      publishedBy: null,
      unpublishedAt: null,
      createdAt: snapshot.startedAt,
      title: '',
      ...known,
      status: 'publishing',
      lastSnapshotId: snapshot.id,
    });
    return build;
  };

  const finishBuild = (documentId: string, end: BuildEnd) => {
    const page = pageOf(documentId);
    const build = builds.get(page.lastSnapshotId ?? '');
    if (build === undefined || page.status !== 'publishing')
      throw new Error(`${documentId} has no running build`);
    if (end.status === 'failed') {
      build.snapshot = {
        ...build.snapshot,
        status: 'failed',
        errorCode: end.errorCode,
        endedAt: now(),
      };
      changePage(documentId, { status: page.liveSnapshotId === null ? 'failed' : 'published' });
      return;
    }
    retireLive(documentId);
    build.snapshot = {
      ...build.snapshot,
      status: 'ready',
      url: page.url,
      ...replyWarnings(end.warnings ?? []),
      endedAt: now(),
    };
    changePage(documentId, {
      title: build.document.title,
      status: 'published',
      liveSnapshotId: build.snapshot.id,
      liveSourceHash: build.sourceHash,
      publishedAt: now(),
      publishedBy: PUBLISHER,
    });
  };

  const unpublishNow = (documentId: string): SitePage => {
    if (pageOf(documentId).status === 'publishing')
      throw new Error(`${documentId} is unpublished while a build of it runs`);
    retireLive(documentId);
    return changePage(documentId, {
      status: 'unpublished',
      liveSnapshotId: null,
      liveSourceHash: null,
      publishedBy: null,
      unpublishedAt: now(),
    });
  };

  const site = `/v1/brains/${brainId}/site`;
  const requested = (
    method: string,
    url: URL,
  ): { kind: SiteRequest; reply: (request: Request) => Promise<Response> } | null => {
    const { pathname } = url;
    if (method === 'GET' && pathname === `${site}/pages`)
      return {
        kind: 'read-page',
        reply: async () => {
          const page = pages.get(url.searchParams.get('documentId') ?? '');
          return Response.json({
            items: page === undefined ? [] : [page],
            nextCursor: null,
          } satisfies SitePageList);
        },
      };
    if (method === 'POST' && pathname === `${site}/pages/publish`)
      return {
        kind: 'publish',
        reply: async (request) => {
          const { documentId } = (await request.json()) as { documentId: string };
          if ([...pages.values()].some(({ status }) => status === 'publishing'))
            return Response.json(
              {
                code: 'CONCURRENT_OPERATION',
                message: 'A publish of this project is in progress',
              },
              { status: 409 },
            );
          const build = await startBuild(documentId);
          const accepted = build.snapshot;
          if (atOnce !== null) finishBuild(documentId, atOnce);
          atOnce = null;
          return Response.json(accepted satisfies SiteSnapshot, { status: 201 });
        },
      };
    const snapshotId = pathname.startsWith(`${site}/snapshots/`)
      ? pathname.slice(`${site}/snapshots/`.length)
      : null;
    if (method === 'GET' && snapshotId !== null)
      return {
        kind: 'read-build',
        reply: async () => {
          const build = builds.get(snapshotId);
          if (build === undefined) throw new Error(`the stand-in site has no build ${snapshotId}`);
          return Response.json(build.snapshot satisfies SiteSnapshot);
        },
      };
    const page = [...pages.values()].find(({ id }) => pathname === `${site}/pages/${id}/unpublish`);
    if (method === 'POST' && page !== undefined)
      return {
        kind: 'unpublish',
        reply: async () => Response.json(unpublishNow(page.documentId) satisfies SitePage),
      };
    return null;
  };

  return {
    answer: async (request) => {
      const route = requested(request.method, new URL(request.url));
      if (route === null) return null;
      const { kind } = route;
      const planned = next.get(kind);
      next.delete(kind);
      switch (planned?.kind) {
        case 'refused':
          counts[kind] += 1;
          return planned.refusal;
        case 'slow':
          counts[kind] += 1;
          await planned.released;
          return route.reply(request);
        case 'late': {
          const reply = await route.reply(request);
          counts[kind] += 1;
          await planned.released;
          return planned.lost ?? reply;
        }
        case undefined: {
          const reply = await route.reply(request);
          counts[kind] += 1;
          return reply;
        }
      }
    },
    asked: (kind) => counts[kind],
    refuseNext: (kind, refusal) => {
      next.set(kind, { kind: 'refused', refusal });
    },
    answerNextSlowly: (kind) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      next.set(kind, { kind: 'slow', released: promise });
      return resolve;
    },
    deliverNextLate: (kind, lost) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      next.set(kind, { kind: 'late', released: promise, lost });
      return resolve;
    },
    buildAtOnce: (end) => {
      atOnce = end;
    },
    startBuild: async (documentId) => {
      await startBuild(documentId);
    },
    finishBuild,
    publishNow: async (documentId) => {
      await startBuild(documentId);
      finishBuild(documentId, { status: 'ready' });
    },
    unpublishNow,
    addressOf: (documentId) => pageOf(documentId).url,
  };
}
