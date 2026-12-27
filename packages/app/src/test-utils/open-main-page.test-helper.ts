import { onTestFinished, vi } from 'vitest';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';

export async function openMainPage(endpoint: LocalEndpointStandIn): Promise<HTMLElement> {
  vi.stubGlobal('fetch', endpoint.inputs.fetch);
  vi.stubGlobal('WebSocket', endpoint.inputs.WebSocket);
  vi.doMock(import('react-dom/client'), async (load) => {
    const client = await load();
    return {
      ...client,
      createRoot(container, options) {
        const root = client.createRoot(container, options);
        onTestFinished(() => root.unmount());
        return root;
      },
    };
  });
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  onTestFinished(() => {
    root.remove();
    vi.doUnmock('react-dom/client');
    vi.unstubAllGlobals();
  });
  await import('@/main');
  return root;
}
