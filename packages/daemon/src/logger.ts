import { getLogger, knownLogLevel } from '@inkeep/openknowledge-server/runtime-logger';
import type { DestinationStream } from 'pino';
import pino from 'pino';

export interface DaemonLogger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

function serverLogger(name: string): DaemonLogger {
  const log = getLogger(name);
  return {
    debug: (obj, msg = '') => log.debug(obj, msg),
    info: (obj, msg = '') => log.info(obj, msg),
    warn: (obj, msg = '') => log.warn(obj, msg),
    error: (obj, msg = '') => log.error(obj, msg),
  };
}

function resolveLevel(): string {
  return (
    knownLogLevel(process.env.LOG_LEVEL) ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info')
  );
}

export function createDaemonLogger(
  name: string,
  opts?: { level?: string; destination?: DestinationStream },
): DaemonLogger {
  if (opts === undefined) return serverLogger(name);
  const options = { name, level: opts.level ?? resolveLevel() };
  const instance = opts.destination === undefined ? pino(options) : pino(options, opts.destination);
  return {
    debug: (obj, msg) => instance.debug(obj, msg),
    info: (obj, msg) => instance.info(obj, msg),
    warn: (obj, msg) => instance.warn(obj, msg),
    error: (obj, msg) => instance.error(obj, msg),
  };
}

const cache = new Map<string, DaemonLogger>();

export function getDaemonLogger(name: string): DaemonLogger {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;
  const logger = createDaemonLogger(name);
  cache.set(name, logger);
  return logger;
}
