import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DESKTOP_PRODUCTS,
  INSTALLED_DESKTOP_PRODUCT_NAMES,
  type InstalledDesktopProductName,
} from '@inkeep/openknowledge-core';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { VariantBootObservation } from './desktop-variant-boot.test-helper.ts';
import { parseMainImports } from './main-facade-loader.test-helper.ts';

const indexPath = join(import.meta.dirname, 'index.ts');

async function bundleHelper(outDir: string): Promise<void> {
  await build({
    configFile: false,
    logLevel: 'warn',
    define: { __MAIN_IMPORTS__: JSON.stringify(await parseMainImports(indexPath)) },
    ssr: {
      noExternal: true,
      external: ['@inkeep/openknowledge-native-config'],
      resolve: { conditions: ['node', 'development'] },
    },
    build: {
      ssr: fileURLToPath(new URL('./desktop-variant-boot.test-helper.ts', import.meta.url)),
      outDir,
      target: 'node24',
      sourcemap: true,
      rolldownOptions: { output: { codeSplitting: false, entryFileNames: 'boot.mjs' } },
    },
  });
}

describe('packaged desktop variant main-process bootstrap', () => {
  let bundleDir = '';
  let bundling: Promise<void> | undefined;

  beforeAll(() => {
    bundleDir = mkdtempSync(join(import.meta.dirname, '../../node_modules/.ok-variant-boot-'));
    bundling = bundleHelper(bundleDir);
    return bundling;
  });

  afterAll(async () => {
    await Promise.allSettled([bundling]);
    rmSync(bundleDir, { recursive: true, force: true });
  });

  test.for(INSTALLED_DESKTOP_PRODUCT_NAMES)(
    '%s starts its background host, quits with an older one that is quit while the app is still starting, installs shell windows and landing, tells a loaded page that a program already reads its text by line, keeps the Mac window buttons centered after a page load, a zoom and full screen, and saves all windows once at Windows session end',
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

      const helperModule = pathToFileURL(join(bundleDir, 'boot.mjs')).href;
      const program = `
        process.stdin.on('end', () => process.exit(1));
        process.stdin.resume();
        const { runDesktopVariantBoot } = await import(${JSON.stringify(helperModule)});
        const observation = await runDesktopVariantBoot(${JSON.stringify(variant)}, process.env.HOME, ${JSON.stringify(indexPath)});
        process.stdout.write(JSON.stringify(observation) + '\\n');
      `;

      const child = spawn(
        process.execPath,
        ['--enable-source-maps', '--input-type=module', '-e', program],
        {
          cwd: home,
          env: {
            HOME: home,
            USERPROFILE: home,
            NODE_ENV: 'production',
            OPENKNOWLEDGE_LOG_LEVEL: 'error',
          },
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
        quitBeforeCloseGuard: { windows: 'agreed', appQuits: 1 },
        protocolScheme: DESKTOP_PRODUCTS[variant].protocolScheme,
        protocolCloudProjects: true,
        shellWindowMainInstalled: true,
        landingInstalled: true,
        windowsSaved: { whileAsking: [], atSessionEnd: [2] },
        accessibilityToldToLoadedPage: [{ screenReaderActive: false, textReadByLine: true }],
        macWindowButtonTops: { pageLoad: 19, zoom: 22, leaveFullScreen: 15 },
      });
    },
  );
});
