import { parseMermaidToExcalidraw } from '@excalidraw/mermaid-to-excalidraw';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { loadMermaid } from './mermaid-renderer';
import { toast } from './toast';

const FLOW = 'flowchart LR\nA[North] --> B[South]';

function watchRenderers(): HTMLScriptElement[] {
  const renderers: HTMLScriptElement[] = [];
  const observer = new MutationObserver((rows) => {
    for (const row of rows)
      for (const node of row.addedNodes)
        if (node instanceof HTMLScriptElement && node.integrity.startsWith('sha384-'))
          renderers.push(node);
  });
  observer.observe(document.head, { childList: true });
  onTestFinished(() => observer.disconnect());
  return renderers;
}

async function limitNetwork({ blocked, latency }: { blocked: string[]; latency: number }) {
  await cdp().send('Network.enable');
  await cdp().send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp().send('Network.setBlockedURLs', { urls: blocked });
  await cdp().send('Network.emulateNetworkConditions', {
    offline: false,
    latency,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
}

test('the first conversion reports a failed and a slow download, then returns editable shapes or the mistake in the text, without the diagram renderer', async () => {
  const renderers = watchRenderers();
  const shown = vi.spyOn(toast, 'show');
  const cleared = vi.spyOn(toast, 'clear');
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await limitNetwork({ blocked: [], latency: 0 });
    await cdp().send('Network.disable');
  });

  await limitNetwork({ blocked: ['*mermaid-to-excalidraw*'], latency: 0 });
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  await expect(parseMermaidToExcalidraw(FLOW)).rejects.toThrow('Check your connection');
  expect(shown.mock.lastCall?.[0]).not.toHaveProperty('actions');
  online.mockReturnValue(true);
  await expect(parseMermaidToExcalidraw(FLOW)).rejects.toThrow("Couldn't load part of the app");
  expect(shown.mock.lastCall?.[0]).toMatchObject({
    title: "Couldn't load part of the app",
    actions: { main: { label: 'Reload' } },
  });

  shown.mockClear();
  cleared.mockClear();
  await limitNetwork({ blocked: [], latency: 1500 });
  const { elements } = await parseMermaidToExcalidraw(FLOW);
  expect(shown.mock.calls.map(([notice]) => notice.title)).toEqual(['Loading diagram converter']);
  expect(cleared).toHaveBeenLastCalledWith(shown.mock.lastCall?.[0].id);
  expect(cleared.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
    shown.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
  );
  expect(elements.filter((element) => element.type === 'rectangle')).toHaveLength(2);
  expect(elements.filter((element) => element.type === 'arrow')).toHaveLength(1);

  const classes = await parseMermaidToExcalidraw('classDiagram\nAnimal <|-- Dog');
  expect(classes.elements.filter((element) => element.type === 'rectangle')).toHaveLength(2);
  expect(classes.elements.filter((element) => element.type === 'arrow')).toHaveLength(1);

  shown.mockClear();
  await expect(parseMermaidToExcalidraw('flowchart LR\nA[Unable to preload --> B')).rejects.toThrow(
    'A[Unable to preload --> B',
  );
  expect(shown).not.toHaveBeenCalled();
  expect(renderers).toHaveLength(0);
});

test('a brain switch retires pending and ready renderers across documents', async () => {
  const original = getBrainScope();
  switchBrainScope({ brainPath: '/projects/harbor' });
  onTestFinished(() => switchBrainScope(original));
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const child = frame.contentDocument;
  if (!child) throw new Error('Expected a child document');
  const first = await loadMermaid(document);
  const pending = loadMermaid(child);
  const outcome = Promise.allSettled([pending]);
  switchBrainScope({ brainPath: '/projects/bay' });
  expect((await outcome)[0].status).toBe('rejected');

  const [next, other] = await Promise.all([loadMermaid(document), loadMermaid(child)]);
  expect(next).not.toBe(first);
  expect(other).not.toBe(next);
  expect(await loadMermaid(child)).toBe(other);
});
