import { join } from 'node:path';
import { isTerminalPlatform } from '../../../src/shared/terminal-platform.ts';

export const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';

export const SUPPORTED_PLATFORMS = new Set<NodeJS.Platform>(['darwin', 'win32', 'linux']);

export const PLATFORM_SUPPORTED = SUPPORTED_PLATFORMS.has(process.platform);

export const PLATFORM_SKIP_REASON = `Smoke harness does not support platform "${process.platform}".`;

export const PTY_PLATFORM_SUPPORTED = isTerminalPlatform(process.platform);

export const PTY_PLATFORM_SKIP_REASON = `Desktop terminal does not support platform "${process.platform}".`;

export function homeEnv(tmpHome: string): Record<string, string> {
  if (process.platform !== 'win32') return { HOME: tmpHome };
  return { HOME: tmpHome, USERPROFILE: tmpHome };
}

export function userDataDirFor(tmpHome: string): string {
  return join(tmpHome, 'electron-userdata');
}

export const SPEC_PLATFORM_GATES = {
  'agent-panel-across-brains.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'app-page-boundaries.e2e.ts': [],
  'brain-windows.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'chat-attachments.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'cold-single-file-launch.e2e.ts': ['!DARWIN', '!DARWIN'],
  'converged-host.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'create-new-project.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'csh-login-environment.e2e.ts': ['WINDOWS'],
  'deep-link.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'home-terminal.e2e.ts': ['!PTY_PLATFORM_SUPPORTED', 'WINDOWS'],
  'last-window.e2e.ts': ['!PLATFORM_SUPPORTED', '!DARWIN', 'DARWIN', 'WINDOWS'],
  'liveness-watchdog.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'local-endpoint-certificate-pin.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'lone-file-link-clicks.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'lone-file-window-lifecycle.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'mcp-wiring.e2e.ts': ['!PLATFORM_SUPPORTED', 'WINDOWS'],
  'native-menus.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'new-brain-location.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'note-window.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'open-file-left-out-by-brain.e2e.ts': ['!PLATFORM_SUPPORTED', 'WINDOWS'],
  'paste-and-match-style.e2e.ts': ['!DARWIN'],
  'report-bug.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'restore-missing-project-database.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'settings-delivery.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'slidev-render-readiness.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'spellcheck-persistence.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'start-after-crash.e2e.ts': ['!WINDOWS'],
  'terminal-dock.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-launch-argv.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-movement.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-process-restart.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-tabs.e2e.ts': ['!PTY_PLATFORM_SUPPORTED'],
  'terminal-window.e2e.ts': ['!PTY_PLATFORM_SUPPORTED', 'WINDOWS && !windowsInteractiveSession()'],
  'theme-sync.e2e.ts': [],
  'this-mac-home.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'uninstall-result.e2e.ts': ['!DARWIN'],
  'uninstall-window.e2e.ts': ['!DARWIN'],
  'utility-process-pre-spawn.e2e.ts': [],
  'webgl-terminal-glyphs.e2e.ts': [],
  'window-chrome.e2e.ts': ['!PLATFORM_SUPPORTED', 'DARWIN', '!PLATFORM_SUPPORTED'],
} as const satisfies Record<string, readonly string[]>;
