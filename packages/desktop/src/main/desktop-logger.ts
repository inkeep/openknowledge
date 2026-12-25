import { fsyncSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import pino from 'pino';

export function desktopLogDirectory(): string {
  return join(openKnowledgeUserHomeDir(), 'logs');
}
const MAX_AGE_DAYS = 7;
const MAX_DIR_SIZE_BYTES = 45 * 1024 * 1024;
const MAX_UNWRITTEN_BYTES = 1024 * 1024;

const REDACT_PATHS = [
  'authorization',
  'password',
  'token',
  'apiKey',
  'secret',
  '*.authorization',
  '*.password',
  '*.token',
  '*.apiKey',
  '*.secret',
];

function resolveLogLevel(): string {
  const envLevel = process.env.OPENKNOWLEDGE_LOG_LEVEL ?? process.env.LOG_LEVEL;
  if (envLevel) {
    const allowed = ['fatal', 'error', 'warn', 'info', 'debug'];
    const normalized = envLevel.toLowerCase();
    if (allowed.includes(normalized)) return normalized;
  }
  if (process.env.NODE_ENV === 'test') return 'silent';
  return 'info';
}

function todayDateString(): string {
  return new Date().toISOString().slice(0, 10);
}

function pruneLogsDir(dir: string): void {
  try {
    const now = Date.now();
    const maxAge = MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.log') || /\.log\.\d+$/.test(f))
      .map((f) => {
        try {
          const stat = statSync(join(dir, f));
          return { name: f, mtime: stat.mtimeMs, size: stat.size };
        } catch {
          return null;
        }
      })
      .filter(Boolean) as { name: string; mtime: number; size: number }[];

    for (const f of files) {
      if (now - f.mtime > maxAge) {
        try {
          unlinkSync(join(dir, f.name));
        } catch {}
      }
    }

    const remaining = files
      .filter((f) => now - f.mtime <= maxAge)
      .sort((a, b) => a.mtime - b.mtime);

    let totalSize = remaining.reduce((sum, f) => sum + f.size, 0);
    for (const f of remaining) {
      if (totalSize <= MAX_DIR_SIZE_BYTES) break;
      try {
        unlinkSync(join(dir, f.name));
        totalSize -= f.size;
      } catch {}
    }
  } catch {}
}

const _isLauncher = !process.argv.some(
  (a) => a.includes('--content-dir') || a.includes('contentDir'),
);
const loggerName = 'desktop';
const logFileName = `${loggerName}.${todayDateString()}.log`;

let rootLogger: pino.Logger | undefined;
let rootLogFd: number | undefined;

function openLogDestination(): pino.DestinationStream {
  try {
    mkdirSync(desktopLogDirectory(), { recursive: true, mode: 0o700 });
    rootLogFd = openSync(join(desktopLogDirectory(), logFileName), 'a');
  } catch {
    return { write: () => {} };
  }
  const dest = pino.destination({
    dest: rootLogFd,
    sync: true,
    minLength: 1,
    maxLength: MAX_UNWRITTEN_BYTES,
  });
  dest.on('error', () => {});
  dest.on('drop', () => dest.flush());
  return dest;
}

function getRootLogger(): pino.Logger {
  if (rootLogger) return rootLogger;

  setTimeout(() => pruneLogsDir(desktopLogDirectory()), 5000);

  rootLogger = pino(
    {
      level: resolveLogLevel(),
      name: loggerName,
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      serializers: { err: pino.stdSerializers.err, error: pino.stdSerializers.err },
      base: { pid: process.pid, hostname: undefined, runtime: 'desktop' },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    openLogDestination(),
  );

  return rootLogger;
}

export interface DesktopLogger {
  info(data: Record<string, unknown>, message: string): void;
  warn(data: Record<string, unknown>, message: string): void;
  error(data: Record<string, unknown>, message: string): void;
  debug(data: Record<string, unknown>, message: string): void;
}

const loggerCache = new Map<string, DesktopLogger>();

export function getLogger(subsystem: string): DesktopLogger {
  const cached = loggerCache.get(subsystem);
  if (cached) return cached;

  const dl: DesktopLogger = {
    info: (data, msg) => getRootLogger().info({ subsystem, ...data }, msg),
    warn: (data, msg) => getRootLogger().warn({ subsystem, ...data }, msg),
    error: (data, msg) => getRootLogger().error({ subsystem, ...data }, msg),
    debug: (data, msg) => getRootLogger().debug({ subsystem, ...data }, msg),
  };

  loggerCache.set(subsystem, dl);
  return dl;
}

export function getRootDesktopLogger(): pino.Logger {
  return getRootLogger();
}

export function flushDesktopLogger(): void {
  if (rootLogFd === undefined) return;
  try {
    fsyncSync(rootLogFd);
  } catch {}
}
