import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import {
  nativeWindowsPrompt,
  writeNativeClaudeRecorder,
} from '../support/native-claude-recorder.test-helper.ts';
import { smokeDesktopProduct } from './_helpers/app-product.ts';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';
import {
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
} from './_helpers/terminal-smoke-shell';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';

const OK_SERVER_NAME = smokeDesktopProduct(TARGET).mcpServerName;

const LOGIN_SHELL = process.platform === 'linux' ? '/bin/tcsh' : undefined;
const SHELL_STARTED_AS = 'tcshrc';

interface Seed {
  tmpHome: string;
  projectDir: string;
  userDataDir: string;
  binDir: string;
  capturePath: string;
  stdinCapturePath: string;
  claudeBin: string;
  injectedPath: string;
  ask: string;
}

function argvRecorderScript(capturePath: string): string {
  return [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "claude 0.0.0-fake"; exit 0; fi',
    `/usr/bin/printf '%s\\0' "\${OK_SMOKE_SHELL_RC-}" "$0" "$@" > "${capturePath}.partial"`,
    `/bin/mv "${capturePath}.partial" "${capturePath}"`,
    '',
  ].join('\n');
}

function posixAsk(injectedPath: string): string {
  return [
    "Fix all: it's broken",
    '!foo starts this line and !! ends it',
    `it costs $HOME and $PATH; do not run $(touch ${injectedPath}) or \`touch ${injectedPath}\``,
    'end',
  ].join('\n');
}

function seed(): Seed {
  const tmpHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-argv-home-')));
  const brainDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-argv-proj-')));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');

  seedMcpConsentComplete(tmpHome);

  const injectedPath = join(tmpHome, 'INJECTED');
  const binDir = join(tmpHome, 'fakebin');
  mkdirSync(binDir, { recursive: true });
  const capturePath = join(WINDOWS ? binDir : tmpHome, 'claude-argv.txt');
  const claudeBin = WINDOWS ? writeNativeClaudeRecorder(binDir) : join(binDir, 'claude');
  if (!WINDOWS) writeFileSync(claudeBin, argvRecorderScript(capturePath), { mode: 0o755 });
  seedTerminalShellProfiles(tmpHome, { posixPathPrefix: binDir, posixRestrictPath: true });
  writeFileSync(
    join(tmpHome, '.tcshrc'),
    `setenv OK_SMOKE_SHELL_RC ${SHELL_STARTED_AS}\nsetenv PATH "${binDir}:$PATH"\n`,
  );

  return {
    tmpHome,
    projectDir: brainDir,
    userDataDir: userDataDirFor(tmpHome),
    binDir,
    capturePath,
    stdinCapturePath: join(binDir, 'claude-stdin.bin'),
    claudeBin,
    injectedPath,
    ask: WINDOWS ? nativeWindowsPrompt(injectedPath) : posixAsk(injectedPath),
  };
}

async function launchApp(s: Seed): Promise<ElectronApplication> {
  return electron.launch(
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${s.userDataDir}`],
      timeout: 30_000,
      env: {
        ...terminalSmokeEnvironment(s.tmpHome, { pathPrefix: s.binDir, restrictPath: true }),
        ...(LOGIN_SHELL === undefined ? {} : { SHELL: LOGIN_SHELL }),
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_M6B_FORCE: '1',
        ...pickedFoldersEnv(s.projectDir),
      },
    }),
  );
}

function readRecordedArgv(capturePath: string): string[] | null {
  if (!existsSync(capturePath)) return null;
  const raw = readFileSync(capturePath, 'utf8');
  const end = WINDOWS ? '\n' : '\0';
  return raw.endsWith(end) ? raw.split(end).slice(0, -1) : null;
}

function readNativePrompt(capturePath: string): string | null {
  if (!existsSync(capturePath)) return null;
  const raw = readFileSync(capturePath, 'utf8');
  const opening = '\x1b[200~';
  const closing = '\x1b[201~\r';
  return raw.startsWith(opening) && raw.endsWith(closing)
    ? raw.slice(opening.length, -closing.length)
    : null;
}

async function sendToClaude(page: Page, ask: string): Promise<void> {
  const box = page.getByTestId('bottom-composer');
  await box.getByTestId('ask-ai-agent-trigger').click();
  await page.getByTestId('ask-ai-agent-option-terminal').click();
  await box.getByRole('textbox', { name: 'Ask AI', exact: true }).fill(ask);
  await box.getByTestId('ask-ai-send').click();
}

async function submitWindowsPrompt(page: Page, s: Seed): Promise<void> {
  await expect(page.locator('[data-terminal-status="running"][aria-busy="false"]')).toBeAttached({
    timeout: 25_000,
  });
  await expect(page.getByTestId('terminal-manual-submit-notice-banner')).toBeVisible();
  expect(existsSync(s.stdinCapturePath)).toBe(false);
  expect(existsSync(s.injectedPath)).toBe(false);
  await page.locator('section[aria-label="Terminal"] .xterm').click();
  await page.keyboard.press('Enter');
}

test.describe('Docked terminal launch — composed argv', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('Claude started from the Ask AI box gets the trust settings and the words typed there as one argument each, and nothing in them runs', async ({
    captureStderrFor,
  }) => {
    const s = seed();
    const app = await launchApp(s);
    captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
    const page = await waitForWindowByMode(app, 'main');
    await openFolderInWindow(page, s.projectDir, storedDocumentPath('start.md'));

    const written = await page.evaluate(async () => {
      const bridge = window.okDesktop;
      if (!bridge) throw new Error('okDesktop bridge is unavailable');
      return bridge.projectIntegrations.setComponent({
        component: { kind: 'editor', id: 'claude' },
        enabled: true,
      });
    });
    expect(written.ok, `project MCP write refused: ${JSON.stringify(written)}`).toBe(true);
    expect(existsSync(join(s.projectDir, '.mcp.json'))).toBe(true);

    await sendToClaude(page, s.ask);
    if (WINDOWS) await submitWindowsPrompt(page, s);
    await expect
      .poll(
        () =>
          readRecordedArgv(s.capturePath) !== null &&
          (!WINDOWS || readNativePrompt(s.stdinCapturePath) !== null),
        { timeout: 45_000 },
      )
      .toBe(true);
    const recorded = readRecordedArgv(s.capturePath);
    if (recorded === null) throw new Error('recorded argv vanished after the poll');

    const trusted = { enabledMcpjsonServers: [OK_SERVER_NAME] };
    if (WINDOWS) {
      const [invokedAs, ...args] = recorded;
      expect(invokedAs).toBe(s.claudeBin);
      expect(args).toEqual([
        '--settings',
        '.openknowledge/local/terminal/claude-settings-mcp.json',
      ]);
      expect(JSON.parse(readFileSync(join(s.projectDir, args[1]), 'utf8'))).toEqual(trusted);
      expect(readNativePrompt(s.stdinCapturePath)).toContain(`> ${s.ask}`);
    } else {
      const [shellStartedAs, invokedAs, ...args] = recorded;
      if (LOGIN_SHELL !== undefined)
        expect(shellStartedAs, 'Claude started under tcsh').toBe(SHELL_STARTED_AS);
      expect(invokedAs).toBe(s.claudeBin);
      expect(args, `unexpected argv: ${JSON.stringify(args)}`).toHaveLength(3);
      expect(args[0]).toBe('--settings');
      expect(JSON.parse(args[1])).toEqual(trusted);
      expect(args[2]).toContain(s.ask.replaceAll(/^/gm, '> '));
      expect(args[2]).toContain('start.md');
    }
    expect(existsSync(s.injectedPath)).toBe(false);
  });
});
