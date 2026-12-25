import { join } from 'node:path';
import { afterAll, beforeEach, vi } from 'vitest';

export function installChangelogFixture() {
  const originalFetch = globalThis.fetch;
  vi.stubEnv('NEXT_PHASE', undefined);
  beforeEach(() => {
    vi.stubEnv('NEXT_PHASE', undefined);
  });
  vi.doMock('node:fs', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs')>();
    return {
      ...fs,
      readFileSync: (...args: Parameters<typeof fs.readFileSync>) =>
        args[0] === join(process.cwd(), '..', 'packages', 'cli', 'CHANGELOG.md')
          ? '## 0.4.0\n\n- abc1234: Frozen notes.\n\n## 0.3.0\n\n- def5678: Cutover notes.'
          : fs.readFileSync(...args),
    };
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (
      url.origin + url.pathname !==
      'https://api.github.com/repos/inkeep/openknowledge/releases'
    ) {
      return originalFetch(input, init);
    }
    return Response.json([
      {
        tag_name: 'v1.2.3',
        published_at: '2026-08-01T23:00:00-03:00',
        body: '### Patch Changes\n\n- 123abcd: Marked notes.\n<!-- ok-downloads:start -->Downloads<!-- ok-downloads:end -->\n<!-- ok-notes-source: stable-tag-tree -->',
      },
      {
        tag_name: 'v0.3.0',
        created_at: '2026-07-01T00:00:00Z',
        published_at: '2026-07-01T00:00:00Z',
        body: 'Before the marker.',
      },
      { tag_name: 'v0.3.0-beta.0', prerelease: true, created_at: '2026-06-01T00:00:00Z' },
    ]);
  });
  afterAll(() => {
    vi.doUnmock('node:fs');
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
}
