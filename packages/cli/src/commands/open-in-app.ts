import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';
import { currentCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  LOOPBACK_VIA_SANDBOX_PROXY_ENV,
  LOOPBACK_VIA_SANDBOX_PROXY_MODES,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { withoutDotSegments } from '@inkeep/openknowledge-core/doc-route';
import { fileRouteOfName, isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import type { BrainFileExclusion } from '@inkeep/openknowledge-local-brain/brain-file-admission';
import { LOCAL_BRAIN_SCOPE } from '@inkeep/openknowledge-server/brain-forwarding';
import { Command } from 'commander';
import { addBrainOption, inheritedBrainOptionValue } from '../brain/brain-option.ts';
import { windowsCodex } from '../brain/gateway-probe.ts';
import { EXIT, exitWith } from '../brain/generator/exit-codes.ts';
import { brainErrorExitCode } from '../brain/output.ts';
import { resolveBrainOpenTarget } from '../brain/routing.ts';
import {
  brainCliDownloadUrl,
  brainCliProduct,
  brainCliProductName,
} from '../brain/running-product.ts';
import { terminalSignInAdvice } from '../brain/sign-in-advice.ts';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import { backgroundWorkingDirectory } from '../utils/background-working-directory.ts';
import { linkHandler } from '../utils/link-handler.ts';
import { withoutOwnRelease } from '../utils/own-release-env.ts';
import type { DetectDeps } from './desktop-dispatch.ts';
import type { FolderSyncBinding } from './folder-sync.ts';

export interface CloudOpenDeps {
  readonly cwd: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly launchEnv?: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly launch?: (
    url: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ) => LaunchOutcome | Promise<LaunchOutcome>;
  readonly folders?: () => Promise<readonly FolderSyncBinding[]>;
  readonly openApp?: () => Promise<boolean>;
  readonly resolve?: typeof resolveBrainOpenTarget;
  readonly start?: Parameters<typeof resolveBrainOpenTarget>[0]['start'];
}

export type CloudAppDeps = Pick<DetectDeps, 'platform' | 'env' | 'execPath' | 'statSync'> & {
  readonly spawn: typeof spawn;
};

export async function openCloudApp(deps: CloudAppDeps): Promise<boolean> {
  const [
    { DESKTOP_PRODUCTS, OK_CHANNEL_ENV },
    { detectDesktop },
    { spawnDetachedScrubbedAndWait },
  ] = await Promise.all([
    import('@inkeep/openknowledge-core'),
    import('./desktop-dispatch.ts'),
    import('../utils/detached-spawn.ts'),
  ]);
  const product = brainCliProductName(deps.execPath);
  const launch = { spawn: deps.spawn, env: deps.env, cwd: backgroundWorkingDirectory() };
  if (deps.platform === 'darwin') {
    let launcherExitedCleanly = false;
    await spawnDetachedScrubbedAndWait('/usr/bin/open', ['-b', DESKTOP_PRODUCTS[product].appId], {
      ...launch,
      observeExitWithinSpawnBudget: true,
      onExit: (code, signal) => {
        launcherExitedCleanly = code === 0 && signal === null;
      },
    });
    return launcherExitedCleanly;
  }
  const found = detectDesktop({
    ...deps,
    env: { ...deps.env, [OK_CHANNEL_ENV]: product },
    isTTY: undefined,
  });
  if (found.product !== product) return false;
  const opened = await spawnDetachedScrubbedAndWait(found.bundlePath, [], {
    ...launch,
    startsGuiApp: true,
  });
  return opened.ok;
}

async function openInstalledCloudApp(env: NodeJS.ProcessEnv): Promise<boolean> {
  const { createRealDetectDeps } = await import('./desktop-dispatch.ts');
  return openCloudApp({ ...createRealDetectDeps(), env, spawn });
}

export const OPEN_IN_APP_PATH = '/_ok/open';
const LAUNCH_TIMEOUT_MS = 10_000;

type LaunchOutcome = boolean | 'app-not-found' | 'not-registered' | 'lookup-failed';

function linuxHandlerDesktopName(product = brainCliProduct()): string {
  return `${product.linuxExecutableName}.desktop`;
}

export async function launchUrl(
  url: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  product = brainCliProduct(),
): Promise<LaunchOutcome> {
  const [command, args] =
    process.platform === 'darwin'
      ? ['/usr/bin/open', [url]]
      : process.platform === 'win32'
        ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  if (command === 'xdg-open') {
    const { spawnDetachedScrubbedAndWait } = await import('../utils/detached-spawn.ts');
    const cwd = backgroundWorkingDirectory();
    const scheme = new URL(url).protocol.slice(0, -1);
    const deadline = performance.now() + timeoutMs;
    const handler = await linkHandler(scheme, env, timeoutMs);
    if (handler === undefined) return 'lookup-failed';
    if (handler !== linuxHandlerDesktopName(product)) {
      const { createRealDetectDeps, installedLinuxPackage } = await import('./desktop-dispatch.ts');
      return installedLinuxPackage(createRealDetectDeps(), brainCliProductName())
        ? 'not-registered'
        : 'app-not-found';
    }
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) return false;
    const launched = await spawnDetachedScrubbedAndWait(command, args, {
      env,
      cwd,
      timeoutMs: remainingMs,
      observeExitWithinSpawnBudget: true,
    });
    return launched.ok;
  }
  return new Promise<boolean>((resolve) => {
    const child = spawn(command, args, {
      env: withoutOwnRelease(env),
      stdio: 'ignore',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  }).catch(() => false);
}

export const itemToOpen = (path?: string, kind?: 'doc' | 'folder') =>
  path === undefined ? 'brain' : kind === 'folder' ? 'folder' : fileRouteOfName(path);

export function openFailure(item: string, app: string) {
  return {
    code: 'open-failed',
    message: `The ${item} could not be opened automatically, so open it in ${app}.`,
  };
}

export function cloudOpenUrl(
  target: string,
  page?: { kind: 'doc' | 'folder'; path: string },
  product = brainCliProduct(),
) {
  const params = new URLSearchParams({ brain: target });
  if (page !== undefined) params.set(page.kind === 'doc' ? 'path' : 'folder', page.path);
  return `${product.protocolScheme}://open?${params.toString()}`;
}

interface ExcludedPage {
  readonly folder: string;
  readonly by: BrainFileExclusion;
}

async function excludedPage(
  folders: NonNullable<CloudOpenDeps['folders']>,
  target: string,
  path: string,
): Promise<ExcludedPage | undefined> {
  const bindings = await folders().catch(() => []);
  for (const { folder, projectUrl, projectDir } of bindings) {
    if (currentCloudBrainUrl(projectUrl) !== target) continue;
    const root = await realpath(folder).catch(() => undefined);
    if (root === undefined) continue;
    const file = join(root, path);
    if (!(await lstat(file).catch(() => undefined))?.isFile()) continue;
    const { judgeBrainFile } = await import(
      '@inkeep/openknowledge-local-brain/brain-file-admission'
    );
    const result = await judgeBrainFile(root, file, projectDir);
    if (result.kind === 'ignored') return { folder, by: result.by };
  }
  return undefined;
}

function excludedMessage({ folder, by }: ExcludedPage): string {
  const leftOut = `The brain in ${folder} leaves this file out, so OpenKnowledge cannot open it.`;
  return by === 'git-rule'
    ? `${leftOut} A Git ignore rule matches this file or a folder it is in. This file is in a folder that syncs with a cloud brain, so removing that rule also makes folder sync send it to that brain.`
    : `${leftOut} OpenKnowledge's own rules skip this file or a folder it is in, and no Git ignore rule can bring it back.`;
}

export function cloudOpenCommand(deps: CloudOpenDeps): Command {
  const app = brainCliProduct().productName;
  const open = new Command('open')
    .description(
      `Open a brain, page or folder in the ${app} app for the user to see. Without a path, opens the brain; with no brain to open, opens the app.`,
    )
    .argument(
      '[path]',
      'Brain-relative file path with its extension (.md or .mdx for a page), or a folder path; a trailing / means a folder.',
    );
  addBrainOption(open, 'Use name or scope/name; overrides app and cwd pins.')
    .option('--folder', 'Treat the path as a folder.')
    .action(async (path: string | undefined, _options: unknown, command: Command) => {
      const options = command.optsWithGlobals<
        OutputFormatOptions & {
          cwd?: string;
          folder?: boolean;
        }
      >();
      const json = outputFormat(options) === 'json';
      const brain = inheritedBrainOptionValue(command);
      const fail = (code: string, message: string, exitCode: number) => {
        if (json) deps.out(`${JSON.stringify({ error: { code, message } }, null, 2)}\n`);
        else deps.err(`${message}\n`);
        throw exitWith(exitCode, message);
      };
      const trimmed = path?.replace(/\/+/g, '/').replace(/\/$/, '');
      const clean =
        trimmed === undefined || /^\.(\/\.)*$/.test(trimmed)
          ? undefined
          : withoutDotSegments(trimmed);
      if (
        clean !== undefined &&
        (clean === '' ||
          clean.startsWith('/') ||
          clean.includes('\\') ||
          clean.split('/').includes('..'))
      )
        return fail(
          'invalid-path',
          'Pass a brain-relative path with no leading /, .. segments or backslashes.',
          EXIT.usage,
        );
      const kind = options.folder === true || /\/\.?$/.test(path ?? '') ? 'folder' : 'doc';
      const item = itemToOpen(clean, kind);
      const opened = (qualifiedName: string) => {
        if (json) {
          deps.out(
            `${JSON.stringify({ opened: true, brain: qualifiedName, ...(clean === undefined ? {} : { kind, path: clean }) }, null, 2)}\n`,
          );
        } else {
          deps.out(`Opened ${clean ?? qualifiedName} in ${app}.\n`);
        }
      };
      const cwd = options.cwd === undefined ? deps.cwd : resolvePath(deps.cwd, options.cwd);
      const failed = () => {
        const { code, message } = openFailure(item, app);
        return fail(code, message, EXIT.service);
      };
      const sandbox = windowsCodex(deps.env);
      if (sandbox && item !== 'page' && item !== 'brain') return failed();
      const selection = {
        startupCwd: cwd,
        home: deps.home,
        env: deps.env,
        ...(brain === undefined ? {} : { brain }),
        ...(deps.start === undefined ? {} : { start: deps.start }),
      };
      const resolved = sandbox
        ? await (await import('./host-control.ts')).openFromChat(selection, clean)
        : await (deps.resolve ?? resolveBrainOpenTarget)(selection);
      if ('opened' in resolved) return opened(resolved.opened);
      if (!resolved.ok && resolved.error.code === 'brain-required' && path === undefined) {
        if (deps.env.OK_FORCE_BROWSER === '1')
          return fail(
            'open-failed',
            `OK_FORCE_BROWSER=1 is set, so ${app} was not opened. Unset it to open the app.`,
            EXIT.service,
          );
        if (!(await (deps.openApp ?? (() => openInstalledCloudApp(deps.launchEnv ?? deps.env)))()))
          return fail(
            'open-failed',
            `${app} could not be opened automatically, so open it from your applications.`,
            EXIT.service,
          );
        if (json) deps.out(`${JSON.stringify({ opened: true }, null, 2)}\n`);
        else deps.out(`Opened ${app}.\n`);
        return;
      }
      if (!resolved.ok)
        return fail(
          resolved.error.code,
          resolved.error.message,
          brainErrorExitCode(resolved.error.code, resolved.error.retryable, resolved.error.status),
        );
      if (
        kind === 'doc' &&
        clean &&
        isDocumentName(clean) &&
        deps.folders &&
        resolved.lookUpDocument
      ) {
        const excluded = await excludedPage(deps.folders, resolved.target, clean);
        if (excluded !== undefined) {
          const page = await resolved.lookUpDocument(clean);
          if (page.kind === 'missing')
            return fail('ignored-path', excludedMessage(excluded), EXIT.refused);
          if (page.kind === 'failed')
            return fail(
              page.error.code,
              `The brain in ${excluded.folder} leaves this file out, and OpenKnowledge could not check whether the cloud brain has a page of its own at this path. ${page.error.message}`,
              brainErrorExitCode(page.error.code, page.error.retryable, page.error.status),
            );
        }
      }
      const url = cloudOpenUrl(
        resolved.target,
        clean === undefined ? undefined : { kind, path: clean },
      );
      const canForward = deps.start && (item === 'page' || item === 'brain');
      const env = deps.launchEnv ?? process.env;
      const sandboxedMac =
        process.platform === 'darwin' &&
        (env.CODEX_SANDBOX === 'seatbelt' ||
          env[LOOPBACK_VIA_SANDBOX_PROXY_ENV] === LOOPBACK_VIA_SANDBOX_PROXY_MODES.codex);
      const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
      const timeout = canForward && sandboxedMac ? LAUNCH_TIMEOUT_MS / 2 : LAUNCH_TIMEOUT_MS;
      let launched = await (deps.launch ?? launchUrl)(url, env, timeout);
      if (launched !== true && canForward && Date.now() < deadline) {
        const { openThroughHost } = await import('./host-control.ts');
        const request = { id: resolved.brain.id, target: resolved.target, path: clean, deadline };
        if (await openThroughHost(deps.home, deps.env, request)) launched = true;
      }
      if (launched === 'lookup-failed')
        return fail(
          'open-failed',
          `The link was not opened, because \`xdg-mime\` could not look up which app opens ${brainCliProduct().protocolScheme}:// links. Check that xdg-utils is installed and \`xdg-mime\` is on PATH, then try again.`,
          EXIT.service,
        );
      if (launched === 'app-not-found') {
        const product = brainCliProductName();
        const install =
          product === 'oss'
            ? `Install ${app}`
            : `Install ${app} from ${brainCliDownloadUrl(product)}`;
        const advice = [`No ${app} link handler was found. ${install} if it is missing.`];
        if (resolved.brain.scope === LOCAL_BRAIN_SCOPE) {
          const { command, selection } = terminalSignInAdvice(product);
          advice.push(
            `Or run \`${command} start\` in the brain folder to edit in your browser.`,
            selection,
          );
        }
        return fail('open-failed', advice.filter(Boolean).join(' '), EXIT.service);
      }
      if (launched === 'not-registered')
        return fail(
          'open-failed',
          `${app} does not open ${brainCliProduct().protocolScheme}:// links on this system. Run \`xdg-mime default ${linuxHandlerDesktopName()} x-scheme-handler/${brainCliProduct().protocolScheme}\`, then try again.`,
          EXIT.service,
        );
      if (!launched) return failed();
      opened(`${resolved.brain.scope}/${resolved.brain.name}`);
    });
  return addOutputFormatOptions(open, 'Print the complete structured result.');
}
