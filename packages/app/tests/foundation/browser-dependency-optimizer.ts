import { stripVTControlCharacters } from 'node:util';
import type { Logger, Plugin } from 'vite';
import type { Vitest } from 'vitest/node';

const OPTIMIZED = /(?:new )?dependenc(?:y|ies) optimized: (.+)$/;
const RELOADING = /optimized dependencies changed\. reloading/;

function describeDependencyReload(dependencies: readonly string[]): string {
  const named =
    dependencies.length > 0 ? `: ${dependencies.join(', ')}` : ', which the Vite log above names';
  return [
    `The browser tier needed dependencies outside its initial bundle${named}.`,
    'Vite bundled them mid-run and reloaded the page, which can fail, hang or rerun tests for no product reason.',
    'Vitest scans every browser test and setup file for dependencies when it starts. It cannot see an import whose specifier is computed, or one that a transform adds.',
    'Add the ID that this message names to optimizeDeps.include in packages/app/vitest.browser.config.ts.',
  ].join('\n');
}

export function dependencyReloadGuard(): Plugin {
  let vitest: Vitest | undefined;
  let discovered: string[] = [];
  const observe = (message: string) => {
    const text = stripVTControlCharacters(message);
    const optimized = OPTIMIZED.exec(text);
    if (optimized?.[1]) {
      for (const name of optimized[1].split(', ')) {
        if (!discovered.includes(name)) discovered.push(name);
      }
    }
    if (!RELOADING.test(text)) return;
    const reload = new Error(describeDependencyReload(discovered));
    discovered = [];
    if (vitest === undefined) throw reload;
    vitest.state.catchError(reload, 'Unhandled Error');
  };
  return {
    name: 'ok:browser-dependency-reload-guard',
    configureVitest(context) {
      vitest = context.vitest;
    },
    configResolved(config) {
      const logger: Logger = config.logger;
      const info = logger.info.bind(logger);
      const warn = logger.warn.bind(logger);
      logger.info = (message, options) => {
        info(message, options);
        observe(message);
      };
      logger.warn = (message, options) => {
        warn(message, options);
        observe(message);
      };
    },
  };
}
