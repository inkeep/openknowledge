import type { Page } from '@playwright/test';
import type { AgentCatalog } from '@/lib/acp/catalog';

export async function hideRegistryAgents(page: Page): Promise<void> {
  await page.route('**/v1/local/agents/catalog', async (route) => {
    const response = await route.fetch({
      headers: { ...route.request().headers(), connection: 'close' },
    });
    const catalog = (await response.json()) as AgentCatalog;
    await route.fulfill({
      response,
      json: { ...catalog, agents: catalog.agents.filter((agent) => agent.source !== 'registry') },
    });
  });
}
