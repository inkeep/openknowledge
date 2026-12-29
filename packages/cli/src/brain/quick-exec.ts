import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  backgroundHostPaths,
  chatGatewayBearer,
  DESKTOP_PRODUCTS,
  inspectLiveGateway,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/background-host/relay-client';
import type { DesktopProduct } from '@inkeep/openknowledge-core/constants/product';
import {
  type ForwardedToolCall,
  forwardedAnswer,
  mayHaveRunFailure,
  toolCallRequest,
} from '@inkeep/openknowledge-server/brain-forwarding';
import pkg from '../../package.json' with { type: 'json' };
import type { LiveGateway } from '../background-host/host/gateway-client.ts';
import { lightLockCheck } from '../background-host/light-lock-check.ts';
import { environmentProxies } from '../environment-proxy-addresses.ts';
import type { OutputFormat } from '../output-format.ts';
import { type BrainIo, emptyWriteNotice, printExecAnswer } from './exec-output.ts';
import { gatewayProbeTimeout } from './gateway-probe.ts';
import type { SentCall } from './gateway-route.ts';
import { cliScope, gatewayScopeHeaders } from './gateway-scope.ts';
import { EXIT } from './generator/exit.ts';
import { cliClientInfo, resolveAgentIdentity } from './identity.ts';
import { object } from './object.ts';
import { pinnedEnv, retiredPinsSet } from './pins.ts';
import type { PlainExec } from './plain-exec.ts';
import { assertRequestSize, readTextStdin, stdinMayHoldText } from './stdin.ts';

export interface StartedExec {
  readonly stdin: AsyncIterable<Uint8Array>;
  readonly sent?: SentExec;
}

export interface SentExec extends SentCall {
  readonly unreported: (error: unknown) => number;
}

function plainResult(text: string): Record<string, unknown> | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!object(payload) || !object(payload.result)) return undefined;
  const answer = forwardedAnswer('exec', payload.result);
  if (!object(answer) || answer.isError === true || !object(answer.structuredContent))
    return undefined;
  const { error, filesRead } = answer.structuredContent;
  return error === undefined && (!Array.isArray(filesRead) || filesRead.length === 0)
    ? answer.structuredContent
    : undefined;
}

async function liveGateway(
  product: DesktopProduct,
  env: NodeJS.ProcessEnv,
): Promise<LiveGateway | undefined> {
  const home = homedir();
  const state = await inspectLiveGateway(backgroundHostPaths(product, home), {
    client: 'cli',
    version: pkg.version,
    timeoutMs: gatewayProbeTimeout(env),
    lock: lightLockCheck(home),
  });
  if (state.kind !== 'live') return undefined;
  const { url, runtimeVersion, host } = state.discovery;
  return { url, token: state.token, version: runtimeVersion, host };
}

function quickProduct(env: NodeJS.ProcessEnv): DesktopProduct | undefined {
  const name = resolveDesktopProductName(env);
  const needsFullProgram =
    env.OK_NO_BACKGROUND_HOST === '1' ||
    env.OK_CLOUD_ORIGIN !== undefined ||
    environmentProxies(env).https ||
    retiredPinsSet(env).length > 0;
  return name === 'oss' || needsFullProgram ? undefined : DESKTOP_PRODUCTS[name];
}

async function prepare(
  { brain, cwd, summary, workdir, command }: PlainExec,
  text: Promise<string> | undefined,
  product: DesktopProduct,
  env: NodeJS.ProcessEnv,
) {
  const stdin = await text;
  const call: ForwardedToolCall = {
    tool: 'exec',
    arguments: {
      ...(brain === undefined ? {} : { brain }),
      ...(summary === undefined ? {} : { summary }),
      ...(workdir === undefined ? {} : { cwd: workdir }),
      command,
      attachImages: false,
      ...(stdin === undefined ? {} : { stdin }),
    },
    client: cliClientInfo(env, pkg.version),
    identity: resolveAgentIdentity(env, 'cli'),
    signal: new AbortController().signal,
    readOnly: false,
  };
  assertRequestSize(call);
  const { project, projectId } = pinnedEnv(env, brain);
  const scope = gatewayScopeHeaders(cliScope(resolve(cwd ?? '.'), env), project, projectId);
  const gateway = await liveGateway(product, env);
  return (
    gateway && {
      gateway,
      request: toolCallRequest(
        new URL('/mcp', gateway.url).toString(),
        { authorization: `Bearer ${chatGatewayBearer(gateway.token, env)}`, ...scope },
        call,
      ),
    }
  );
}

export async function quickExec(
  exec: PlainExec,
  io: BrainIo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number | StartedExec | undefined> {
  const product = quickProduct(env);
  if (product === undefined) return undefined;
  const text = exec.stdin ? readTextStdin(process.stdin) : undefined;
  const unsent: StartedExec = {
    stdin: (async function* () {
      yield Buffer.from((await text) ?? '');
    })(),
  };
  const prepared = await prepare(exec, text, product, env).catch(() => undefined);
  if (prepared === undefined) return unsent;

  const answer = fetch(prepared.request);
  const sent: StartedExec = {
    ...unsent,
    sent: {
      gateway: prepared.gateway,
      outcome: () => answer,
      unreported: (error) => unreported(error, exec.format, io),
    },
  };
  const result = await answer
    .then(async (response) =>
      response.ok ? plainResult(await response.clone().text()) : undefined,
    )
    .catch(() => undefined);
  if (result === undefined) return sent;
  const exit = printExecAnswer(result, exec.format, io);
  const notice = !exec.stdin && stdinMayHoldText() ? emptyWriteNotice(result) : undefined;
  if (notice !== undefined) io.err(notice);
  return exit;
}

function unreported(error: unknown, format: OutputFormat, io: BrainIo): number {
  const code = 'local-request-interrupted';
  const failure = mayHaveRunFailure(
    'command',
    `The answer of the background process could not be shown: ${error instanceof Error ? error.message : String(error)}`,
  );
  return printExecAnswer({ error: { code, ...failure } }, format, io, {
    refusal: { code: EXIT.service, message: `${code}: ${failure.message}`, hint: undefined },
  });
}
