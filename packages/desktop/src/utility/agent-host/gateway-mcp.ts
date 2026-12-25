import { join } from 'node:path';
import { currentDesktopProduct, resolveDesktopProductName } from '@inkeep/openknowledge-core';
import { desktopResourceExists } from '@inkeep/openknowledge-core/brain-discovery';
import {
  type ChatGatewayClaim,
  mintChatGatewayToken,
} from '@inkeep/openknowledge-core/cloud-token-client';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  confirmLiveGateway,
  desktopGatewayExpectation,
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  ossGatewayExpectation,
  readOssServeBuild,
} from '@inkeep/openknowledge-core/server';
import { assessLockHolder, verdictHoldsLock } from '@inkeep/openknowledge-server';
import type { AgentBrain } from '../../shared/agent-host.ts';

export interface GatewayMcp {
  readonly url: string;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
}

export async function gatewayMcpFor(
  brain: Pick<AgentBrain, 'cli'>,
  chat: ChatGatewayClaim,
  paths: BackgroundHostPaths | null = currentDesktopProduct().backgroundHost
    ? backgroundHostPaths(currentDesktopProduct())
    : null,
  platform: NodeJS.Platform = process.platform,
): Promise<GatewayMcp | null> {
  if (paths === null) return null;
  const { OK_BRAIN: selector, OK_BRAIN_ID: brainId } = brain.cli.pin;
  const live = await confirmLiveGateway(paths, {
    client: 'cli',
    expectation:
      resolveDesktopProductName() === 'oss'
        ? desktopResourceExists(join(process.resourcesPath, 'app.asar'))
          ? ossGatewayExpectation(process.resourcesPath, process.env.OK_CLOUD_ORIGIN)
          : desktopGatewayExpectation(
              readOssServeBuild(join(__dirname, '..')),
              process.env.OK_CLOUD_ORIGIN,
            )
        : undefined,
    version: 'agent-host',
    timeoutMs: 1_000,
    lock: { assess: assessLockHolder, holds: verdictHoldsLock },
  });
  if (!live) return null;
  const { discovery, token } = live;
  return {
    url: new URL('/mcp', discovery.url).toString(),
    headers: [
      {
        name: 'authorization',
        value: `Bearer ${platform === 'win32' ? token : mintChatGatewayToken(token, chat)}`,
      },
      ...(selector ? [{ name: GATEWAY_BRAIN_HEADER, value: encodeURIComponent(selector) }] : []),
      ...(brainId ? [{ name: GATEWAY_BRAIN_ID_HEADER, value: encodeURIComponent(brainId) }] : []),
    ],
  };
}
