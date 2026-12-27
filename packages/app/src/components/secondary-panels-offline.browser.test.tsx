import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { __resetServerCapabilitiesStoreForTests } from '@/lib/server-capabilities-store';
import { getSkillNameSnapshot } from '@/lib/skill-name-set';
import {
  assetRoutePath,
  brainApiQuery,
  brainApiRoute,
} from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentContent,
  documentMetadataAnswer,
  documentVersion,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { InThreadDiffWorker } from '@/test-utils/in-thread-diff-worker.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillFileViewer } from './SkillFileViewer';
import { TextViewer } from './TextViewer';
import { TimelineDiffPane } from './TimelineDiffPane';

vi.mock('@/editor/DocumentContext', async (load) => ({
  ...(await load<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    activeProvider: null,
    activePath: 'notes.md',
    systemProvider: null,
  }),
}));

const originalUrl = location.href;
const OFFLINE = 'Not available offline. This will load when you reconnect.';
const RECOVERED = 'Recovered';
const SKILL_FILES = ['scripts/run.sh', 'references/readme.md'].map(
  (path) => `.agents/skills/test/${path}`,
);
const SKILL = {
  name: 'test',
  description: null,
  path: '.agents/skills/test/SKILL.md',
  hosts: ['agents'],
  symlinkedHosts: [],
  forks: [],
  filePaths: ['scripts/run.sh', 'references/readme.md'],
  size: null,
  unservableReason: null,
  managed: false,
  origin: null,
  modified: false,
  revertable: false,
  plugin: null,
} satisfies PublicApiOutputs['brains']['skills']['get'];
const NO_SKILLS = {
  items: [],
  nextCursor: null,
  etag: null,
  hostAliases: {},
} satisfies PublicApiOutputs['brains']['skills']['list'];
let failure: Error | null;
let requestCount = 0;

beforeEach(() => {
  vi.stubGlobal('Worker', InThreadDiffWorker);
  setBrowserBrainId('0195ca00-0000-7000-8000-000000000001');
  publishListedDocuments(['notes.md']);
  window.history.replaceState(null, '', '/');
  failure = new TypeError('Failed to fetch');
  requestCount = 0;
  const beneath = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requestCount++;
      if (failure) throw failure;
      if ((init?.method ?? 'GET') !== 'GET') return beneath(input, init);
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return metadata;
      const version = readsDocumentVersion(input);
      if (version !== null) return Response.json(documentVersion('notes.md', version, RECOVERED));
      if (assetRoutePath(input) !== null) return new Response(RECOVERED);
      const route = brainApiRoute(input);
      if (route === 'skills') return Response.json(NO_SKILLS);
      if (route === 'skills/test') return Response.json(SKILL);
      const path = brainApiQuery(input).get('path');
      if (route === 'documents/content' && path !== null && SKILL_FILES.includes(path))
        return Response.json(
          documentContent(
            path,
            RECOVERED,
          ) satisfies PublicApiOutputs['brains']['documents']['content']['lookup'],
        );
      return beneath(input, init);
    }),
  );
});
afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  __resetServerCapabilitiesStoreForTests();
  window.history.replaceState(null, '', originalUrl);
  vi.unstubAllGlobals();
});

const SERVER_UNAVAILABLE = 'The server is unavailable right now. Try again in a moment.';

const surfaces: {
  name: string;
  ui: () => ReactElement;
  existing: string;
  settled?: () => Promise<unknown>;
}[] = [
  {
    name: 'history diff',
    ui: () => (
      <TimelineDiffPane
        view={{
          documentPath: 'notes.md',
          version: 'a'.repeat(40),
          parentVersion: null,
          laterEdits: 0,
          authorLabel: 'Alice',
          timestamp: '2026-04-17T00:00:00.000Z',
        }}
      />
    ),
    existing: 'Diff unavailable',
  },
  {
    name: 'skill text preview',
    ui: () => <SkillFileViewer scope="project" name="test" path="scripts/run.sh" />,
    existing: 'Failed to load file',
  },
  {
    name: 'skill Markdown preview',
    ui: () => <SkillFileViewer scope="project" name="test" path="references/readme.md" />,
    existing: 'Failed to load file',
    settled: () => waitFor(() => expect(getSkillNameSnapshot()).not.toBeNull()),
  },
  {
    name: 'text preview',
    ui: () => <TextViewer assetPath="notes.csv" fileName="notes.csv" extension="csv" />,
    existing: SERVER_UNAVAILABLE,
  },
];

describe.each(surfaces)('$name offline loading', ({ ui, existing, settled }) => {
  test('cloud network failure shows plain copy and reloads on reconnect', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    renderWithI18n(ui());
    expect(await screen.findByText(OFFLINE)).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    const attempts = requestCount;
    failure = null;
    await act(async () => notifyConnectionRecovered());
    await waitFor(() => expect(requestCount).toBeGreaterThan(attempts));
    expect(await screen.findByText(RECOVERED)).toBeTruthy();
    expect(screen.queryByText(OFFLINE)).toBeNull();
    await settled?.();
  });
  test.each([false, true])(
    'local/non-network failures retain existing behavior (cloud: %s)',
    async (cloud) => {
      if (cloud) {
        window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
        failure = new Error('Permission denied');
      }
      renderWithI18n(ui());
      expect(
        await screen.findByText(
          existing === SERVER_UNAVAILABLE && cloud ? 'Permission denied' : existing,
        ),
      ).toBeTruthy();
      expect(screen.queryByText(OFFLINE)).toBeNull();
      const attempts = requestCount;
      act(() => notifyConnectionRecovered());
      expect(requestCount).toBe(attempts);
    },
  );
});
