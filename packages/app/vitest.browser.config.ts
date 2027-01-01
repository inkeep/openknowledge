import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import svgr from 'vite-plugin-svgr';
import { defineConfig, type ViteUserConfig } from 'vitest/config';
import { partByDuration } from '../../test-support/duration-sequencer.ts';
import { okVitestBase } from '../../test-support/vitest.base.ts';
import { mermaidLayoutPlugin } from './src/build/mermaid-layout-plugin.ts';
import { dependencyReloadGuard } from './tests/foundation/browser-dependency-optimizer.ts';
import { collectGarbageEveryFiftyFiles } from './tests/foundation/browser-garbage-collection.ts';
import { lazyLoadTargets } from './tests/foundation/browser-lazy-warmup.ts';
import { mouse } from './tests/foundation/browser-mouse.ts';
import {
  installNetworkGuard,
  LOOPBACK_ONLY_LAUNCH_ARGS,
  takeBlockedNetworkRequests,
} from './tests/foundation/browser-network-guard.ts';
import { endPageOverrides } from './tests/foundation/browser-page-overrides.ts';
import {
  servedPathsRequested,
  servePathBytes,
  stopServingPathBytes,
} from './tests/foundation/browser-path-bytes.ts';
import {
  cacheSourceModulesForRun,
  KEEP_MODULES_IN_MEMORY_LAUNCH_ARG,
  NO_COMPILED_CODE_CACHE_LAUNCH_ARG,
} from './tests/foundation/browser-source-cache.ts';
import { keepSourceMapsOnTheServerForRun } from './tests/foundation/browser-source-maps.ts';
import {
  readSystemClipboard,
  writeSystemClipboard,
} from './tests/foundation/browser-system-clipboard.ts';
import { buildAppStylesheet } from './tests/foundation/build-app-stylesheet.ts';
import { launcherStartup } from './tests/foundation/launcher-startup.ts';
import { sentryPageLoad } from './tests/foundation/sentry-page-load-command.ts';
import { RENDERER_DEDUPE } from './vite.dedupe.ts';
import { devDomFreeParserAliasPlugin } from './vite.parser.ts';
import { RENDERER_REACT_OPTIONS, rendererTransforms } from './vite.renderer-transforms.ts';
import { rendererShikiShimAliases } from './vite.shiki-shims.ts';
import { APP_SVGR_OPTIONS } from './vite.svgr.ts';

const srcDir = fileURLToPath(new URL('./src/', import.meta.url));
const appRoot = fileURLToPath(new URL('./', import.meta.url));

const MODULES_THE_REACT_COMPILER_SKIPS = [
  /[/\\]node_modules[/\\]/,
  /\.(?:test|test-helper)\.[cm]?[jt]sx?(?:$|\?)/,
  /[/\\]packages[/\\]app[/\\]tests[/\\]/,
  /[/\\]packages[/\\]app[/\\]src[/\\]test-utils[/\\]/,
  /[/\\]test-support[/\\]/,
];

export const APP_BROWSER_SETUP_FILES = [
  fileURLToPath(new URL('./tests/foundation/browser-setup.ts', import.meta.url)),
  fileURLToPath(new URL('./tests/foundation/keyed-file-change-retries.setup.ts', import.meta.url)),
];

const BROWSER_TEST_FILES = '**/*.browser.test.ts?(x)';
const TOUCH_BROWSER_TEST_FILES = '**/*.touch.browser.test.ts?(x)';
const FILES_THAT_CHECK_THE_CLIPBOARD = [
  'src/comments/CommentMarkdown.browser.test.tsx',
  'src/components/copy-while-reading.browser.test.ts',
  'src/components/notice-copy.browser.test.tsx',
  'src/components/ConnectingBanner.lifecycle.browser.test.tsx',
  'src/components/McpConsentDialog.browser.test.tsx',
  'src/components/SkillsTree.bulk-move.browser.test.tsx',
  'src/components/ui/base-toast.gestures.browser.test.tsx',
  'src/cloud-web/ThisMacBrainCard.browser.test.tsx',
  'src/cloud-web/ThisMacBrainList.browser.test.tsx',
  'src/lib/share/clipboard-adapter.browser.test.tsx',
  'src/components/publish/PageExportActions.browser.test.tsx',
  'src/editor/rename-focus-intent.browser.test.ts',
];
const INPUT_PROFILE_BROWSER_FILE =
  'src/components/acp/ThreadView.message-actions-input.browser.test.tsx';
const MOUSE_ONLY_BLINK_SETTINGS =
  'primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2';
const INPUT_PROFILE_BROWSER_INSTANCES = [
  {
    name: 'chromium-input-touchscreen-laptop',
    alsoRuns: ['src/comments/V1ThreadCard.touch.browser.test.tsx'],
    blinkSettings:
      'primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=2',
  },
  {
    name: 'chromium-input-phone',
    blinkSettings:
      'primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1',
  },
  {
    name: 'chromium-input-mouse-only',
    blinkSettings: MOUSE_ONLY_BLINK_SETTINGS,
  },
  {
    name: 'chromium-input-no-pointer',
    blinkSettings:
      'primaryPointerType=1,availablePointerTypes=1,primaryHoverType=1,availableHoverTypes=1',
  },
];
const WEBGL_BROWSER_FILES = [
  'src/components/TerminalPanel.webgl.browser.test.tsx',
  'src/components/SessionsHost.terminal-reload-screen.browser.test.tsx',
];
export const PARK_POINTER_SETUP_FILE = fileURLToPath(
  new URL('./tests/foundation/park-pointer.setup.ts', import.meta.url),
);
const BROWSER_TEST_EXCLUDES = [
  ...okVitestBase.test.exclude.filter((pattern) => pattern !== BROWSER_TEST_FILES),
  'public/excalidraw-assets/**',
  '.excalidraw-assets-staging-*',
];

function browserPlugins() {
  return [
    mermaidLayoutPlugin(),
    ...okVitestBase.plugins,
    dependencyReloadGuard(),
    cacheSourceModulesForRun(),
    keepSourceMapsOnTheServerForRun(),
    devDomFreeParserAliasPlugin(),
    svgr(APP_SVGR_OPTIONS),
    ...rendererTransforms({
      ...RENDERER_REACT_OPTIONS,
      exclude: MODULES_THE_REACT_COMPILER_SKIPS,
    }),
  ];
}

// UPSTREAM(playwright@1.66.1): by default its Chromium 161 checks the graphics card 120 seconds after the start and draws nothing meanwhile, over a second on a CI machine, so whatever waits one second for a frame then fails. Remove when Chromium keeps drawing during that check.
const CHECK_GRAPHICS_CARD_AT_LAUNCH_ARG = '--collect-dawn-info-eagerly';

const CHROMIUM_LAUNCH_ARGS_WITH_WEBGL = [
  ...LOOPBACK_ONLY_LAUNCH_ARGS,
  KEEP_MODULES_IN_MEMORY_LAUNCH_ARG,
  NO_COMPILED_CODE_CACHE_LAUNCH_ARG,
  CHECK_GRAPHICS_CARD_AT_LAUNCH_ARG,
];
export const CHROMIUM_LAUNCH_ARGS = [...CHROMIUM_LAUNCH_ARGS_WITH_WEBGL, '--disable-3d-apis'];

// UPSTREAM(playwright@1.66.1): it passes the mouse in a --blink-settings of its own, and Chromium keeps only the last one, so this one names the mouse again.
const REDUCED_TRANSPARENCY_LAUNCH_ARGS = [
  ...CHROMIUM_LAUNCH_ARGS,
  `--blink-settings=${MOUSE_ONLY_BLINK_SETTINGS},prefersReducedTransparency=true`,
];

const browserOptions = {
  tsconfig: okVitestBase.tsconfig,
  resolve: {
    conditions: ['module', 'browser', 'development'],
    alias: [{ find: /^@\//, replacement: srcDir }, ...rendererShikiShimAliases(appRoot)],
    dedupe: [...RENDERER_DEDUPE],
  },
  optimizeDeps: { force: true, include: ['pdfjs-dist/build/pdf.worker.mjs'] },
  test: {
    ...partByDuration(new URL('./', import.meta.url), {
      companionShare: 0.01,
      sortByDuration: false,
    }),
    testTimeout: okVitestBase.test.testTimeout,
    hookTimeout: okVitestBase.test.hookTimeout,
    fsModuleCache: okVitestBase.test.fsModuleCache,
    env: okVitestBase.test.env,
    expect: { ...okVitestBase.test.expect, poll: { interval: 10 } },
    tags: okVitestBase.test.tags,
    include: [BROWSER_TEST_FILES],
    exclude: BROWSER_TEST_EXCLUDES,
    setupFiles: APP_BROWSER_SETUP_FILES,
    globalSetup: [fileURLToPath(new URL('./scripts/compile-i18n-catalogs.ts', import.meta.url))],
    isolate: true,
    browser: {
      enabled: true,
      importMapMocks: true,
      dependencySourcemaps: process.env.CI === 'true' ? false : undefined,
      provider: playwright({ launchOptions: { args: REDUCED_TRANSPARENCY_LAUNCH_ARGS } }),
      headless: true,
      screenshotFailures: false,
      instances: [
        {
          browser: 'chromium',
          setupFiles: [PARK_POINTER_SETUP_FILE],
          exclude: [
            ...BROWSER_TEST_EXCLUDES,
            TOUCH_BROWSER_TEST_FILES,
            ...FILES_THAT_CHECK_THE_CLIPBOARD,
            INPUT_PROFILE_BROWSER_FILE,
            ...WEBGL_BROWSER_FILES,
          ],
        },
        {
          browser: 'chromium',
          name: 'chromium-touch',
          include: [TOUCH_BROWSER_TEST_FILES],
          setupFiles: [PARK_POINTER_SETUP_FILE],
          provider: playwright({
            launchOptions: { args: REDUCED_TRANSPARENCY_LAUNCH_ARGS },
            contextOptions: { hasTouch: true },
          }),
        },
        {
          browser: 'chromium',
          name: 'chromium-webgl',
          include: WEBGL_BROWSER_FILES,
          setupFiles: [PARK_POINTER_SETUP_FILE],
          provider: playwright({ launchOptions: { args: CHROMIUM_LAUNCH_ARGS_WITH_WEBGL } }),
        },
        ...FILES_THAT_CHECK_THE_CLIPBOARD.map((file) => ({
          browser: 'chromium' as const,
          name: `chromium-${basename(file).replace(/\.browser\.test\.tsx?$/, '')}`,
          include: [file],
        })),
        ...INPUT_PROFILE_BROWSER_INSTANCES.map(({ name, blinkSettings, alsoRuns = [] }) => ({
          browser: 'chromium' as const,
          name,
          include: [INPUT_PROFILE_BROWSER_FILE, ...alsoRuns],
          setupFiles: [PARK_POINTER_SETUP_FILE],
          provider: playwright({
            launchOptions: {
              args: [...CHROMIUM_LAUNCH_ARGS, `--blink-settings=${blinkSettings}`],
            },
          }),
        })),
      ],
      // WARN: write each command out here. The test plan follows a command from a test to its helper by this name, and a spread hides it.
      commands: {
        parkPointerOutsideViewport: ({ page }) => page.mouse.move(-1, -1),
        sentryPageLoad,
        collectGarbageEveryFiftyFiles,
        mouse,
        installNetworkGuard,
        takeBlockedNetworkRequests,
        servePathBytes,
        servedPathsRequested,
        stopServingPathBytes,
        endPageOverrides,
        buildAppStylesheet,
        launcherStartup,
        async agentThreadHosts(context, request) {
          const url = new URL(
            './tests/foundation/agent-thread-hosts.test-helper.ts',
            import.meta.url,
          );
          const helper = await context.project.import<
            typeof import('./tests/foundation/agent-thread-hosts.test-helper.ts')
          >(fileURLToPath(url));
          return helper.agentThreadHosts(context, request);
        },
        async chatAttachmentStore(context, request) {
          const url = new URL(
            './tests/foundation/chat-attachment-store.test-helper.ts',
            import.meta.url,
          );
          const helper = await context.project.import<
            typeof import('./tests/foundation/chat-attachment-store.test-helper.ts')
          >(fileURLToPath(url));
          return helper.chatAttachmentStore(context, request);
        },
        async nativeMenuTemplate(context, window) {
          const url = new URL(
            './tests/foundation/native-menu-template.test-helper.ts',
            import.meta.url,
          );
          const helper = await context.project.import<
            typeof import('./tests/foundation/native-menu-template.test-helper.ts')
          >(fileURLToPath(url));
          return helper.nativeMenuTemplate(context, window);
        },
        readSystemClipboard,
        writeSystemClipboard,
      },
    },
  },
} satisfies ViteUserConfig;

export const appBrowserVitestConfig = {
  ...browserOptions,
  get plugins() {
    return browserPlugins();
  },
} satisfies ViteUserConfig;

export default defineConfig(() => ({
  ...browserOptions,
  plugins: browserPlugins(),
  server: { warmup: { clientFiles: lazyLoadTargets(srcDir) } },
}));
