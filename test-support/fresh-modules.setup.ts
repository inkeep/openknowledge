import { vi } from 'vitest';

function snapshot() {
  const env = { ...process.env };
  const cwd = process.cwd();
  const mask = process.umask(0o777);
  process.umask(mask);
  const exitCode = process.exitCode;
  const listeners = new Map(process.eventNames().map((name) => [name, process.rawListeners(name)]));
  return () => {
    for (const name of process.eventNames()) {
      for (const listener of process.rawListeners(name)) {
        if (listeners.get(name)?.includes(listener)) continue;
        process.off(name, listener as (...args: unknown[]) => void);
        if (name === 'exit') Reflect.apply(listener, process, [0]);
      }
    }
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    process.chdir(cwd);
    process.umask(mask);
    process.exitCode = exitCode;
    for (const name of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
      if (name === 'VITEST_POOL_ID' || name === 'VITEST_WORKER_ID') continue;
      const value = env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

const reset = Symbol.for('ok.test.resetWorker');
const globals = Symbol.for('ok.test.resetGlobals');
const worker = process as NodeJS.Process & { [reset]?: () => void; [globals]?: () => void };
if (worker[reset]) worker[reset]();
else worker[reset] = snapshot();
worker[globals]?.();
