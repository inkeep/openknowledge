import { z } from 'zod';

const RELEASES_API_URL = 'https://api.github.com/repos/inkeep/openknowledge/releases';
const MATCHING_TAG_REFS_API_URL =
  'https://api.github.com/repos/inkeep/openknowledge/git/matching-refs/tags';
const RELEASES_PER_PAGE = 100;
export const MAX_RELEASE_PAGES = 5;
const MAX_TAG_FALLBACK_LOOKUPS = 5;

export const BETA_DMG_ASSET_NAME = 'OpenKnowledge-Beta-arm64.dmg';

export type CloudDownloadTargetId =
  | 'macos-arm64'
  | 'windows-x64'
  | 'windows-arm64'
  | 'linux-deb-x64'
  | 'linux-deb-arm64'
  | 'linux-rpm-x64'
  | 'linux-rpm-arm64';

export interface CloudDownloadTarget {
  readonly id: CloudDownloadTargetId;
  readonly os: 'macos' | 'windows' | 'linux';
  readonly arch: 'arm64' | 'x64';
  readonly format: 'dmg' | 'exe' | 'deb' | 'rpm';
}

export const CLOUD_DOWNLOAD_TARGETS: readonly CloudDownloadTarget[] = [
  {
    id: 'macos-arm64',
    os: 'macos',
    arch: 'arm64',
    format: 'dmg',
  },
  {
    id: 'windows-x64',
    os: 'windows',
    arch: 'x64',
    format: 'exe',
  },
  {
    id: 'windows-arm64',
    os: 'windows',
    arch: 'arm64',
    format: 'exe',
  },
  {
    id: 'linux-deb-x64',
    os: 'linux',
    arch: 'x64',
    format: 'deb',
  },
  {
    id: 'linux-deb-arm64',
    os: 'linux',
    arch: 'arm64',
    format: 'deb',
  },
  {
    id: 'linux-rpm-x64',
    os: 'linux',
    arch: 'x64',
    format: 'rpm',
  },
  {
    id: 'linux-rpm-arm64',
    os: 'linux',
    arch: 'arm64',
    format: 'rpm',
  },
] as const;

export const RELEASES_PAGE_URL = 'https://github.com/inkeep/openknowledge/releases';
export const CLOUD_DOWNLOAD_PAGE_PATH = '/cloud-beta/download';

const ASSET_URL_PREFIXES = [
  'https://github.com/inkeep/open-knowledge/releases/download/',
  'https://github.com/inkeep/openknowledge/releases/download/',
] as const;

function isOwnReleaseAssetUrl(url: string): boolean {
  return ASSET_URL_PREFIXES.some((prefix) => url.startsWith(prefix));
}

type ReleaseChannel = {
  readonly name: string;
  readonly tagPattern: RegExp;
  readonly prerelease: boolean;
  readonly assetName: string;
  readonly tagRefPrefix?: string;
};

function assertMajor(major: number): void {
  if (!Number.isInteger(major) || major < 0) {
    throw new RangeError(`Expected a non-negative integer major version, received ${major}`);
  }
}

export function betaChannel(assetName = BETA_DMG_ASSET_NAME, major?: number): ReleaseChannel {
  if (major !== undefined) {
    assertMajor(major);
    return {
      name: `v${major}-beta`,
      tagPattern: new RegExp(`^v(${major})\\.(\\d+)\\.(\\d+)-beta\\.(\\d+)$`),
      prerelease: true,
      assetName,
      tagRefPrefix: `v${major}.`,
    };
  }
  return {
    name: 'beta',
    tagPattern: /^v(\d+)\.(\d+)\.(\d+)-beta\.(\d+)$/,
    prerelease: true,
    assetName,
  };
}

export function stableChannel(assetName: string, major: number): ReleaseChannel {
  assertMajor(major);
  return {
    name: `v${major}-stable`,
    tagPattern: new RegExp(`^v(${major})\\.(\\d+)\\.(\\d+)$`),
    prerelease: false,
    assetName,
    tagRefPrefix: `v${major}.`,
  };
}

type PrereleaseRank = readonly [number, number, number, number];

function comparePrereleaseRank(a: PrereleaseRank, b: PrereleaseRank): number {
  for (let i = 0; i < 4; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

const LKG_TTL_MS = 300_000;

const releaseSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  assets: z.array(
    z.object({
      name: z.string(),
      browser_download_url: z.string(),
    }),
  ),
});

const releasesSchema = z.array(releaseSchema);

const matchingRefsSchema = z.array(
  z.object({
    ref: z.string(),
  }),
);

function parseReleaseRank(tag: string, tagPattern: RegExp): PrereleaseRank | null {
  const parts = tagPattern.exec(tag);
  if (!parts) return null;
  return [Number(parts[1]), Number(parts[2]), Number(parts[3]), parts[4] ? Number(parts[4]) : 0];
}

function matchingAssetUrl(
  release: z.infer<typeof releaseSchema>,
  channel: ReleaseChannel,
): string | null {
  if (release.draft || release.prerelease !== channel.prerelease) return null;
  if (!channel.tagPattern.test(release.tag_name)) return null;
  const asset = release.assets.find(
    (candidate) =>
      candidate.name === channel.assetName && isOwnReleaseAssetUrl(candidate.browser_download_url),
  );
  return asset?.browser_download_url ?? null;
}

function pickLatestFromParsedReleases(
  releases: readonly z.infer<typeof releaseSchema>[],
  channel: ReleaseChannel,
): string | null {
  let best: { rank: PrereleaseRank; url: string } | null = null;
  for (const release of releases) {
    const url = matchingAssetUrl(release, channel);
    if (!url) continue;
    const rank = parseReleaseRank(release.tag_name, channel.tagPattern);
    if (!rank) continue;
    if (!best || comparePrereleaseRank(rank, best.rank) > 0) {
      best = { rank, url };
    }
  }
  return best?.url ?? null;
}

export function pickLatestReleaseAssetUrl(
  payload: unknown,
  channel: ReleaseChannel,
): string | null {
  const parsed = releasesSchema.safeParse(payload);
  if (!parsed.success) {
    console.warn(
      `[download-links] releases payload failed schema validation: ${parsed.error.message}`,
    );
    return null;
  }
  return pickLatestFromParsedReleases(parsed.data, channel);
}

export type PrereleaseRedirect =
  | { kind: 'fresh' | 'cached'; url: string }
  | { kind: 'stale-lkg'; url: string; refreshError: string }
  | { kind: 'fallback'; url: string; cause: string; notPublished?: boolean };

class NoPublishedReleaseError extends Error {}

function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.cause === undefined) return err.message;
  const cause = err.cause instanceof Error ? err.cause.message : String(err.cause);
  return `${err.message} [cause: ${cause}]`;
}

function githubApiHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'openknowledge.com download redirect',
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchGithubResponse(
  fetchImpl: typeof fetch,
  url: string,
  label: string,
): Promise<Response> {
  const token = process.env.GITHUB_TOKEN?.trim();
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(5_000),
    headers: githubApiHeaders(token),
  });
  if (res.status === 401 && token) {
    console.warn(
      `[download-links] ${label} returned HTTP 401: the GITHUB_TOKEN this deployment sent was refused; retrying anonymously`,
    );
    return fetchImpl(url, {
      signal: AbortSignal.timeout(5_000),
      headers: githubApiHeaders(),
    });
  }
  return res;
}

async function fetchGithubJson(
  fetchImpl: typeof fetch,
  url: string,
  label: string,
): Promise<unknown> {
  const res = await fetchGithubResponse(fetchImpl, url, label);
  if (!res.ok) {
    throw new Error(`${label} responded ${res.status}`);
  }
  try {
    return await res.json();
  } catch (parseErr) {
    throw new Error(`${label} returned non-JSON body (status ${res.status})`, {
      cause: parseErr,
    });
  }
}

async function fetchReleasesPage(fetchImpl: typeof fetch, page: number): Promise<unknown> {
  return fetchGithubJson(
    fetchImpl,
    `${RELEASES_API_URL}?per_page=${RELEASES_PER_PAGE}&page=${page}`,
    'GitHub releases API',
  );
}

interface ReleasesPageCache {
  getPage(page: number): Promise<unknown>;
}

export function createReleasesPageCache(
  deps: { fetchImpl?: typeof fetch; now?: () => number } = {},
): ReleasesPageCache {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const pages = new Map<number, { payload: unknown; fetchedAt: number }>();
  const inFlight = new Map<number, Promise<unknown>>();

  return {
    getPage(page: number): Promise<unknown> {
      const cached = pages.get(page);
      if (cached && now() - cached.fetchedAt < LKG_TTL_MS) {
        return Promise.resolve(cached.payload);
      }
      const existing = inFlight.get(page);
      if (existing) return existing;
      const pending = fetchReleasesPage(fetchImpl, page)
        .then((payload) => {
          pages.set(page, { payload, fetchedAt: now() });
          return payload;
        })
        .finally(() => {
          inFlight.delete(page);
        });
      inFlight.set(page, pending);
      return pending;
    },
  };
}

const defaultReleasesPageCache = createReleasesPageCache();

async function findLatestAssetUrlViaMatchingRefs(
  fetchImpl: typeof fetch,
  channel: ReleaseChannel,
): Promise<string> {
  if (!channel.tagRefPrefix) {
    throw new Error(
      `incomplete ${channel.name} lookup: reached the limit of ${MAX_RELEASE_PAGES} release pages`,
    );
  }
  const rawRefs = await fetchGithubJson(
    fetchImpl,
    `${MATCHING_TAG_REFS_API_URL}/${encodeURIComponent(channel.tagRefPrefix)}`,
    'GitHub matching-refs API',
  );
  const parsedRefs = matchingRefsSchema.safeParse(rawRefs);
  if (!parsedRefs.success) {
    console.warn(
      `[download-links] matching-refs payload failed schema validation: ${parsedRefs.error.message}`,
    );
    throw new Error(`matching-refs payload failed schema validation: ${parsedRefs.error.message}`);
  }

  const candidates: Array<{ tag: string; rank: PrereleaseRank }> = [];
  for (const entry of parsedRefs.data) {
    if (!entry.ref.startsWith('refs/tags/')) continue;
    const tag = entry.ref.slice('refs/tags/'.length);
    const rank = parseReleaseRank(tag, channel.tagPattern);
    if (rank) candidates.push({ tag, rank });
  }
  candidates.sort((a, b) => comparePrereleaseRank(b.rank, a.rank));

  const checkedTags = candidates.slice(0, MAX_TAG_FALLBACK_LOOKUPS);
  let skippedMalformedRelease = false;
  for (const { tag } of checkedTags) {
    const res = await fetchGithubResponse(
      fetchImpl,
      `${RELEASES_API_URL}/tags/${encodeURIComponent(tag)}`,
      'GitHub release-by-tag API',
    );
    if (res.status === 404) continue;
    if (!res.ok) {
      throw new Error(`GitHub release-by-tag API responded ${res.status}`);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch (parseErr) {
      throw new Error(`GitHub release-by-tag API returned non-JSON body (status ${res.status})`, {
        cause: parseErr,
      });
    }
    const parsed = releaseSchema.safeParse(body);
    if (!parsed.success) {
      console.warn(
        `[download-links] release payload for tag ${tag} failed schema validation: ${parsed.error.message}`,
      );
      skippedMalformedRelease = true;
      continue;
    }
    const url = matchingAssetUrl(parsed.data, channel);
    if (url) return url;
  }
  const lookup = `via ${channel.tagRefPrefix} tag lookup (${checkedTags.length} matching tag(s) checked)`;
  if (skippedMalformedRelease || checkedTags.length < candidates.length) {
    throw new Error(`incomplete ${channel.name} release search ${lookup}`);
  }
  throw new NoPublishedReleaseError(
    `no published ${channel.name} release carries ${channel.assetName} in the newest ${MAX_RELEASE_PAGES * RELEASES_PER_PAGE} releases or ${lookup}`,
  );
}

async function findLatestReleaseAssetUrl(
  fetchImpl: typeof fetch,
  channel: ReleaseChannel,
  getPage: (page: number) => Promise<unknown>,
): Promise<string> {
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const payload = await getPage(page);
    const parsed = releasesSchema.safeParse(payload);
    if (!parsed.success) {
      console.warn(
        `[download-links] releases payload failed schema validation: ${parsed.error.message}`,
      );
      throw new Error(`releases payload failed schema validation: ${parsed.error.message}`);
    }
    const url = pickLatestFromParsedReleases(parsed.data, channel);
    if (url) return url;
    if (parsed.data.length < RELEASES_PER_PAGE) {
      throw new NoPublishedReleaseError(
        `no published ${channel.name} release carries ${channel.assetName} in the newest ${MAX_RELEASE_PAGES * RELEASES_PER_PAGE} releases`,
      );
    }
  }
  return findLatestAssetUrlViaMatchingRefs(fetchImpl, channel);
}

function createReleaseResolver(
  channel: ReleaseChannel,
  deps: { fetchImpl?: typeof fetch; now?: () => number; pageCache?: ReleasesPageCache } = {},
): () => Promise<PrereleaseRedirect> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const pageCache =
    deps.pageCache ??
    (deps.fetchImpl === undefined && deps.now === undefined ? defaultReleasesPageCache : null);
  const getPage = pageCache
    ? (page: number) => pageCache.getPage(page)
    : (page: number) => fetchReleasesPage(fetchImpl, page);
  let lkg: { url: string; fetchedAt: number } | null = null;
  let miss: { refreshError: string; checkedAt: number; notPublished: boolean } | null = null;
  let refreshing: Promise<PrereleaseRedirect> | null = null;

  function afterMiss(refreshError: string, notPublished: boolean): PrereleaseRedirect {
    if (lkg) return { kind: 'stale-lkg', url: lkg.url, refreshError };
    return {
      kind: 'fallback',
      url: RELEASES_PAGE_URL,
      cause: refreshError,
      ...(notPublished ? { notPublished: true } : {}),
    };
  }

  async function refresh(): Promise<PrereleaseRedirect> {
    try {
      const url = await findLatestReleaseAssetUrl(fetchImpl, channel, getPage);
      lkg = { url, fetchedAt: now() };
      miss = null;
      return { kind: 'fresh', url };
    } catch (err) {
      miss = {
        refreshError: describeError(err),
        checkedAt: now(),
        notPublished: err instanceof NoPublishedReleaseError,
      };
      if (miss.notPublished) lkg = null;
      return afterMiss(miss.refreshError, miss.notPublished);
    }
  }

  return async function resolveReleaseRedirect(): Promise<PrereleaseRedirect> {
    if (lkg && now() - lkg.fetchedAt < LKG_TTL_MS) {
      return { kind: 'cached', url: lkg.url };
    }
    if (miss && now() - miss.checkedAt < LKG_TTL_MS) {
      return afterMiss(miss.refreshError, miss.notPublished);
    }
    refreshing ??= refresh().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };
}

export function createBetaResolver(
  deps: {
    fetchImpl?: typeof fetch;
    now?: () => number;
    assetName?: string;
    major?: number;
    pageCache?: ReleasesPageCache;
  } = {},
): () => Promise<PrereleaseRedirect> {
  return createReleaseResolver(betaChannel(deps.assetName, deps.major), deps);
}

export function createStableResolver(deps: {
  fetchImpl?: typeof fetch;
  now?: () => number;
  assetName: string;
  major: number;
  pageCache?: ReleasesPageCache;
}): () => Promise<PrereleaseRedirect> {
  return createReleaseResolver(stableChannel(deps.assetName, deps.major), deps);
}

export const SUCCESS_CACHE_CONTROL = 'public, max-age=0, s-maxage=300, stale-while-revalidate=3600';

export const FALLBACK_CACHE_CONTROL = 'no-store';

export function toRedirectResponse(redirect: PrereleaseRedirect): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location: redirect.url,
      'cache-control':
        redirect.kind === 'fallback' ? FALLBACK_CACHE_CONTROL : SUCCESS_CACHE_CONTROL,
    },
  });
}
