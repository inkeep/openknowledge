import { readFileSync } from 'node:fs';
import { release } from 'node:os';
import type { CodexSandboxNetwork } from '@inkeep/openknowledge-server';
import { getTomlConfigEngine } from '../native/toml-config-engine.ts';
import { isObject } from '../utils/is-object.ts';
import { resolveCodexConfigPath } from './editors.ts';

const FIRST_WINDOWS_BUILD_WITH_MXC = 26_100;

interface CodexSandboxNetworkOptions {
  readonly platform?: NodeJS.Platform;
  readonly osRelease?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function tableOf(value: unknown): Readonly<Record<string, unknown>> {
  return isObject(value) ? value : {};
}

function savedCodexConfig(path: string): Readonly<Record<string, unknown>> {
  try {
    return getTomlConfigEngine().parseToObject(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

export function codexSandboxNetwork({
  platform = process.platform,
  osRelease = release(),
  env,
}: CodexSandboxNetworkOptions = {}): CodexSandboxNetwork {
  if (platform !== 'win32') return 'proxied';
  const config = savedCodexConfig(resolveCodexConfigPath(env === undefined ? {} : { env }));
  const { sandbox, allow_mxc: mxcAllowed } = tableOf(config.windows);
  const { prefer_mxc: mxcPreferred, network_proxy: networkProxy } = tableOf(config.features);
  const { allow_local_binding: opensPorts } = tableOf(networkProxy);
  const mxcCanRun =
    Number(osRelease.split('.')[2]) >= FIRST_WINDOWS_BUILD_WITH_MXC &&
    mxcAllowed !== false &&
    mxcPreferred !== false &&
    opensPorts !== false;
  if (mxcCanRun) return 'proxied-in-mxc';
  return sandbox === 'unelevated' ? 'untouched' : 'proxied';
}
