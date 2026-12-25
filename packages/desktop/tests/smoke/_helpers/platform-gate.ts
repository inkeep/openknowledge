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
