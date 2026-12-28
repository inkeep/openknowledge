import {
  LOOPBACK_VIA_SANDBOX_PROXY_ENV,
  LOOPBACK_VIA_SANDBOX_PROXY_MODES,
} from '@inkeep/openknowledge-core/cloud-token-client';
import type { AgentEnvironment } from './identity.ts';

export function windowsCodex(env: AgentEnvironment) {
  return (
    process.platform === 'win32' &&
    env[LOOPBACK_VIA_SANDBOX_PROXY_ENV] === LOOPBACK_VIA_SANDBOX_PROXY_MODES.codex
  );
}

export function gatewayProbeTimeout(env: AgentEnvironment) {
  return windowsCodex(env) ? 4_000 : 1_000;
}
