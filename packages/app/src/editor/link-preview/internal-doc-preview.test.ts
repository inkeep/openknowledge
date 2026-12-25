import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resolveLinkTargetIntent } from '@/components/link-target-intent';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  brainScopeFromPath,
  enterBrain,
  initializeBrainScope,
  switchBrainScope,
} from '@/lib/brain-scope';
import { pageBrainReadScope } from '@/lib/data/brain-read-scope';
import { createDesktopClients, type LocalEndpointFetch } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { __resetServerCapabilitiesStoreForTests } from '@/lib/server-capabilities-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { documentMetadata } from '@/test-utils/document-versions-fetch.test-helper';
import {
  deriveContentFields,
  deriveFolderPath,
  extractDocTags,
  previewTextReadOptions,
} from './internal-doc-preview.ts';

describe('deriveFolderPath', () => {
  test('returns the folder segment of a nested documentPath', () => {
    expect(deriveFolderPath('guides/setup/install')).toBe('guides/setup');
    expect(deriveFolderPath('notes/todo')).toBe('notes');
  });

  test('returns null for a root-level documentPath', () => {
    expect(deriveFolderPath('readme')).toBe(null);
    expect(deriveFolderPath('')).toBe(null);
  });
});

describe('extractDocTags', () => {
  test('parses a frontmatter tags array', () => {
    const md = '---\ntitle: Doc\ntags: [alpha, beta]\n---\nBody text.';
    expect(extractDocTags(md)).toEqual(['alpha', 'beta']);
  });

  test('accepts a single scalar tag', () => {
    const md = '---\ntags: showcase\n---\nBody.';
    expect(extractDocTags(md)).toEqual(['showcase']);
  });

  test('returns an empty array when there is no frontmatter', () => {
    expect(extractDocTags('Just body text, no frontmatter.')).toEqual([]);
  });

  test('returns an empty array when frontmatter has no tags key', () => {
    expect(extractDocTags('---\ntitle: Doc\n---\nBody.')).toEqual([]);
  });
});

describe('deriveContentFields', () => {
  test('derives tags and an excerpt that excludes frontmatter', () => {
    const md = '---\ntitle: Hidden\ntags: [x]\n---\n# Title\n\nThe body prose to preview.';
    const fields = deriveContentFields('notes.md', md, null);
    expect(fields.tags).toEqual(['x']);
    expect(fields.excerpt).toBe('The body prose to preview.');
    expect(fields.excerpt).not.toContain('Hidden');
  });

  test('scopes the excerpt to the anchored section', () => {
    const md = '## Overview\n\nOverview text.\n\n## Details\n\nDetails text.';
    const fields = deriveContentFields('guides/setup.md', md, 'details');
    expect(fields.excerpt).toContain('Details text.');
    expect(fields.excerpt).not.toContain('Overview text.');
  });

  test.each(['scripts/helper.py', 'Makefile copy'])(
    'quotes the first lines of %s, with no tags',
    (documentPath) => {
      const code = '---\ntags: [<Widget>]\n---\n\n# Setup\nprint("ready")\n';

      expect(deriveContentFields(documentPath, code, 'setup')).toEqual({
        tags: [],
        excerpt: '--- tags: [<Widget>] ---',
      });
    },
  );
});

const BRAIN_ID = 'project-1';
const DOCUMENT_ROUTE = /\/v1\/brains\/([^/]+)\/documents\/content$/;

beforeEach(() => {
  setBrainRuntime(false);
  setBrowserBrainId(BRAIN_ID);
  vi.stubGlobal('window', { location: new URL('http://local/') });
});

afterEach(() => {
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  __resetServerCapabilitiesStoreForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LOCAL_BRAIN_SERVER = 'http://127.0.0.1:3210';
const CLOUD_SERVER =
  parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');
const CLOUD_BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
const LOCAL_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function desktopWindow(fetch?: LocalEndpointFetch): LocalEndpointStandIn {
  setBrowserBrainId(null);
  vi.stubGlobal('window', { location: new URL('file:///app/index.html'), okDesktop: {} });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      ...(fetch === undefined ? {} : { fetch }),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  return endpoint;
}

function desktopLocalWindow(): void {
  desktopWindow((url, init) => globalThis.fetch(url, init));
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: parseDeviceBrainId(LOCAL_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    server: LOCAL_BRAIN_SERVER,
    name: 'Field notes',
    folder: '/Users/a/notes',
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface DocRequest {
  route: string;
  brainId: string;
  documentPath: string;
}

function documentRequest(input: RequestInfo | URL): DocRequest | null {
  const url = new URL(String(input), 'http://local');
  const match = DOCUMENT_ROUTE.exec(url.pathname);
  if (!match) return null;
  return {
    route: url.pathname,
    brainId: decodeURIComponent(match[1] ?? ''),
    documentPath: url.searchParams.get('path') ?? '',
  };
}

function documentContent(path: string, content: unknown) {
  return {
    document: { ...documentMetadata(path), id: generateResourceId('document'), title: path },
    ...(content === undefined ? {} : { content }),
    etag: '"sha256-preview"',
  };
}

function countingFetch(): {
  requests: DocRequest[];
  urls: string[];
} {
  const requests: DocRequest[] = [];
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      urls.push(String(input));
      const request = documentRequest(input);
      if (request) {
        const path = request.documentPath;
        requests.push(request);
        return Promise.resolve(jsonResponse(documentContent(path, `body of ${path}`)));
      }
      return Promise.resolve(jsonResponse({}, 404));
    }),
  );
  return { requests, urls };
}

let docSeq = 0;
function uniqueDoc(): string {
  docSeq += 1;
  return `doc-${docSeq}.md`;
}

function readPreviewText(documentPath: string): Promise<string | null> {
  return queryClient.query(previewTextReadOptions(pageBrainReadScope(), documentPath));
}

describe('the preview text read: brain API read', () => {
  test('reads the target through the brain documents API, never the legacy route', async () => {
    const { requests, urls } = countingFetch();
    const documentPath = uniqueDoc();
    await expect(readPreviewText(documentPath)).resolves.toBe(`body of ${documentPath}`);
    expect(requests).toEqual([
      {
        route: `/v1/brains/${BRAIN_ID}/documents/content`,
        brainId: BRAIN_ID,
        documentPath: documentPath,
      },
    ]);
    expect(urls.some((url) => url.includes('/api/document'))).toBe(false);
  });

  test('a local window that has not published its brain id reads the local brain', async () => {
    setBrowserBrainId(null);
    const { requests } = countingFetch();
    await readPreviewText(uniqueDoc());
    expect(requests.map((request) => request.brainId)).toEqual(['local']);
  });

  test('a cloud tab reads through its brain path', async () => {
    vi.stubGlobal('window', { location: new URL('http://cloud.example/acme/handbook/') });
    initializeBrainScope(brainScopeFromPath('/acme/handbook/'));
    const { urls } = countingFetch();
    const documentPath = uniqueDoc();
    await readPreviewText(documentPath);
    expect(urls.map((url) => new URL(url).pathname)).toEqual([
      `/acme/handbook/v1/brains/${BRAIN_ID}/documents/content`,
    ]);
  });

  test('a Desktop local window without a brain id reads the local brain at its API origin', async () => {
    desktopLocalWindow();
    const { urls } = countingFetch();
    await readPreviewText(uniqueDoc());
    expect(urls.map((url) => `${new URL(url).origin}${new URL(url).pathname}`)).toEqual([
      `http://127.0.0.1:3210/v1/brains/${LOCAL_BRAIN_ID}/documents/content`,
    ]);
  });

  test("a Desktop cloud window reads its Cloud brain through the desktop app's endpoint, naming the brain's account", async () => {
    const endpoint = desktopWindow();
    endpoint.answerCloud('brains.documents.content.lookup', () =>
      documentContent('x.md', 'cloud body'),
    );
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: CLOUD_SERVER, accountId: 'account-a' },
        workspaceId: 'wsp_atlas',
        brainId: parseCloudBrainId(CLOUD_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
      },
      name: 'Atlas',
    });
    const { urls } = countingFetch();

    await expect(readPreviewText(uniqueDoc())).resolves.toBe('cloud body');

    expect(
      endpoint.requests.map((request) => [
        request.url.pathname,
        request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
      ]),
    ).toEqual([[`/v1/brains/${CLOUD_BRAIN_ID}/documents/content`, 'account-a']]);
    expect(urls).toEqual([]);
  });

  test('the read goes through the window brain API sender, like the legacy route did', async () => {
    countingFetch();
    const sent: Array<{ scope: string; path: string }> = [];
    routePublicApiRequests(window, (scope, url, init) => {
      sent.push({ scope, path: new URL(String(url)).pathname });
      return fetch(url, init);
    });
    await readPreviewText(uniqueDoc());
    expect(sent).toEqual([{ scope: 'project', path: `/v1/brains/${BRAIN_ID}/documents/content` }]);
  });

  test('a link to a symlink alias previews the alias name the page list resolves it to', async () => {
    const alias = `alias-of-${uniqueDoc()}`;
    const canonical = uniqueDoc();
    const intent = resolveLinkTargetIntent(alias, { pages: new Set([canonical, alias]) });
    expect(intent).toMatchObject({ kind: 'navigate', displayState: 'resolved' });
    const previewPath = intent.kind === 'navigate' ? intent.hashPath : null;
    expect(previewPath).toBe(alias);
    countingFetch();
    await expect(readPreviewText(alias)).resolves.toBe(`body of ${alias}`);
  });

  test('a newer server answer still previews the text it carries', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          jsonResponse({ ...documentContent('x.md', 'newer body'), archived: ['soon'] }),
        ),
      ),
    );
    await expect(readPreviewText(uniqueDoc())).resolves.toBe('newer body');
  });
});

describe('the preview text read: an answer without readable text', () => {
  test.each([
    ['text that is not a string', documentContent('x.md', 42)],
    ['no text at all', documentContent('x.md', undefined)],
  ])('%s has nothing to preview, and is reported as unreadable', async (_label, answer) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(answer)),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(readPreviewText(uniqueDoc())).resolves.toBe(null);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[link-preview] public API response this build cannot read',
      {
        procedure: 'brains.documents.content.lookup',
        status: null,
        fields: ['content'],
      },
    );
  });
});
