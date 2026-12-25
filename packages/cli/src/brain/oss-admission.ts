import { homedir } from 'node:os';
import {
  DESKTOP_PRODUCTS,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';

export type OssAdmission = 'resolved' | 'unresolved';

export async function admitOssCli(
  entry: string,
  home: string,
  env: NodeJS.ProcessEnv,
): Promise<OssAdmission> {
  if (resolveDesktopProductName(env) !== 'oss') return 'resolved';
  const { applyOssServiceToEnv, coldOssOrigin, ossBuildFor, ossHostOrigin } = await import(
    './cli-install-kind.ts'
  );
  const build = ossBuildFor(entry);
  const [
    { backgroundHostPaths, desktopGatewayExpectation, GatewayConflictError, inspectLiveGateway },
    { assessLockHolder, verdictHoldsLock },
  ] = await Promise.all([
    import('@inkeep/openknowledge-core/server'),
    import('@inkeep/openknowledge-server/process-identity'),
  ]);
  const origin = ossHostOrigin(env);
  const expectation = desktopGatewayExpectation(build, origin);
  const state = await inspectLiveGateway(backgroundHostPaths(DESKTOP_PRODUCTS.oss, home), {
    client: 'cli',
    expectation,
    version: build.version,
    timeoutMs: 1000,
    lock: { assess: assessLockHolder, holds: verdictHoldsLock },
  });
  if (state.kind === 'live') {
    if (!state.owner) throw new GatewayConflictError();
    applyOssServiceToEnv(env, state.owner.service);
    return 'resolved';
  }
  if (state.kind !== 'none') return 'unresolved';
  env.OK_CLOUD_ORIGIN = coldOssOrigin(build, origin, expectation) ?? '';
  return 'resolved';
}

export async function admitOssProcess(): Promise<OssAdmission> {
  try {
    return await admitOssCli(process.argv[1] ?? '', homedir(), process.env);
  } catch (error) {
    const { GatewayConflictError } = await import('@inkeep/openknowledge-core/server');
    const message = error instanceof Error ? error.message : String(error);
    const { parseArgs } = await import('node:util');
    const { values } = parseArgs({
      args: process.argv.slice(2),
      strict: false,
      options: { json: { type: 'boolean' }, format: { type: 'string' } },
    });
    if (error instanceof GatewayConflictError && (values.json === true || values.format === 'json'))
      process.stdout.write(JSON.stringify({ error: { code: 'host-unverified', message } }) + '\n');
    else process.stderr.write(message + '\n');
    process.exit(69);
  }
}
