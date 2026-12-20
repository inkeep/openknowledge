import { InkeepModalSearchAndChat } from '@inkeep/cxkit-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('@inkeep/cxkit-react', () => ({
  InkeepModalSearchAndChat: vi.fn(() => null),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

test('search and chat modal is configured with the docs font stack and default font load disabled', async () => {
  vi.stubGlobal('document', { documentElement: {} });
  const { InkeepSearchAndChat } = await import('./inkeep-search-and-chat');

  renderToStaticMarkup(
    <InkeepSearchAndChat
      apiKey="synthetic-key"
      pathname="/docs/get-started/overview"
      mode="search"
      open={false}
      onClose={() => {}}
    />,
  );

  const family = 'var(--font-inter), var(--font-dm-sans), system-ui, sans-serif';
  expect(vi.mocked(InkeepModalSearchAndChat)).toHaveBeenCalledOnce();
  expect(vi.mocked(InkeepModalSearchAndChat).mock.calls[0]?.[0]).toMatchObject({
    defaultView: 'search',
    forceDefaultView: true,
    shouldAutoFocusInput: true,
    baseSettings: {
      apiKey: 'synthetic-key',
      theme: {
        disableLoadingDefaultFont: true,
        fontFamily: { body: family, heading: family },
      },
    },
  });
});
