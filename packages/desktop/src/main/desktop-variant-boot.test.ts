import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  DESKTOP_PRODUCTS,
  INSTALLED_DESKTOP_PRODUCT_NAMES,
  type InstalledDesktopProductName,
} from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { VariantBootObservation } from './desktop-variant-boot.test-helper.ts';

const helperModule = new URL('./desktop-variant-boot.test-helper.ts', import.meta.url).href;

type PreloadGroup = 'core and TypeScript' | 'app host and IPC handlers';
type PreloadTermination = {
  elapsedMs: number;
  code: number | null;
  signal: NodeJS.Signals | null;
};
type PreloadObservations = {
  spawnMs?: number;
  importsConfirmedMs?: number;
  exit?: PreloadTermination;
  close?: PreloadTermination;
  error?: { elapsedMs: number; kind: 'abort' | 'child error' };
};
type Preload = {
  group: PreloadGroup;
  startedAt: number;
  observations: PreloadObservations;
};

const variantBootSuite = describe('packaged desktop variant main-process bootstrap', () => {
  let compileCache = '';
  const preloadLifetime = new AbortController();
  const preloadCloses: Promise<void>[] = [];
  const preloadMarker = '\u001eok-desktop-variant-preload-complete';
  const framedPreloadMarker = `${preloadMarker}\n`;
  let lastPreload: Preload | undefined;

  const bootEnv = (home: string) => ({
    HOME: home,
    USERPROFILE: home,
    NODE_ENV: 'production',
    OPENKNOWLEDGE_LOG_LEVEL: 'error',
    NODE_COMPILE_CACHE: compileCache,
  });

  beforeAll(() => {
    compileCache = mkdtempSync(join(tmpdir(), 'ok-variant-boot-compile-cache-'));
  });

  function warm(group: PreloadGroup, ...imports: string[]) {
    const preload: Preload = { group, startedAt: performance.now(), observations: {} };
    lastPreload = preload;
    const elapsedMs = () => Math.round(performance.now() - preload.startedAt);
    const execution = promisify(execFile)(
      process.execPath,
      [
        '--conditions=development',
        ...imports.flatMap((id) => ['--import', id]),
        '-e',
        `require('node:module').flushCompileCache(); console.log(${JSON.stringify(preloadMarker)})`,
      ],
      {
        cwd: import.meta.dirname,
        env: bootEnv(compileCache),
        signal: preloadLifetime.signal,
      },
    );
    const { child } = execution;
    child.once('spawn', () => {
      preload.observations.spawnMs = elapsedMs();
    });
    child.on('error', (error) => {
      preload.observations.error ??= {
        elapsedMs: elapsedMs(),
        kind: error.name === 'AbortError' ? 'abort' : 'child error',
      };
    });
    child.once('exit', (code, signal) => {
      preload.observations.exit = { elapsedMs: elapsedMs(), code, signal };
    });
    const { stdout } = child;
    if (stdout) {
      let matched = 0;
      const observeImports = (chunk: string) => {
        for (const character of chunk) {
          if (character === framedPreloadMarker[matched]) {
            matched += 1;
            if (matched === framedPreloadMarker.length) {
              preload.observations.importsConfirmedMs = elapsedMs();
              stdout.off('data', observeImports);
              child.kill('SIGKILL');
              return;
            }
          } else {
            matched = character === framedPreloadMarker[0] ? 1 : 0;
          }
        }
      };
      stdout.on('data', observeImports);
      stdout.once('close', () => stdout.off('data', observeImports));
    }
    preloadCloses.push(
      new Promise((resolve) => {
        child.once('close', (code, signal) => {
          preload.observations.close = { elapsedMs: elapsedMs(), code, signal };
          resolve();
        });
      }),
    );
    return execution.catch((error: unknown) => {
      if (preload.observations.importsConfirmedMs === undefined) throw error;
    });
  }

  beforeAll(() => {
    return warm('core and TypeScript', '@inkeep/openknowledge-core', 'typescript');
  });

  beforeAll(() => {
    return warm(
      'app host and IPC handlers',
      './background/client/app-host.ts',
      './ipc-handlers.ts',
    );
  });

  afterAll(async () => {
    const result = variantBootSuite.suite?.result;
    const failedPreload =
      result?.state === 'fail' && result.hooks?.beforeAll === 'run' ? lastPreload : undefined;
    let beforeAbort: string | undefined;
    if (failedPreload) {
      const { group, startedAt, observations } = failedPreload;
      beforeAbort = JSON.stringify({
        group,
        elapsedMs: Math.round(performance.now() - startedAt),
        spawnMs: observations.spawnMs ?? 'unobserved',
        importsConfirmedMs: observations.importsConfirmedMs ?? 'unobserved',
        exit: observations.exit ?? 'unobserved',
        close: observations.close ?? 'unobserved',
        error: observations.error ?? 'unobserved',
      });
      failedPreload.observations = {};
    }
    preloadLifetime.abort();
    if (beforeAbort !== undefined) {
      console.error(`[desktop-variant-boot] preload before teardown abort ${beforeAbort}`);
    }
    await Promise.all(preloadCloses);
    if (failedPreload && Object.keys(failedPreload.observations).length > 0) {
      console.error(
        `[desktop-variant-boot] preload after teardown abort ${JSON.stringify({
          group: failedPreload.group,
          ...failedPreload.observations,
        })}`,
      );
    }
    rmSync(compileCache, { recursive: true, force: true });
  });

  test.for(INSTALLED_DESKTOP_PRODUCT_NAMES)(
    '%s starts its background host and installs shell windows and landing without crashing',
    { timeout: 30_000 },
    async (variant: InstalledDesktopProductName, { signal, onTestFailed, onTestFinished }) => {
      const home = mkdtempSync(join(tmpdir(), `ok-variant-boot-${variant}-`));
      const lifetime = new AbortController();
      let stdout = '';
      let stderr = '';
      let spawnError: Error | null = null;
      let exitInfo: { code: number | null; terminationSignal: NodeJS.Signals | null } | null = null;
      let joined: Promise<{
        code: number | null;
        terminationSignal: NodeJS.Signals | null;
        spawnError: Error | null;
      }> = Promise.resolve({ code: null, terminationSignal: null, spawnError: null });

      onTestFailed(() => {
        console.error(
          `[desktop-variant-boot] variant=${variant} exit=${JSON.stringify(exitInfo)} spawnError=${spawnError ? spawnError.message : 'none'}\nstdout=${stdout}\nstderr=${stderr}`,
        );
      });
      onTestFinished(async () => {
        lifetime.abort();
        await joined;
        rmSync(home, { recursive: true, force: true });
      });

      const program = `
        process.stdin.on('end', () => process.exit(1));
        process.stdin.resume();
        const { runDesktopVariantBoot } = await import(${JSON.stringify(helperModule)});
        const observation = await runDesktopVariantBoot(${JSON.stringify(variant)}, process.env.HOME);
        process.stdout.write(JSON.stringify(observation) + '\\n');
      `;

      const child = spawn(
        process.execPath,
        ['--conditions=development', '--input-type=module', '-e', program],
        {
          cwd: home,
          env: bootEnv(home),
          stdio: ['pipe', 'pipe', 'pipe'],
          signal: AbortSignal.any([signal, lifetime.signal]),
          killSignal: 'SIGKILL',
        },
      );

      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.endsWith('\n')) child.kill('SIGKILL');
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        spawnError = error;
      });

      joined = new Promise((resolve) => {
        child.once('close', (code, terminationSignal) => {
          exitInfo = { code, terminationSignal };
          resolve({ code, terminationSignal, spawnError });
        });
      });

      expect(await joined, `variant=${variant}\nstderr:\n${stderr}\nstdout:\n${stdout}`).toEqual({
        code: null,
        terminationSignal: 'SIGKILL',
        spawnError: null,
      });

      const observation = JSON.parse(stdout) as VariantBootObservation;
      expect(observation).toEqual({
        variant,
        agentHostCreated: true,
        personalSettingsHasDeviceAuthority: true,
        backgroundHostChannel: variant,
        receiveIconQuitsCalled: true,
        protocolScheme: DESKTOP_PRODUCTS[variant].protocolScheme,
        protocolCloudProjects: true,
        shellWindowMainInstalled: true,
        landingInstalled: true,
      });
    },
  );
});
