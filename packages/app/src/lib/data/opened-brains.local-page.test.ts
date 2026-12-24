import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const BRAIN_ID = '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69';

beforeEach(() => {
  vi.resetModules();
  const location = new URL('http://localhost:5173/');
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test('a local tab records its visit on its own origin with the brain it learns at opening', async () => {
  const { pinBrowserLocalBrainId } = await import('../brain-capabilities');
  const { recordPageBrainOpened } = await import('./opened-brains');
  const sent: { readonly method: string; readonly url: string }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { method, url } = new Request(input, init);
    sent.push({ method, url });
    return Response.json({ brainId: BRAIN_ID, lastOpenedAt: '2026-11-17T03:00:00.000Z' });
  });

  recordPageBrainOpened();
  pinBrowserLocalBrainId(BRAIN_ID);

  await vi.waitFor(() =>
    expect(sent).toEqual([
      { method: 'POST', url: `http://localhost:5173/v1/me/brains/${BRAIN_ID}/mark-opened` },
    ]),
  );
});

test('a single-file preview opens without recording a brain visit', async () => {
  const { fetchApiConfig } = await import('../api-config');
  const { recordPageBrainOpened } = await import('./opened-brains');
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    asked.push(new URL(String(input), 'http://localhost:5173').pathname);
    return Response.json({
      singleFile: true,
      projectId: BRAIN_ID,
      localIdentity: {
        id: 'person',
        displayName: 'Person',
        displayEmail: 'person@example.test',
        source: 'synthesized',
      },
    });
  });

  recordPageBrainOpened();

  expect(await fetchApiConfig()).toMatchObject({ status: 'ok', config: { singleFile: true } });
  await vi.dynamicImportSettled();
  expect(asked).toEqual(['/v1/brains/local/bootstrap']);
});
