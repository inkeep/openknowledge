import { t } from '@lingui/core/macro';
import { okProductName } from '@/lib/channel-cli-copy';

export function runsFromTemporaryPlace(): boolean {
  return window.okDesktop?.runsFromTemporaryPlace === true;
}

export function terminalCommandWaitsText(): string {
  const productName = okProductName();
  return t`The terminal command will work once you quit ${productName} and open it from your Applications folder.`;
}

export function startAtLoginWaitsText(): string {
  const productName = okProductName();
  return t`Start at login will work once you quit ${productName} and open it from your Applications folder.`;
}

export function setupWaitsText(waits: {
  readonly terminalCommand: boolean;
  readonly startAtLogin: boolean;
}): string | null {
  if (!runsFromTemporaryPlace()) return null;
  const productName = okProductName();
  if (waits.terminalCommand && waits.startAtLogin)
    return t`The terminal command and Start at login will work once you quit ${productName} and open it from your Applications folder.`;
  if (waits.terminalCommand) return terminalCommandWaitsText();
  return waits.startAtLogin ? startAtLoginWaitsText() : null;
}
