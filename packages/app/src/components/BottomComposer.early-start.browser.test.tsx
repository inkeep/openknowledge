import { parseThreadClientFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { __resetComposerDraftForTests } from '@/components/composer-draft-store';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { PageListProvider } from '@/components/PageListContext';
import { TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude' } as const;
const CODEX = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;

test('Ask AI starts the agent it would send to on focus, starts another one picked after that instead, and withdraws it for an app that opens outside', async ({
  onTestFinished,
}) => {
  const sent: string[] = [];
  vi.stubGlobal(
    'WebSocket',
    class {
      static readonly OPEN = 1;
      readyState = 1;
      send(raw: string): void {
        sent.push(raw);
      }
      close(): void {
        this.readyState = 3;
      }
    },
  );
  const client = getAgentThreadClient();
  client.setUrl('ws://ask-ai-early-start.test/collab/thread');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, earlyStart: true },
    }),
  );
  const fetch = globalThis.fetch;
  const installed = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    return url.pathname === '/v1/local/agents/installed'
      ? Promise.resolve(Response.json({ cursor: true }))
      : fetch(input, init);
  });
  onTestFinished(() => {
    client.setUrl(null);
    installed.mockRestore();
    vi.unstubAllGlobals();
    setBrowserBrainId(null);
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
    __resetComposerDraftForTests();
  });
  const intents = () =>
    sent
      .map(parseThreadClientFrame)
      .flatMap((frame) =>
        frame?.op === 'intent'
          ? [frame.agent.id]
          : frame?.op === 'intent_withdraw'
            ? ['withdrawn']
            : [],
      );
  setBrowserBrainId(TEST_LOCAL_BRAIN_ID);
  registerAgent(CODEX);
  registerAgent(CLAUDE);
  renderWithI18n(
    <PageListProvider enabled={false}>
      <ExternalHandoffGateProvider>
        <BottomComposer documentPath="notes.md" />
      </ExternalHandoffGateProvider>
    </PageListProvider>,
  );
  const askAi = page.getByRole('textbox', { name: 'Ask AI' });
  await expect.element(askAi).toBeVisible();
  expect(intents()).toEqual([]);

  await askAi.click();
  await expect.poll(intents).toEqual([CLAUDE.id]);

  const pick = async (option: string) => {
    await page.getByTestId('ask-ai-agent-trigger').click();
    await page.getByTestId(`ask-ai-agent-option-${option}`).click();
  };
  await pick(`thread-registry:${CODEX.id}`);
  await expect.poll(intents).toEqual([CLAUDE.id, CODEX.id]);

  await pick('cursor');
  await expect.poll(intents).toEqual([CLAUDE.id, CODEX.id, 'withdrawn']);
});
