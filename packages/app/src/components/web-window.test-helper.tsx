import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { BrainBootstrapSource } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import { expect, onTestFinished, vi } from 'vitest';
import { page } from 'vitest/browser';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import {
  type BrainThreadServer,
  brainThreadServer,
} from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import { DocumentHostRoot } from '@/components/desktop-root-app';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  type SettingsApiTrashEntry,
} from '@/lib/data/settings-api.test-helper';
import { hashFromDocPath } from '@/lib/doc-hash';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { routePublicApiRequests } from '@/lib/public-api-client';
import {
  BRAIN_SERVER_FACTS,
  brainServerReadAnswer,
} from '@/test-utils/brain-server-reads.test-helper';
import {
  documentItem,
  filesListedAt,
  withAncestorFolders,
} from '@/test-utils/file-items.test-helper';
import { stubApiRoutes } from '../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { trackPublishedPools, unmountAndSettleReplay } from './brain-window.test-helper';

const WEB_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

const BOOTSTRAP = {
  collabUrl: 'ws://127.0.0.1:45123/collab',
  previewUrl: null,
  port: 45123,
  singleFile: false,
  runtimeProfile: 'store-backed',
  projectId: WEB_BRAIN_ID,
  localIdentity: {
    id: 'person',
    displayName: 'Person',
    displayEmail: 'person@example.test',
    source: 'synthesized',
  },
} satisfies BrainBootstrapSource;

interface WebWindowOptions {
  readonly documents: Readonly<Record<string, string>>;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly threadServer?: BrainThreadServer;
  readonly connected?: Promise<void>;
  readonly readBrainName?: () => Promise<string>;
  readonly singleFile?: boolean;
  readonly trash?: readonly SettingsApiTrashEntry[];
}

export async function openWebWindow({
  documents,
  viewport = { width: 1280, height: 800 },
  threadServer = brainThreadServer({ threads: [], maxThreads: 4 }),
  connected,
  readBrainName = async () => 'Field Notes',
  singleFile = false,
  trash = [],
}: WebWindowOptions): Promise<void> {
  const paths = Object.keys(documents);
  const [shown] = paths;
  expect(window.okDesktop).toBeUndefined();
  startPageSessionAfresh();
  await page.viewport(viewport.width, viewport.height);
  const address = location.href;
  const settings = installSettingsApi({
    brainSettings: { [WEB_BRAIN_ID]: { stored: {} } },
    trash: { [WEB_BRAIN_ID]: { entries: trash } },
  });
  const pools = trackPublishedPools();
  onTestFinished(async () => {
    try {
      await unmountAndSettleReplay(pools, 'web window', false);
    } finally {
      queryClient.clear();
      localStorage.clear();
      history.replaceState(null, '', address);
      setBrowserBrainId(null);
      switchBrainScope(getBrainScope());
      settings.uninstall();
      vi.unstubAllGlobals();
    }
  });
  history.replaceState(
    null,
    '',
    shown === undefined ? '#/' : hashFromDocPath(storedDocumentPath(shown)),
  );
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  const listed = withAncestorFolders(
    paths.map((path) => documentItem(path, { size: documents[path]?.length })),
  );
  const DocumentSocket = brainDocumentSocket((path) => documents[path] ?? '');
  vi.stubGlobal(
    'WebSocket',
    new Proxy(DocumentSocket, {
      construct: (Socket, [url]: [string | URL]) =>
        new URL(url).pathname === '/collab/thread'
          ? new threadServer.WebSocket(url)
          : new Socket(url),
    }),
  );
  routePublicApiRequests(window, async (_scope, input, init) => {
    const url = new URL(input, location.href);
    const { pathname } = url;
    if (/\/(bootstrap|settings|trash)$/.test(pathname)) return fetch(input, init);
    if (pathname.endsWith('/files')) return Response.json(filesListedAt(listed, url));
    if (pathname.endsWith('/skills'))
      return Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} });
    if (/^\/v1\/brains\/[^/]+$/.test(pathname))
      return Response.json({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: await readBrainName(),
        folder: '/brain',
      });
    if (pathname === '/v1/local/agents/installed') return Response.json({});
    if (pathname === '/v1/local/doc-notices')
      return Response.json({ items: [], nextCursor: null, totalCount: 0 });
    if (pathname === '/v1/local/agents/catalog')
      return Response.json({
        agents: [],
        stale: false,
        registryUnreachable: false,
        maxThreads: threadServer.maxThreads,
      });
    return (
      brainServerReadAnswer(input, {
        server: { serves: { ...BRAIN_SERVER_FACTS.serves, agentThreads: true } },
        status: { localFiles: true },
      }) ?? new Response(null, { status: 404 })
    );
  });
  stubApiRoutes({
    '/v1/brains/local/bootstrap': async () => {
      await connected;
      return Response.json({ ...BOOTSTRAP, singleFile });
    },
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <DocumentHostRoot launcherShell={false} pathname="/" search="" />
        <BaseToaster />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

export function expectOnScreen(...controls: Element[]) {
  expect(controls.length).toBeGreaterThan(1);
  for (const control of controls) {
    const name = control.getAttribute('aria-label') ?? control.outerHTML;
    const { left, right, top, bottom, width } = control.getBoundingClientRect();
    expect(width, name).toBeGreaterThan(0);
    expect(Math.min(left, top), name).toBeGreaterThanOrEqual(0);
    expect(right, name).toBeLessThanOrEqual(innerWidth);
    expect(bottom, name).toBeLessThanOrEqual(innerHeight);
  }
}
