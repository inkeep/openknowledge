import { homedir } from 'node:os';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { cloudMcpUrl } from '@inkeep/openknowledge-core/cloud-constants';
import { requestCloudTokenResult } from '@inkeep/openknowledge-core/cloud-token-client';
import { type AgentBrain, cloudAgentBrainId } from '../../shared/agent-host.ts';

export const BRAIN_STAYS_AWAKE_MS = 60_000;
const WAKE_TIMEOUT_MS = 30_000;

export function createBrainWake(
  latest: () => Pick<AgentBrain, 'key' | 'cloudMcpResource'>,
  log: { debug(data: object, message: string): void },
  requestToken: typeof requestCloudTokenResult = requestCloudTokenResult,
  send: typeof fetch = fetch,
): () => Promise<void> {
  let wokenAt = Number.NEGATIVE_INFINITY;
  return async () => {
    const brain = latest();
    const brainId = cloudAgentBrainId(brain);
    const resource = brain.cloudMcpResource;
    if (brainId === undefined || resource === undefined) return;
    if (performance.now() - wokenAt < BRAIN_STAYS_AWAKE_MS) return;
    wokenAt = performance.now();
    try {
      const token = await requestToken(homedir(), resource, { env: {} });
      if (token.kind !== 'token') return;
      const response = await send(cloudMcpUrl(resource), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          [CONNECTION_TYPE_HEADER]: 'desktop_acp_mcp',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'exec', arguments: { brain: brainId, command: 'true' } },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
      });
      const answer = await response.text();
      if (!response.ok || answer.includes('"isError":true'))
        log.debug(
          { status: response.status, brainKey: brain.key },
          'brain refused the command that wakes it',
        );
    } catch (err) {
      log.debug({ err, brainKey: brain.key }, 'brain not woken ahead of the first command');
    }
  };
}
