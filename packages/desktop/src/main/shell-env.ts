import { isAbsolute } from 'node:path';
import { TOOL_FOLDER_VARIABLES, type ToolFolders } from '@inkeep/openknowledge-core';
import { cshLoginProbeArgs } from '@inkeep/openknowledge-core/handoff';
import { defaultSpawn } from './path-install.ts';

export interface ShellEnvLogger {
  event: (payload: Record<string, unknown> & { event: string }) => void;
}

const DEFAULT_LOGGER: ShellEnvLogger = {
  event: (payload) => console.info('[shell-env]', payload),
};

const MARK = '<<OK-AUTH-SOCK>>';
const MARK_SPLIT_BY_QUOTES = '<""<OK-AUTH-SOCK>>';

type LoginShellRead =
  | { readonly ok: true; readonly shell: string; readonly values: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly shell: string; readonly details: Record<string, unknown> };

export interface HarvestLoginShellOpts {
  env?: Record<string, string | undefined>;
  platform?: string;
  spawn?: typeof defaultSpawn;
  logger?: ShellEnvLogger;
  timeoutMs?: number;
}

const READ_COMMAND = `/bin/sh -c 'printf %s "${['SSH_AUTH_SOCK', ...TOOL_FOLDER_VARIABLES]
  .map((variable) => `${MARK_SPLIT_BY_QUOTES}${variable}=\${${variable}-}`)
  .join('')}${MARK_SPLIT_BY_QUOTES}"'`;

function markedValues(stdout: string): ReadonlyMap<string, string> {
  return new Map(
    stdout
      .split(MARK)
      .slice(1, -1)
      .flatMap((part) => {
        const equals = part.indexOf('=');
        return equals === -1 ? [] : [[part.slice(0, equals), part.slice(equals + 1).trim()]];
      }),
  );
}

async function readLoginShell(
  opts: HarvestLoginShellOpts,
  platform: string,
): Promise<LoginShellRead> {
  const env = opts.env ?? process.env;
  const shell = env.SHELL ?? (platform === 'linux' ? '/bin/bash' : '/bin/zsh');
  const spawn = opts.spawn ?? defaultSpawn;
  try {
    const args = cshLoginProbeArgs(shell, 'interactive-login', READ_COMMAND) ?? [
      '-ilc',
      READ_COMMAND,
    ];
    // oxlint-disable-next-line ok/require-windowshide-on-spawn -- injected command-runner seam; defaultSpawn owns child_process options
    const result = await spawn(shell, args, {
      timeoutMs: opts.timeoutMs ?? 5_000,
      env,
      hasAnswered: (stdout) => markedValues(stdout).size > TOOL_FOLDER_VARIABLES.length,
    });
    const values = markedValues(result.stdout);
    if (values.size > 0) return { ok: true, shell, values };
    if (result.code !== 0 || result.timedOut) {
      return {
        ok: false,
        shell,
        details: {
          code: result.code,
          timedOut: result.timedOut ?? false,
          stderr: result.stderr.slice(0, 300),
        },
      };
    }
    return {
      ok: false,
      shell,
      details: { reason: 'marker-missing', stdout: result.stdout.slice(0, 300) },
    };
  } catch (err) {
    return {
      ok: false,
      shell,
      details: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

export interface LoginShellHarvest {
  readonly authSock: string | null;
  readonly toolFolders: ToolFolders;
}

export async function harvestLoginShell(
  opts: HarvestLoginShellOpts = {},
): Promise<LoginShellHarvest | null> {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') return null;
  const read = await readLoginShell(opts, platform);
  if (!read.ok) {
    (opts.logger ?? DEFAULT_LOGGER).event({
      event: 'shell-authsock-harvest-failed',
      shell: read.shell,
      ...read.details,
    });
    return null;
  }
  return {
    authSock: read.values.get('SSH_AUTH_SOCK') || null,
    toolFolders: Object.fromEntries(
      TOOL_FOLDER_VARIABLES.flatMap((variable) => {
        const folder = read.values.get(variable) ?? '';
        return isAbsolute(folder) ? [[variable, folder]] : [];
      }),
    ),
  };
}

export function applyHarvestedAuthSock(
  env: Record<string, string | undefined>,
  harvested: string | null,
  logger: ShellEnvLogger = DEFAULT_LOGGER,
): boolean {
  if (harvested === null || harvested === '' || harvested === env.SSH_AUTH_SOCK) {
    return false;
  }
  const previous = env.SSH_AUTH_SOCK ?? null;
  env.SSH_AUTH_SOCK = harvested;
  logger.event({ event: 'shell-authsock-harvested', from: previous, to: harvested });
  return true;
}
