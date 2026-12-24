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
  'agent-commands-per-brain.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'agent-panel-across-brains.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'agent-panel-dragged-across-brains.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'agent-patch-divergence-probe.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'app-page-boundaries.e2e.ts': [],
  'chat-attachments.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'chat-history-across-brains.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'cloud-duplicate-desktop.e2e.ts': [],
  'cold-single-file-launch.e2e.ts': ['!DARWIN', '!DARWIN'],
  'composer-settings-label.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'converged-host.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'create-new-project.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'csh-login-environment.e2e.ts': ['WINDOWS'],
  'deep-link.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'home-agents-panel-reload.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'home-chat-outside-markdown-link.e2e.ts': ['!PLATFORM_SUPPORTED', 'WINDOWS'],
  'home-composer-attach.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'home-terminal.e2e.ts': ['!PTY_PLATFORM_SUPPORTED', 'WINDOWS'],
  'last-window.e2e.ts': ['!PLATFORM_SUPPORTED', '!DARWIN', 'DARWIN', 'WINDOWS'],
  'liveness-watchdog.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'local-brain-write-admission.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'local-endpoint-certificate-pin.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'lone-file-link-clicks.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'lone-file-window-lifecycle.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'mcp-wiring.e2e.ts': ['!PLATFORM_SUPPORTED', 'WINDOWS'],
  'note-window.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'open-file-left-out-by-brain.e2e.ts': ['!PLATFORM_SUPPORTED', 'WINDOWS'],
  'paste-and-match-style.e2e.ts': ['!DARWIN'],
  'qa-create-new-extended.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'rename-divergence-probe.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'report-bug.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'restore-missing-project-database.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'settings-delivery.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'sidebar-create-rename-editable.e2e.ts': [],
  'sidebar-namespace-reads.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'slidev-render-readiness.e2e.ts': ['!PLATFORM_SUPPORTED'],
  'spellcheck-persistence.e2e.ts': ['!PLATFORM_SUPPORTED'],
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
