import { type ExecFileException, execFile } from 'node:child_process';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';
import { getLogger } from './logger.ts';

const log = getLogger('handoff');

export const INSTALLED_AGENTS_SCHEMES = ['claude', 'codex', 'cursor'] as const;
export type InstalledAgentScheme = (typeof INSTALLED_AGENTS_SCHEMES)[number];

export const INSTALLED_AGENTS_CACHE_TTL_MS = 60_000;
const INSTALLED_AGENTS_PROBE_TIMEOUT_MS = 2000;

const MACOS_APP_NAMES: Record<InstalledAgentScheme, ReadonlyArray<string>> = {
  claude: ['Claude'],
  codex: ['Codex'],
  cursor: ['Cursor'],
};

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  opts: { timeout?: number; encoding?: BufferEncoding; windowsHide?: boolean },
  cb: (err: (Error & { code?: number | string }) | null, stdout: string, stderr: string) => void,
) => void;

interface InstalledAgentsProbeDeps {
  probe: (scheme: InstalledAgentScheme) => Promise<boolean>;
  now?: () => number;
  ttlMs?: number;
}

type CacheEntry =
  | { status: 'resolved'; installed: boolean; expiresAt: number }
  | { status: 'inflight'; promise: Promise<boolean> };

export function createInstalledAgentsProbe(deps: InstalledAgentsProbeDeps): {
  probeAll: () => Promise<Partial<Record<InstalledAgentScheme, boolean>>>;
  probeWithCache: (scheme: InstalledAgentScheme) => Promise<boolean>;
} {
  const cache = new Map<InstalledAgentScheme, CacheEntry>();
  const now = deps.now ?? Date.now;
  const ttl = deps.ttlMs ?? INSTALLED_AGENTS_CACHE_TTL_MS;

  async function probeWithCache(scheme: InstalledAgentScheme): Promise<boolean> {
    const cached = cache.get(scheme);
    if (cached?.status === 'resolved' && cached.expiresAt > now()) {
      return cached.installed;
    }
    if (cached?.status === 'inflight') {
      return cached.promise;
    }
    const promise = (async () => {
      try {
        const installed = await deps.probe(scheme);
        cache.set(scheme, { status: 'resolved', installed, expiresAt: now() + ttl });
        return installed;
      } catch (error) {
        cache.delete(scheme);
        throw error;
      }
    })();
    cache.set(scheme, { status: 'inflight', promise });
    return promise;
  }

  async function probeAll(): Promise<Partial<Record<InstalledAgentScheme, boolean>>> {
    const answers = await Promise.all(
      INSTALLED_AGENTS_SCHEMES.map((scheme) =>
        probeWithCache(scheme).then(
          (installed) => [[scheme, installed] as const],
          (err: unknown) => {
            log.warn({ err, scheme }, 'could not check whether an agent app is installed');
            return [];
          },
        ),
      ),
    );
    return Object.fromEntries(answers.flat());
  }

  return { probeAll, probeWithCache };
}

export function createOsProbe(
  platform: NodeJS.Platform,
  exec: ExecFileLike = execFile as ExecFileLike,
): (scheme: InstalledAgentScheme) => Promise<boolean> {
  return (scheme) => {
    if (platform === 'darwin') return probeMacOs(scheme, exec);
    if (platform === 'win32') return probeWindows(scheme, exec);
    return probeLinux(scheme, exec);
  };
}

export function lookupAnswered(
  err: ExecFileException | null,
  tool: 'xdg-mime' | 'osascript' | 'reg',
): boolean {
  return (
    err === null || typeof err.code === 'number' || (tool === 'xdg-mime' && err.code === 'ENOENT')
  );
}

function probeMacOs(scheme: InstalledAgentScheme, exec: ExecFileLike): Promise<boolean> {
  const candidates = MACOS_APP_NAMES[scheme];
  function tryCandidate(appName: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
      exec(
        'osascript',
        ['-e', `id of app "${appName}"`],
        withHiddenWindowsConsole({
          timeout: INSTALLED_AGENTS_PROBE_TIMEOUT_MS,
          encoding: 'utf-8',
        }),
        (err, stdout) => {
          if (lookupAnswered(err, 'osascript')) resolve(err === null && stdout.trim().length > 0);
          else reject(err);
        },
      );
    });
  }
  return (async () => {
    for (const candidate of candidates) {
      if (await tryCandidate(candidate)) return true;
    }
    return false;
  })();
}

function probeWindows(scheme: InstalledAgentScheme, exec: ExecFileLike): Promise<boolean> {
  return new Promise((resolve, reject) => {
    exec(
      'reg',
      ['query', `HKCR\\${scheme}`, '/ve'],
      withHiddenWindowsConsole({
        timeout: INSTALLED_AGENTS_PROBE_TIMEOUT_MS,
        encoding: 'utf-8',
      }),
      (err) => {
        if (lookupAnswered(err, 'reg')) resolve(err === null);
        else reject(err);
      },
    );
  });
}

function probeLinux(scheme: InstalledAgentScheme, exec: ExecFileLike): Promise<boolean> {
  return new Promise((resolve, reject) => {
    exec(
      'xdg-mime',
      ['query', 'default', `x-scheme-handler/${scheme}`],
      withHiddenWindowsConsole({
        timeout: INSTALLED_AGENTS_PROBE_TIMEOUT_MS,
        encoding: 'utf-8',
      }),
      (err, stdout) => {
        if (lookupAnswered(err, 'xdg-mime')) resolve(err === null && stdout.trim().length > 0);
        else reject(err);
      },
    );
  });
}
