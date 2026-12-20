import { InkeepChatButton, InkeepModalSearchAndChat } from '@inkeep/cxkit-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('@inkeep/cxkit-react', () => ({
  InkeepChatButton: vi.fn(() => null),
  InkeepModalSearchAndChat: vi.fn(() => null),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('search and chat widgets are configured with the docs font stack and with the default font load disabled', async () => {
  vi.stubEnv('NEXT_PUBLIC_INKEEP_API_KEY', 'synthetic-key');
  vi.stubGlobal('document', { documentElement: {} });
  const { default: InkeepSearchAndChat } = await import('./inkeep-search-and-chat');

  renderToStaticMarkup(<InkeepSearchAndChat open={false} onOpenChange={() => {}} />);

  const family = 'var(--font-inter), var(--font-dm-sans), system-ui, sans-serif';
  for (const widget of [InkeepChatButton, InkeepModalSearchAndChat]) {
    expect(vi.mocked(widget)).toHaveBeenCalledOnce();
    expect(vi.mocked(widget).mock.calls[0]?.[0]).toMatchObject({
      baseSettings: {
        theme: {
          disableLoadingDefaultFont: true,
          fontFamily: { body: family, heading: family },
        },
      },
    });
  }
});
