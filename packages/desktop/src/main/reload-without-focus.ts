import { BrowserWindow, type WebContents } from 'electron';
import type { RecoverableWebContents } from './renderer-recovery.ts';

/*
 * UPSTREAM(electron@45.8.2): replacing an ended page process activates its window on Windows and
 * Linux, and on Windows setFocusable(false) hands the focus to the window below, unless minimized.
 */
export function reloadWithoutFocus(
  contents: RecoverableWebContents,
  platform: NodeJS.Platform = process.platform,
): void {
  const window = BrowserWindow.fromWebContents(contents as unknown as WebContents);
  const front = BrowserWindow.getFocusedWindow();
  if (platform === 'darwin' || window === null || window === front) {
    contents.reload();
  } else if (window.isMinimized() || (platform === 'linux' && window.isVisible())) {
    window.setFocusable(false);
    try {
      contents.reload();
    } finally {
      window.setFocusable(true);
    }
  } else {
    contents.reload();
    front?.focus();
  }
}
