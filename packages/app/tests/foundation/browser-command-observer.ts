import { performance } from 'node:perf_hooks';
import { types } from 'node:util';
import {
  PlaywrightBrowserProvider,
  type PlaywrightProviderOptions,
} from '@vitest/browser-playwright';
import type { BrowserProviderOption, TestProject } from 'vitest/node';

const CAUSE_DEPTH = 8;

type ErrorLike = { message?: unknown; cause?: unknown };

function errorChain(error: unknown): string {
  const messages: string[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && messages.length < CAUSE_DEPTH) {
    const { message, cause } = (typeof current === 'object' ? current : {}) as ErrorLike;
    messages.push(typeof message === 'string' ? message : String(current));
    current = cause;
  }
  return messages.join(' <- caused by: ');
}

const COMMAND_OBSERVATION_MS = 5_000;

type PendingCommand = {
  id: number;
  command: string;
  file: string | null;
  sessionId: string;
  timeoutMs: number | null;
  startedMs: number;
  reported: boolean;
};

function observeBrowserCommands(project: TestProject, provider: PlaywrightBrowserProvider): void {
  const browser = project.browser;
  if (browser === undefined) throw new Error(`${project.name} has no browser command dispatcher`);
  const trigger = browser.triggerCommand;
  const dispatch = trigger.bind(browser);
  const close = provider.close;
  const pending = new Map<number, PendingCommand>();
  let sequence = 0;
  let active = true;
  let sampling = true;
  let sampledMs = performance.now();
  let diagnosticFailures = 0;

  function snapshot(command: PendingCommand, now: number) {
    return {
      id: command.id,
      command: command.command,
      file: command.file,
      sessionId: command.sessionId,
      timeoutMs: command.timeoutMs,
      wait: 'provider-result',
      elapsedMs: now - command.startedMs,
    };
  }

  function report(observation: Record<string, unknown>): void {
    try {
      project.vitest.logger.warn(
        `[browser-command] ${JSON.stringify({
          ...observation,
          ...('error' in observation ? { error: errorChain(observation.error) } : {}),
          ...(diagnosticFailures > 0 ? { diagnosticFailures } : {}),
        })}`,
      );
      diagnosticFailures = 0;
    } catch {
      diagnosticFailures++;
    }
  }

  function observeDelay(now: number): void {
    const expectedSampleMs = sampledMs + COMMAND_OBSERVATION_MS;
    const delayMs = now - expectedSampleMs;
    if (!sampling || pending.size === 0 || delayMs < COMMAND_OBSERVATION_MS) return;
    sampledMs = now;
    report({
      event: 'coordinator-delayed',
      method: 'timer-drift',
      expectedSampleMs,
      observedMs: now,
      delayMs,
      pending: [...pending.values()].map((command) => snapshot(command, now)),
    });
    for (const command of pending.values()) command.reported = true;
  }

  function flush(teardown = false): void {
    const now = performance.now();
    observeDelay(now);
    sampledMs = now;
    for (const command of pending.values()) {
      if (teardown || (!command.reported && now - command.startedMs >= COMMAND_OBSERVATION_MS)) {
        command.reported = true;
        report({
          event: teardown ? 'command-pending-at-close' : 'command-pending',
          ...snapshot(command, now),
        });
      }
    }
  }

  function finish(
    command: PendingCommand,
    outcome: 'fulfilled' | 'returned' | 'rejected' | 'threw',
    error?: unknown,
  ): void {
    if (!active) return;
    observeDelay(performance.now());
    pending.delete(command.id);
    if (command.reported || outcome === 'rejected' || outcome === 'threw') {
      report({
        event: 'command-settled',
        ...snapshot(command, performance.now()),
        outcome,
        ...(outcome === 'rejected' || outcome === 'threw' ? { error } : {}),
      });
    }
  }

  browser.triggerCommand = (name, context, ...args) => {
    const options: unknown = args.at(-1);
    const command: PendingCommand = {
      id: ++sequence,
      command: name,
      file: context.testPath ?? null,
      sessionId: context.sessionId,
      timeoutMs:
        typeof options === 'object' &&
        options !== null &&
        'timeout' in options &&
        typeof options.timeout === 'number'
          ? options.timeout
          : null,
      startedMs: performance.now(),
      reported: false,
    };
    if (pending.size === 0) sampledMs = command.startedMs;
    pending.set(command.id, command);
    try {
      const result = dispatch(name, context, ...args);
      if (types.isPromise(result)) {
        void Promise.prototype.then.call(
          result,
          () => finish(command, 'fulfilled'),
          (error: unknown) => finish(command, 'rejected', error),
        );
      } else {
        finish(command, 'returned');
      }
      return result;
    } catch (error) {
      finish(command, 'threw', error);
      throw error;
    }
  };
  const timer = setInterval(flush, COMMAND_OBSERVATION_MS);
  timer.unref();
  provider.close = async () => {
    flush(true);
    sampling = false;
    clearInterval(timer);
    try {
      return await close.call(provider);
    } finally {
      active = false;
      pending.clear();
      browser.triggerCommand = trigger;
      provider.close = close;
    }
  };
}

export function withCommandObservation(
  base: BrowserProviderOption<PlaywrightProviderOptions>,
): BrowserProviderOption<PlaywrightProviderOptions> {
  return {
    ...base,
    providerFactory(project) {
      const provider = base.providerFactory(project);
      if (!(provider instanceof PlaywrightBrowserProvider)) {
        throw new Error('withCommandObservation wraps only the Playwright provider');
      }
      observeBrowserCommands(project, provider);
      return provider;
    },
  };
}
