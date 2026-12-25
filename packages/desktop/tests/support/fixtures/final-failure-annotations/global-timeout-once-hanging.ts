import { existsSync } from 'node:fs';
import path from 'node:path';
import type { FullConfig, Reporter } from '@playwright/test/reporter';

const HANGING_POLL_MS = 20;

export default class GlobalTimeoutOnceHanging implements Reporter {
  private readonly armed: { readonly delay: number; readonly expire: () => void }[] = [];
  private readonly schedule = globalThis.setTimeout;
  private globalTimeout = 0;
  private hangBegan = '';

  constructor() {
    globalThis.setTimeout = new Proxy(this.schedule, {
      apply: (schedule, self, [callback, delay, ...args]) => {
        const timer = Reflect.apply(schedule, self, [callback, delay, ...args]);
        this.armed.push({
          delay,
          expire: () => {
            clearTimeout(timer);
            callback(...args);
          },
        });
        return timer;
      },
    });
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: FullConfig): void {
    this.globalTimeout = config.globalTimeout;
    this.hangBegan = path.join(config.projects[0].outputDir, 'hang-began');
  }

  onTestBegin(): void {
    if (existsSync(this.hangBegan)) this.passGlobalTimeout();
    else this.schedule(() => this.onTestBegin(), HANGING_POLL_MS).unref();
  }

  private passGlobalTimeout(): void {
    const now = performance.now.bind(performance);
    performance.now = () => now() + this.globalTimeout;
    this.armed
      .find(({ delay }) => delay > this.globalTimeout * 0.9 && delay <= this.globalTimeout)
      ?.expire();
  }
}
